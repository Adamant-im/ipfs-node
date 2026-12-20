import assert from 'node:assert/strict'
import { chmod, cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import { Key } from 'interface-datastore'
import { CID } from 'multiformats/cid'
import { createIpfsNode, type IpfsNode } from '../../src/ipfs-node.js'
import { loadHealthCheckpoint, saveHealthCheckpoint } from '../../src/health/persistence.js'
import { createPersistentStores, type PersistentStores } from '../../src/store.js'
import { DEFAULT_REPLICATION_CONFIG } from '../../src/storage/config.js'
import { FileRegistry, type FileRecord } from '../../src/storage/registry.js'
import { repairPolicyVersion, type RepairCycleEvidence } from '../../src/storage/repairEvidence.js'

const LISTEN = ['/ip4/127.0.0.1/tcp/0']
const CONTENT_CID = CID.parse('bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')
const NEW_CONTENT_CID = CID.parse('bafkreihfzyt2g6pbd4rhk67deek7xh33xams74spn72eqq5qhx2ypphvii')
const CONTENT_BYTES = new Uint8Array([1, 2, 3])
const SELF_KEY = new Key('/pkcs8/self')
const CHECKPOINT_KEY = new Key('/adm/health/checkpoint')
const REPAIR_STATE_KEY = new Key('/adm/health/repair-cycle')
const MEMBERSHIP = 'a'.repeat(64)
const REPAIR_POLICY_VERSION = repairPolicyVersion(DEFAULT_REPLICATION_CONFIG.placement)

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
          /Cannot read persistent datastore record[\s\S]*pkcs8\/self\.data/
        )
      } finally {
        await chmod(identityPath, 0o600)
      }

      const checkpointPath = join(sourceStores.datastorePath, 'adm', 'health', 'checkpoint.data')
      await chmod(checkpointPath, 0o000)
      try {
        await assert.rejects(
          explicitStores(target, home).open(),
          /Cannot read persistent datastore record[\s\S]*adm\/health\/checkpoint\.data/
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
      await saveHealthCheckpoint(
        new FsDatastore(join(target, 'datastore')),
        checkpoint(completedAt + 60_000)
      )
      await saveRepairEvidence(
        new FsDatastore(join(target, 'datastore')),
        repairEvidence(completedAt - 60_000, true)
      )

      await assert.rejects(
        explicitStores(target, home).open(),
        /predates the legacy repair-cycle result/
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
        /missing .* lifecycle registry record/
      )

      const newerTarget = join(root, 'newer-target')
      await cp(sourceStores.dataDirectoryPath, newerTarget, { recursive: true })
      await saveHealthCheckpoint(
        new FsDatastore(join(newerTarget, 'datastore')),
        checkpoint(completedAt + 60_000)
      )
      await new FsBlockstore(join(newerTarget, 'blockstore')).delete(CONTENT_CID)
      await rm(join(newerTarget, 'datastore', 'adm', 'files'), {
        recursive: true,
        force: true
      })
      await assert.doesNotReject(explicitStores(newerTarget, home).open())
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

      await assert.rejects(
        explicitStores(target, home).open(),
        /resolves (?:outside selected|into legacy) data directory/
      )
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
        /does not preserve the legacy health checkpoint/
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
        /does not preserve the legacy health checkpoint/
      )

      const wrongMembershipTarget = join(root, 'wrong-membership')
      await cp(sourceStores.dataDirectoryPath, wrongMembershipTarget, { recursive: true })
      await saveHealthCheckpoint(
        new FsDatastore(join(wrongMembershipTarget, 'datastore')),
        checkpoint(completedAt, { membershipVersion: 'b'.repeat(64) })
      )
      await assert.rejects(
        explicitStores(wrongMembershipTarget, home).open(),
        /does not preserve the legacy health checkpoint/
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
})
