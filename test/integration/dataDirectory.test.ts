import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import { Key } from 'interface-datastore'
import { CID } from 'multiformats/cid'
import { createIpfsNode, type IpfsNode } from '../../src/ipfs-node.js'
import { loadHealthCheckpoint, saveHealthCheckpoint } from '../../src/health/persistence.js'
import { createPersistentStores, type PersistentStores } from '../../src/store.js'
import { DEFAULT_REPLICATION_CONFIG } from '../../src/storage/config.js'
import { pinFile } from '../../src/storage/pinning.js'
import { FileRegistry, type FileRecord } from '../../src/storage/registry.js'
import { repairPolicyVersion, type RepairCycleEvidence } from '../../src/storage/repairEvidence.js'
import { unixfs } from '@helia/unixfs'

const LISTEN = ['/ip4/127.0.0.1/tcp/0']
const CONTENT_CID = CID.parse('bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')
const NEW_CONTENT_CID = CID.parse('bafkreihfzyt2g6pbd4rhk67deek7xh33xams74spn72eqq5qhx2ypphvii')
const CONTENT_BYTES = new Uint8Array([1, 2, 3])
const SELF_KEY = new Key('/pkcs8/self')
const CHECKPOINT_KEY = new Key('/adm/health/checkpoint')
const REPAIR_STATE_KEY = new Key('/adm/health/repair-cycle')
const MEMBERSHIP = 'a'.repeat(64)
const REPAIR_POLICY_VERSION = repairPolicyVersion(DEFAULT_REPLICATION_CONFIG.placement)
const MIGRATION_MARKER_FILE = '.ipfs-node-migration.json'

interface StartedNode {
  node: IpfsNode
  stores:
    | PersistentStores
    | {
        blockstore: FsBlockstore
        datastore: FsDatastore
      }
}

async function startNode(stores: StartedNode['stores']): Promise<StartedNode> {
  if ('open' in stores) {
    await stores.open()
  } else {
    await stores.blockstore.open()
    await stores.datastore.open()
  }
  const node = await createIpfsNode({
    blockstore: stores.blockstore,
    datastore: stores.datastore,
    listen: LISTEN
  })
  return { node, stores }
}

async function stopNode(started: StartedNode): Promise<void> {
  await started.node.stop()
  await started.stores.blockstore.close()
  await started.stores.datastore.close()
}

function explicitStores(dataDir: string, homeDirectory: string): PersistentStores {
  return createPersistentStores(
    { storeFolder: '.adm-ipfs', dataDir },
    {
      homeDirectory,
      membershipVersion: MEMBERSHIP,
      repairPolicyVersion: REPAIR_POLICY_VERSION
    }
  )
}

function legacyStores(homeDirectory: string): PersistentStores {
  return createPersistentStores(
    { storeFolder: '.adm-ipfs' },
    {
      homeDirectory,
      membershipVersion: MEMBERSHIP,
      repairPolicyVersion: REPAIR_POLICY_VERSION
    }
  )
}

function checkpoint(
  completedAt: number,
  overrides: Partial<{
    height: number
    membershipVersion: string
  }> = {}
) {
  return {
    height: overrides.height ?? Math.floor(completedAt / 60_000) * 60_000,
    completedAt,
    membershipVersion: overrides.membershipVersion ?? MEMBERSHIP,
    attestedPeers: 0
  }
}

function repairEvidence(completedAt: number, successful: boolean): RepairCycleEvidence {
  return {
    membershipVersion: MEMBERSHIP,
    policyVersion: REPAIR_POLICY_VERSION,
    startedAt: completedAt - 1_000,
    superseded: false,
    examined: 1,
    checked: 1,
    underReplicated: successful ? 0 : 1,
    repaired: 0,
    stillMissing: successful ? 0 : 1,
    unrecoverable: 0,
    lastCompletedAt: completedAt,
    lastCompletedSuccessfully: successful,
    lastCompletedBacklog: successful ? 0 : 1,
    consecutiveUnsuccessfulCycles: successful ? 0 : 1,
    lastCompletedExamined: 1,
    lastCompletedStillMissing: successful ? 0 : 1,
    lastCompletedUnrecoverable: 0
  }
}

async function saveRepairEvidence(
  datastore: FsDatastore,
  evidence: RepairCycleEvidence
): Promise<void> {
  await datastore.put(REPAIR_STATE_KEY, new TextEncoder().encode(JSON.stringify(evidence)))
}

async function readUnixFsFile(stores: StartedNode['stores'], cid: CID): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const chunk of unixfs({ blockstore: stores.blockstore }).cat(cid, {
    offline: true
  })) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function temporaryRecord(cid: string, now: number): FileRecord {
  return {
    cid,
    name: 'temporary.bin',
    state: 'temporary',
    createdAt: now,
    expiresAt: now + 60_000,
    confirmedAt: null,
    fileSize: 3,
    storedBytes: 3,
    protectedBytes: 3,
    pinned: true,
    heldLocally: true,
    replicas: []
  }
}

describe('explicit data directory integration', () => {
  it('uses the configured path and preserves identity, content, and checkpoint across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-integration-'))
    const home = join(root, 'home')
    const directory = join(root, 'explicit-data')
    let started: StartedNode | undefined
    const completedAt = Date.now()
    const savedCheckpoint = checkpoint(completedAt)

    try {
      const firstStores = explicitStores(directory, home)
      started = await startNode(firstStores)
      const peerId = started.node.libp2p.peerId.toString()
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await saveHealthCheckpoint(started.stores.datastore, savedCheckpoint)
      await stopNode(started)
      started = undefined

      const restartedStores = explicitStores(directory, home)
      started = await startNode(restartedStores)
      const restoredChunks: Uint8Array[] = []
      for await (const chunk of started.stores.blockstore.get(CONTENT_CID)) {
        restoredChunks.push(chunk)
      }

      assert.equal(restartedStores.dataDirectoryPath, directory)
      assert.equal(started.node.libp2p.peerId.toString(), peerId)
      assert.deepEqual(Buffer.concat(restoredChunks), Buffer.from(CONTENT_BYTES))
      assert.deepEqual(await loadHealthCheckpoint(started.stores.datastore), savedCheckpoint)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps migrated content, identity, and checkpoint isolated from the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-migration-'))
    const home = join(root, 'home')
    const target = join(root, 'migrated')
    const sourceStores = legacyStores(home)
    const oldCheckpoint = checkpoint(Date.now() - 1_000)
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      const peerId = started.node.libp2p.peerId.toString()
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await saveHealthCheckpoint(started.stores.datastore, oldCheckpoint)
      await stopNode(started)
      started = undefined

      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      const targetStores = explicitStores(target, home)
      started = await startNode(targetStores)
      await started.stores.blockstore.put(NEW_CONTENT_CID, new Uint8Array([4, 5, 6]))
      await saveHealthCheckpoint(
        started.stores.datastore,
        checkpoint(oldCheckpoint.completedAt + 60_000)
      )

      assert.equal(started.node.libp2p.peerId.toString(), peerId)
      assert.deepEqual(
        await loadHealthCheckpoint(new FsDatastore(sourceStores.datastorePath)),
        oldCheckpoint
      )
      assert.equal(await sourceStores.blockstore.has(NEW_CONTENT_CID), false)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a copied store with a missing or mismatched peer identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-identity-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await stopNode(started)
      started = undefined

      const missingTarget = join(root, 'missing-identity')
      await cp(sourceStores.dataDirectoryPath, missingTarget, { recursive: true })
      await new FsDatastore(join(missingTarget, 'datastore')).delete(SELF_KEY)
      await assert.rejects(
        explicitStores(missingTarget, home).open(),
        /missing the legacy peer identity/
      )

      const mismatchedTarget = join(root, 'mismatched-identity')
      const rawTargetStores = {
        blockstore: new FsBlockstore(join(mismatchedTarget, 'blockstore')),
        datastore: new FsDatastore(join(mismatchedTarget, 'datastore'))
      }
      started = await startNode(rawTargetStores)
      await stopNode(started)
      started = undefined
      await assert.rejects(
        explicitStores(mismatchedTarget, home).open(),
        /peer identity that does not match/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects unreadable legacy identity and checkpoint records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-unreadable-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now()))
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })

      const identityPath = join(sourceStores.datastorePath, 'pkcs8', 'self.data')
      await chmod(identityPath, 0o000)
      try {
        await assert.rejects(
          explicitStores(target, home).open(),
          /Cannot read persistent datastore record "\/pkcs8\/self":/
        )
      } finally {
        await chmod(identityPath, 0o600)
      }

      const checkpointPath = join(sourceStores.datastorePath, 'adm', 'health', 'checkpoint.data')
      await chmod(checkpointPath, 0o000)
      try {
        await assert.rejects(
          explicitStores(target, home).open(),
          /Cannot read persistent datastore record "\/adm\/health\/checkpoint":/
        )
      } finally {
        await chmod(checkpointPath, 0o600)
      }
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a present checkpoint with invalid shape', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-malformed-checkpoint-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      const checkpointPath = join(sourceStores.datastorePath, 'adm', 'health', 'checkpoint.data')
      await mkdir(join(sourceStores.datastorePath, 'adm', 'health'), { recursive: true })
      await writeFile(
        checkpointPath,
        JSON.stringify({
          height: 1,
          membershipVersion: 'a'
        })
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /Persistent checkpoint[\s\S]*is malformed/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a malformed target checkpoint during migration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-malformed-target-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now()))
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await writeFile(
        join(target, 'datastore', 'adm', 'health', 'checkpoint.data'),
        JSON.stringify({ completedAt: Date.now() })
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /Persistent checkpoint[\s\S]*is malformed/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a migrated checkpoint beyond the clock tolerance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-clock-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now() + 120_000))
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })

      await assert.rejects(
        explicitStores(target, home).open(),
        /health checkpoint is ahead of the local clock/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects repair evidence older than the current failed sweep', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-repair-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const completedAt = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(completedAt - 30_000))
      await saveRepairEvidence(started.stores.datastore, repairEvidence(completedAt, false))
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await saveRepairEvidence(
        new FsDatastore(join(target, 'datastore')),
        repairEvidence(completedAt - 60_000, true)
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /does not preserve legacy record "\/adm\/health\/repair-cycle"/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a copied repair record that lost in-progress cycle state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-repair-active-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const completedAt = Date.now()
    const active = repairEvidence(completedAt - 60_000, true)
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      active.cursor = 'bafkreig3ml3a53tagqpjbqbh7o6gr3rb2j4bvdbjiq3azpjp6yi7rzhzha'
      active.startedAt = completedAt
      active.examined = 50
      active.checked = 50
      active.underReplicated = 50
      active.stillMissing = 50
      await saveRepairEvidence(started.stores.datastore, active)
      await stopNode(started)
      started = undefined

      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await saveRepairEvidence(
        new FsDatastore(join(target, 'datastore')),
        repairEvidence(completedAt - 60_000, true)
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /does not preserve legacy record "\/adm\/health\/repair-cycle"/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects loss of lifecycle records during initial migration only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-registry-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const completedAt = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(completedAt))
      await new FileRegistry(started.stores.datastore).save(
        temporaryRecord(CONTENT_CID.toString(), completedAt)
      )
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await stopNode(started)
      started = undefined

      const missingRegistryTarget = join(root, 'missing-registry')
      await cp(sourceStores.dataDirectoryPath, missingRegistryTarget, { recursive: true })
      await rm(join(missingRegistryTarget, 'datastore', 'adm', 'files'), {
        recursive: true,
        force: true
      })
      await assert.rejects(
        explicitStores(missingRegistryTarget, home).open(),
        /namespace "adm\/files" does not match the legacy copy/
      )

      const newerTarget = join(root, 'newer-target')
      await cp(sourceStores.dataDirectoryPath, newerTarget, { recursive: true })
      await explicitStores(newerTarget, home).open()
      await saveHealthCheckpoint(
        new FsDatastore(join(newerTarget, 'datastore')),
        checkpoint(completedAt + 60_000)
      )
      await new FsBlockstore(join(newerTarget, 'blockstore')).delete(CONTENT_CID)
      await rm(join(newerTarget, 'datastore', 'adm', 'files'), {
        recursive: true,
        force: true
      })
      await assert.rejects(explicitStores(newerTarget, home).open(), /no copied blockstore content/)
      await rm(sourceStores.dataDirectoryPath, { recursive: true, force: true })
      await assert.doesNotReject(explicitStores(newerTarget, home).open())
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('records initial migration before allowing later lifecycle cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-marker-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const now = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      const registry = new FileRegistry(started.stores.datastore)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      await registry.markPinIntent(CONTENT_CID.toString())
      await registry.save(temporaryRecord(CONTENT_CID.toString(), now))
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })

      await explicitStores(target, home).open()
      await saveHealthCheckpoint(
        new FsDatastore(join(target, 'datastore')),
        checkpoint(now + 60_000)
      )
      await new FsDatastore(join(target, 'datastore')).delete(
        new Key(`/adm/files/${CONTENT_CID.toString()}`)
      )
      await rm(join(target, 'datastore', 'adm', 'pin-intent'), {
        recursive: true,
        force: true
      })

      await assert.doesNotReject(explicitStores(target, home).open())
      const marker = JSON.parse(await readFile(join(target, MIGRATION_MARKER_FILE), 'utf8')) as {
        version?: number
      }
      assert.equal(marker.version, 1)
      assert.equal((await stat(join(target, MIGRATION_MARKER_FILE))).mode & 0o777, 0o600)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves pin metadata through migration and garbage collection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-pin-metadata-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const incompleteTarget = join(root, 'incomplete-target')
    const completeTarget = join(root, 'complete-target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      const record = temporaryRecord(CONTENT_CID.toString(), Date.now())
      await new FileRegistry(started.stores.datastore).save({
        ...record,
        state: 'confirmed',
        expiresAt: null,
        confirmedAt: Date.now()
      })
      await stopNode(started)
      started = undefined

      await cp(sourceStores.dataDirectoryPath, incompleteTarget, { recursive: true })
      const incompletePinDir = join(incompleteTarget, 'datastore', 'pinned-block')
      await rm(incompletePinDir, { recursive: true, force: true })
      await assert.rejects(
        explicitStores(incompleteTarget, home).open(),
        /namespace "pinned-block" does not match the legacy copy/
      )

      await cp(sourceStores.dataDirectoryPath, completeTarget, { recursive: true })
      started = await startNode(explicitStores(completeTarget, home))
      assert.equal(await started.node.pins.isPinned(CONTENT_CID), true)
      await started.node.gc()
      assert.deepEqual(
        await readUnixFsFile(started.stores, CONTENT_CID),
        Buffer.from(CONTENT_BYTES)
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects pin-intent loss during initial migration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-pin-intent-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      await new FileRegistry(started.stores.datastore).markPinIntent(CONTENT_CID.toString())
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await rm(join(target, 'datastore', 'adm', 'pin-intent'), {
        recursive: true,
        force: true
      })

      await assert.rejects(
        explicitStores(target, home).open(),
        /namespace "adm\/pin-intent" does not match the legacy copy/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects stale bytes under the same lifecycle-record name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-registry-bytes-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const now = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      const registry = new FileRegistry(started.stores.datastore)
      await registry.save({
        ...temporaryRecord(CONTENT_CID.toString(), now),
        state: 'confirmed',
        expiresAt: null,
        confirmedAt: now
      })
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await new FileRegistry(new FsDatastore(join(target, 'datastore'))).save(
        temporaryRecord(CONTENT_CID.toString(), now - 60_000)
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /namespace "adm\/files" does not match the legacy copy/
      )

      const unreadableTarget = join(root, 'unreadable-registry')
      await cp(sourceStores.dataDirectoryPath, unreadableTarget, {
        recursive: true
      })
      const unreadableRecord = join(
        unreadableTarget,
        'datastore',
        'adm',
        'files',
        `${CONTENT_CID.toString()}.data`
      )
      await chmod(unreadableRecord, 0o000)
      try {
        await assert.rejects(
          explicitStores(unreadableTarget, home).open(),
          /Cannot read datastore namespace "adm\/files":/
        )
      } finally {
        await chmod(unreadableRecord, 0o600)
      }
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects nested datastore links into the rollback source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-nested-link-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const completedAt = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(completedAt))
      const sourceCheckpoint = await loadHealthCheckpoint(started.stores.datastore)
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await rm(join(target, 'datastore', 'adm', 'health'), {
        recursive: true,
        force: true
      })
      await mkdir(join(target, 'datastore', 'adm'), { recursive: true })
      await symlink(
        join(sourceStores.datastorePath, 'adm', 'health'),
        join(target, 'datastore', 'adm', 'health'),
        'dir'
      )

      await assert.rejects(explicitStores(target, home).open(), /contains a symbolic link/)
      assert.deepEqual(
        await loadHealthCheckpoint(new FsDatastore(sourceStores.datastorePath)),
        sourceCheckpoint
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects nested escapes on explicit stores without a legacy directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-external-link-'))
    const home = join(root, 'home')
    const target = join(root, 'target')
    const outside = join(root, 'outside')
    await mkdir(join(target, 'datastore'), { recursive: true })
    await mkdir(join(target, 'blockstore'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(target, 'datastore', 'escape'), 'dir')

    try {
      await assert.rejects(explicitStores(target, home).open(), /contains a symbolic link/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('allows the explicit path to equal the existing legacy store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-same-path-'))
    const home = join(root, 'home')
    const dataDir = join(home, '.adm-ipfs')
    let started: StartedNode | undefined

    try {
      started = await startNode(explicitStores(dataDir, home))
      const peerId = started.node.libp2p.peerId.toString()
      await stopNode(started)
      started = undefined

      started = await startNode(explicitStores(dataDir, home))
      assert.equal(started.node.libp2p.peerId.toString(), peerId)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a selected path below the legacy root on the first start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-overlap-'))
    const home = join(root, 'home')
    const nested = join(home, '.adm-ipfs', 'custom')

    try {
      await assert.rejects(explicitStores(nested, home).open(), /is inside the legacy directory/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses incomplete or stale health checkpoints during migration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-checkpoint-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const completedAt = Date.now() + 45_000
    const savedCheckpoint = checkpoint(completedAt)
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, savedCheckpoint)
      await stopNode(started)
      started = undefined

      const missingTarget = join(root, 'missing-checkpoint')
      await cp(sourceStores.dataDirectoryPath, missingTarget, { recursive: true })
      await new FsDatastore(join(missingTarget, 'datastore')).delete(CHECKPOINT_KEY)
      await assert.rejects(
        explicitStores(missingTarget, home).open(),
        /does not preserve legacy record "\/adm\/health\/checkpoint"/
      )

      const lowerTarget = join(root, 'lower-checkpoint')
      await cp(sourceStores.dataDirectoryPath, lowerTarget, { recursive: true })
      await saveHealthCheckpoint(
        new FsDatastore(join(lowerTarget, 'datastore')),
        checkpoint(completedAt - 60_000, {
          height: savedCheckpoint.height - 60_000
        })
      )
      await assert.rejects(
        explicitStores(lowerTarget, home).open(),
        /does not preserve legacy record "\/adm\/health\/checkpoint"/
      )

      const wrongMembershipTarget = join(root, 'wrong-membership')
      await cp(sourceStores.dataDirectoryPath, wrongMembershipTarget, { recursive: true })
      await saveHealthCheckpoint(
        new FsDatastore(join(wrongMembershipTarget, 'datastore')),
        checkpoint(completedAt, { membershipVersion: 'b'.repeat(64) })
      )
      await assert.rejects(
        explicitStores(wrongMembershipTarget, home).open(),
        /does not preserve legacy record "\/adm\/health\/checkpoint"/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('validates the selected checkpoint clock without a visible legacy store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-no-legacy-clock-'))
    const home = join(root, 'absent-home')
    const target = join(root, 'target')
    const stores = explicitStores(target, home)
    let started: StartedNode | undefined

    try {
      started = await startNode(stores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now() + 120_000))
      const checkpointPath = join(stores.datastorePath, 'adm', 'health', 'checkpoint.data')
      const original = await readFile(checkpointPath)
      await stopNode(started)
      started = undefined

      await assert.rejects(
        explicitStores(target, home).open(),
        /Selected health checkpoint[\s\S]*ahead of the local clock/
      )
      const after = await readFile(checkpointPath)
      assert.deepEqual(after, original)

      await saveHealthCheckpoint(new FsDatastore(join(target, 'datastore')), checkpoint(Date.now()))
      await saveRepairEvidence(
        new FsDatastore(join(target, 'datastore')),
        repairEvidence(Date.now() + 120_000, true)
      )
      await assert.rejects(
        explicitStores(target, home).open(),
        /Selected repair-cycle evidence[\s\S]*ahead of the local clock/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('allows a new checkpoint epoch after an intentional membership change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-membership-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'new-membership')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(
        started.stores.datastore,
        checkpoint(Date.now(), { membershipVersion: 'b'.repeat(64) })
      )
      await stopNode(started)
      started = undefined

      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await new FsDatastore(join(target, 'datastore')).delete(CHECKPOINT_KEY)

      await assert.doesNotReject(explicitStores(target, home).open())
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('checks pin protection, identity, and local content without a visible source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-new-host-'))
    const home = join(root, 'source-home')
    const absentHome = join(root, 'absent-home')
    const sourceStores = legacyStores(home)
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      await new FileRegistry(started.stores.datastore).save({
        ...temporaryRecord(CONTENT_CID.toString(), Date.now()),
        state: 'confirmed',
        expiresAt: null,
        confirmedAt: Date.now()
      })
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now()))
      await stopNode(started)
      started = undefined

      const missingPins = join(root, 'missing-pins')
      await cp(sourceStores.dataDirectoryPath, missingPins, { recursive: true })
      await rm(join(missingPins, 'datastore', 'pinned-block'), { recursive: true, force: true })
      await assert.rejects(
        explicitStores(missingPins, absentHome).open(),
        /without per-block pin metadata/
      )

      const missingIdentity = join(root, 'missing-identity')
      await cp(sourceStores.dataDirectoryPath, missingIdentity, { recursive: true })
      await new FsDatastore(join(missingIdentity, 'datastore')).delete(SELF_KEY)
      await assert.rejects(
        explicitStores(missingIdentity, absentHome).open(),
        /missing the peer identity/
      )

      const missingBlockstore = join(root, 'missing-blockstore')
      await cp(
        join(sourceStores.dataDirectoryPath, 'datastore'),
        join(missingBlockstore, 'datastore'),
        {
          recursive: true
        }
      )
      await assert.rejects(
        explicitStores(missingBlockstore, absentHome).open(),
        /requires locally held content/
      )

      const completeTarget = join(root, 'complete-target')
      await cp(sourceStores.dataDirectoryPath, completeTarget, { recursive: true })
      started = await startNode(explicitStores(completeTarget, absentHome))
      assert.equal(await started.node.pins.isPinned(CONTENT_CID), true)
      await started.node.gc()
      assert.deepEqual(
        await readUnixFsFile(started.stores, CONTENT_CID),
        Buffer.from(CONTENT_BYTES)
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not promote an unreadable temporary record on a new host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-unreadable-record-'))
    const home = join(root, 'source-home')
    const absentHome = join(root, 'absent-home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const now = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      await new FileRegistry(started.stores.datastore).save(
        temporaryRecord(CONTENT_CID.toString(), now)
      )
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })

      const recordPath = join(target, 'datastore', 'adm', 'files', `${CONTENT_CID.toString()}.data`)
      const original = await readFile(recordPath)
      await chmod(recordPath, 0o000)
      try {
        await assert.rejects(
          explicitStores(target, absentHome).open(),
          /Cannot read datastore namespace "adm\/files":/
        )
      } finally {
        await chmod(recordPath, 0o600)
      }
      assert.deepEqual(await readFile(recordPath), original)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects obsolete repair success after a placement-policy change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-policy-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    const completedAt = Date.now()
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveRepairEvidence(started.stores.datastore, {
        ...repairEvidence(completedAt, false),
        policyVersion: 'b'.repeat(64)
      })
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await saveRepairEvidence(
        new FsDatastore(join(target, 'datastore')),
        repairEvidence(completedAt - 60_000, true)
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /does not preserve legacy record "\/adm\/health\/repair-cycle"/
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a legacy store root that is a symbolic link', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-legacy-root-link-'))
    const home = join(root, 'home')
    const sourceStores = legacyStores(home)
    const target = join(root, 'target')
    let started: StartedNode | undefined

    try {
      started = await startNode(sourceStores)
      await saveHealthCheckpoint(started.stores.datastore, checkpoint(Date.now()))
      const sourceCheckpoint = await loadHealthCheckpoint(started.stores.datastore)
      await stopNode(started)
      started = undefined
      await cp(sourceStores.dataDirectoryPath, target, { recursive: true })
      await rm(sourceStores.datastorePath, { recursive: true, force: true })
      await symlink(join(target, 'datastore'), sourceStores.datastorePath, 'dir')

      await assert.rejects(explicitStores(target, home).open(), /must not be a symbolic link/)
      assert.deepEqual(
        await loadHealthCheckpoint(new FsDatastore(join(target, 'datastore'))),
        sourceCheckpoint
      )
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not print a content identifier when startup cannot read a registry record', async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const entry = join(repoRoot, 'dist', 'index.js')
    assert.equal(existsSync(entry), true, 'dist/index.js must exist before the process-level check')

    const home = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-process-'))
    const dataDir = join(home, '.adm-ipfs-test')
    const stores = createPersistentStores(
      { storeFolder: '.adm-ipfs-test' },
      {
        homeDirectory: home,
        membershipVersion: MEMBERSHIP,
        repairPolicyVersion: REPAIR_POLICY_VERSION
      }
    )
    let started: StartedNode | undefined

    try {
      started = await startNode(stores)
      await started.stores.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await pinFile(started.node, CONTENT_CID)
      await new FileRegistry(started.stores.datastore).save(
        temporaryRecord(CONTENT_CID.toString(), Date.now())
      )
      await stopNode(started)
      started = undefined

      const recordPath = join(
        dataDir,
        'datastore',
        'adm',
        'files',
        `${CONTENT_CID.toString()}.data`
      )
      await chmod(recordPath, 0o000)

      const output = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [entry], {
            cwd: repoRoot,
            env: {
              ...process.env,
              HOME: home,
              IPFS_NODE_CONFIG: 'test'
            }
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString()
          })
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString()
          })
          child.on('error', reject)
          child.on('close', (code) => {
            resolve({ code, stdout, stderr })
          })
        }
      )

      const combined = `${output.stdout}\n${output.stderr}`
      assert.notEqual(output.code, 0)
      assert.equal(combined.includes(CONTENT_CID.toString()), false)
      assert.match(combined, /Cannot read datastore namespace "adm\/files": EACCES/)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      try {
        await chmod(
          join(dataDir, 'datastore', 'adm', 'files', `${CONTENT_CID.toString()}.data`),
          0o600
        )
      } catch {
        // The store may not have been created.
      }
      await rm(home, { recursive: true, force: true })
    }
  })
})
