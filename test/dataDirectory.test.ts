import assert from 'node:assert/strict'
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { FsBlockstore } from 'blockstore-fs'
import { NextToLast } from 'blockstore-fs/sharding'
import { FsDatastore } from 'datastore-fs'
import { Key } from 'interface-datastore'
import { CID } from 'multiformats/cid'
import {
  DataDirectoryError,
  normalizeDataDirectory,
  prepareDataDirectory,
  resolveDataDirectory
} from '../src/storage/dataDirectory.js'

const PERSISTED_CID = CID.parse('bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')
const PERSISTED_BYTES = new Uint8Array([1, 2, 3])

let directory: string

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-'))
})

after(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('persistent data directory', () => {
  it('preserves the legacy home-directory layout when dataDir is absent', () => {
    assert.equal(
      resolveDataDirectory({ storeFolder: '.adm-ipfs' }, '/home/ipfs-node'),
      '/home/ipfs-node/.adm-ipfs'
    )
  })

  it('uses an explicit absolute data directory without joining it to HOME', () => {
    const explicit = join(directory, 'explicit')

    assert.equal(
      resolveDataDirectory({ storeFolder: '.adm-ipfs', dataDir: explicit }, '/home/ipfs-node'),
      explicit
    )
  })

  it('rejects relative, root, and malformed explicit paths', () => {
    assert.throws(() => normalizeDataDirectory('relative'), /absolute/)
    assert.throws(() => normalizeDataDirectory(parse(directory).root), /filesystem root/)
    assert.throws(() => normalizeDataDirectory('/tmp/ipfs-node\u0000data'), /control/)
  })

  it('creates an absent directory and verifies that it is writable', async () => {
    const dataDir = join(directory, 'new-data')
    await prepareDataDirectory(dataDir)

    assert.equal((await stat(dataDir)).isDirectory(), true)
  })

  it('creates private data and store directories without changing existing modes', async () => {
    const dataDir = join(directory, 'private-data')
    await prepareDataDirectory(dataDir)

    for (const path of [dataDir, join(dataDir, 'blockstore'), join(dataDir, 'datastore')]) {
      assert.equal((await stat(path)).mode & 0o777, 0o700)
    }

    await chmod(join(dataDir, 'datastore'), 0o750)
    await prepareDataDirectory(dataDir)
    assert.equal((await stat(join(dataDir, 'datastore'))).mode & 0o777, 0o750)
  })

  it('preserves legacy storeFolder spelling and a read-only parent', async () => {
    const home = join(directory, 'legacy-home')
    const dataDir = resolveDataDirectory({ storeFolder: '.adm-ipfs ' }, home)
    await mkdir(join(dataDir, 'blockstore'), { recursive: true, mode: 0o700 })
    await mkdir(join(dataDir, 'datastore'), { recursive: true, mode: 0o700 })
    await writeFile(join(dataDir, 'blockstore', 'block'), 'content')
    await writeFile(join(dataDir, 'datastore', 'record'), 'state')
    await chmod(dataDir, 0o500)

    try {
      await assert.doesNotReject(prepareDataDirectory(dataDir, { explicit: false }))
    } finally {
      await chmod(dataDir, 0o700)
    }

    assert.equal(dataDir, join(home, '.adm-ipfs '))
  })

  it('rejects a non-directory data path', async () => {
    const dataDir = join(directory, 'not-a-directory')
    await writeFile(dataDir, 'file')

    await assert.rejects(
      prepareDataDirectory(dataDir),
      (err: unknown) => err instanceof DataDirectoryError && /data directory/i.test(err.message)
    )
  })

  it('refuses an empty explicit directory beside populated legacy state', async () => {
    const legacy = join(directory, 'legacy')
    const explicit = join(directory, 'empty-explicit')
    await mkdir(join(legacy, 'blockstore'), { recursive: true })
    await mkdir(join(legacy, 'datastore'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'peer-key.data'), 'state')

    await assert.rejects(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy }),
      (err: unknown) => err instanceof DataDirectoryError && /no copied datastore/.test(err.message)
    )
  })

  it('accepts a copied store when the explicit target is initialized', async () => {
    const legacy = join(directory, 'initialized-legacy')
    const explicit = join(directory, 'initialized-explicit')
    for (const path of [legacy, explicit]) {
      await mkdir(join(path, 'blockstore'), { recursive: true })
      await mkdir(join(path, 'datastore'), { recursive: true })
      await writeFile(join(path, 'datastore', 'peer-key.data'), 'state')
    }

    await assert.doesNotReject(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    )
  })

  it('refuses a copied datastore with an empty target blockstore', async () => {
    const legacy = join(directory, 'content-legacy')
    const explicit = join(directory, 'content-explicit')
    for (const path of [legacy, explicit]) {
      await mkdir(join(path, 'blockstore'), { recursive: true })
      await mkdir(join(path, 'datastore'), { recursive: true })
      await writeFile(join(path, 'datastore', 'peer-key.data'), 'state')
    }
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()

    await assert.rejects(
      prepareDataDirectory(explicit, {
        explicit: true,
        legacyDirectory: legacy
      }),
      (err: unknown) =>
        err instanceof DataDirectoryError && /no copied blockstore content/.test(err.message)
    )
  })

  it('uses a bounded non-empty blockstore migration check', async () => {
    const legacy = join(directory, 'partial-blocks-legacy')
    const explicit = join(directory, 'partial-blocks-explicit')
    const source = new FsBlockstore(join(legacy, 'blockstore'))
    const target = new FsBlockstore(join(explicit, 'blockstore'))
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await source.open()
    await target.open()
    await source.put(PERSISTED_CID, PERSISTED_BYTES)
    await source.put(
      CID.parse('bafkreihfzyt2g6pbd4rhk67deek7xh33xams74spn72eqq5qhx2ypphvii'),
      new Uint8Array([4, 5, 6])
    )
    await target.put(PERSISTED_CID, PERSISTED_BYTES)
    await source.close()
    await target.close()

    await assert.doesNotReject(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    )
  })

  it('ignores empty shard directories after the last block is deleted', async () => {
    const legacy = join(directory, 'empty-shards-legacy')
    const explicit = join(directory, 'empty-shards-explicit')
    for (const path of [legacy, explicit]) {
      await mkdir(join(path, 'blockstore'), { recursive: true })
      await mkdir(join(path, 'datastore'), { recursive: true })
      await writeFile(join(path, 'datastore', 'peer-key.data'), 'state')
    }
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.delete(PERSISTED_CID)
    await legacyBlockstore.close()

    await assert.doesNotReject(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    )
  })

  it('rejects a valid block file outside its encoded shard', async () => {
    const dataDir = join(directory, 'misplaced-block')
    const blockstorePath = join(dataDir, 'blockstore')
    const blockstore = new FsBlockstore(blockstorePath)
    await blockstore.open()
    await blockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    const encoded = new NextToLast().encode(PERSISTED_CID)
    await rename(
      join(blockstorePath, encoded.dir, encoded.file),
      join(blockstorePath, encoded.file)
    )
    await blockstore.close()

    await assert.rejects(prepareDataDirectory(dataDir), /outside its expected shard/)
  })

  it('reports fallback store-path files as controlled storage errors', async () => {
    const dataDir = join(directory, 'invalid-fallback')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'blockstore'), 'not a directory')
    await mkdir(join(dataDir, 'datastore'), { recursive: true })

    await assert.rejects(
      prepareDataDirectory(dataDir, { explicit: false }),
      (err: unknown) => err instanceof DataDirectoryError && /must be a directory/.test(err.message)
    )
  })

  it('refuses a target store that links back into legacy state', async () => {
    const legacy = join(directory, 'linked-legacy')
    const explicit = join(directory, 'linked-explicit')
    await mkdir(join(legacy, 'blockstore'), { recursive: true })
    await mkdir(join(legacy, 'datastore'), { recursive: true })
    await mkdir(explicit, { recursive: true })
    await mkdir(join(explicit, 'blockstore'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'peer-key.data'), 'state')
    await symlink(join(legacy, 'datastore'), join(explicit, 'datastore'), 'dir')

    await assert.rejects(
      prepareDataDirectory(explicit, {
        explicit: true,
        legacyDirectory: legacy
      }),
      (err: unknown) =>
        err instanceof DataDirectoryError &&
        /must not be a symbolic link|resolves (?:outside the selected|into the legacy) data directory/.test(
          err.message
        )
    )
  })

  it('rejects an alias of the legacy root while allowing its exact path', async () => {
    const home = join(directory, 'alias-home')
    const legacy = join(home, '.adm-ipfs')
    const alias = join(directory, 'legacy-alias')
    await mkdir(join(legacy, 'blockstore'), { recursive: true })
    await mkdir(join(legacy, 'datastore'), { recursive: true })
    await symlink(legacy, alias, 'dir')

    await assert.doesNotReject(
      prepareDataDirectory(legacy, { explicit: true, legacyDirectory: legacy })
    )
    await assert.rejects(
      prepareDataDirectory(alias, { explicit: true, legacyDirectory: legacy }),
      /resolves to the legacy directory/
    )
  })

  it('keeps blockstore and datastore records across store restarts', async () => {
    const dataDir = join(directory, 'restartable')
    const datastoreKey = new Key('/adm/restart/data-dir')
    await prepareDataDirectory(dataDir)

    const initialBlockstore = new FsBlockstore(join(dataDir, 'blockstore'))
    const initialDatastore = new FsDatastore(join(dataDir, 'datastore'))
    await initialBlockstore.open()
    await initialDatastore.open()
    await initialBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await initialDatastore.put(datastoreKey, new TextEncoder().encode('persisted'))
    await initialBlockstore.close()
    await initialDatastore.close()

    const restartedBlockstore = new FsBlockstore(join(dataDir, 'blockstore'))
    const restartedDatastore = new FsDatastore(join(dataDir, 'datastore'))
    await restartedBlockstore.open()
    await restartedDatastore.open()

    const restoredChunks: Uint8Array[] = []
    for await (const chunk of restartedBlockstore.get(PERSISTED_CID)) {
      restoredChunks.push(chunk)
    }
    assert.deepEqual(Buffer.concat(restoredChunks), Buffer.from(PERSISTED_BYTES))
    assert.equal(new TextDecoder().decode(await restartedDatastore.get(datastoreKey)), 'persisted')

    await restartedBlockstore.close()
    await restartedDatastore.close()
  })

  it('rejects a store-root symbolic link on an explicit path', async () => {
    const dataDir = join(directory, 'root-link')
    await mkdir(join(dataDir, 'datastore'), { recursive: true })
    await symlink(join(dataDir, 'datastore'), join(dataDir, 'blockstore'), 'dir')

    await assert.rejects(prepareDataDirectory(dataDir), /must not be a symbolic link/)
  })

  it('refuses a marker that does not stand in for a complete copy', async () => {
    const legacy = join(directory, 'marker-legacy')
    const explicit = join(directory, 'marker-explicit')
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await mkdir(explicit, { recursive: true })
    await writeFile(
      join(explicit, '.ipfs-node-migration.json'),
      `${JSON.stringify({
        version: 1,
        sourceDirectory: await realpath(legacy),
        targetDirectory: await realpath(explicit),
        completedAt: Date.now()
      })}\n`
    )

    await assert.rejects(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy }),
      /no copied blockstore content/
    )
  })

  it('does not record a migration marker for an empty legacy directory', async () => {
    const legacy = join(directory, 'empty-legacy')
    const explicit = join(directory, 'empty-legacy-target')
    await mkdir(join(legacy, 'blockstore'), { recursive: true })
    await mkdir(join(legacy, 'datastore'), { recursive: true })
    await mkdir(join(explicit, 'blockstore'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'target-key')

    await prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    await assert.rejects(stat(join(explicit, '.ipfs-node-migration.json')), { code: 'ENOENT' })

    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await assert.rejects(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy }),
      /peer identity that does not match|no copied blockstore content/
    )
  })

  it('refuses an initialized store that lost its peer key', async () => {
    const dataDir = join(directory, 'missing-identity')
    await mkdir(join(dataDir, 'datastore', 'adm', 'health'), { recursive: true })
    await mkdir(join(dataDir, 'blockstore'), { recursive: true })
    await writeFile(
      join(dataDir, 'datastore', 'adm', 'health', 'checkpoint.data'),
      JSON.stringify({
        height: 0,
        completedAt: Date.now(),
        membershipVersion: 'a'.repeat(64),
        attestedPeers: 0
      })
    )

    await assert.rejects(prepareDataDirectory(dataDir), /missing the peer identity/)
  })

  it('refuses a missing blockstore when local content is still required', async () => {
    const dataDir = join(directory, 'missing-blockstore')
    await mkdir(join(dataDir, 'datastore', 'pin'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'pinned-block'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(dataDir, 'datastore', 'pkcs8', 'self.data'), 'key')
    await writeFile(join(dataDir, 'datastore', 'pin', 'pin.data'), 'pin')
    await writeFile(join(dataDir, 'datastore', 'pinned-block', 'block.data'), 'ref')

    await assert.rejects(prepareDataDirectory(dataDir), /requires locally held content/)
  })

  it('refuses direct pins without per-block metadata', async () => {
    const dataDir = join(directory, 'missing-pinned-block')
    await mkdir(join(dataDir, 'datastore', 'pin'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(dataDir, 'blockstore'), { recursive: true })
    await writeFile(join(dataDir, 'datastore', 'pkcs8', 'self.data'), 'key')
    await writeFile(join(dataDir, 'datastore', 'pin', 'pin.data'), 'pin')
    const blockstore = new FsBlockstore(join(dataDir, 'blockstore'))
    await blockstore.open()
    await blockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await blockstore.close()

    await assert.rejects(prepareDataDirectory(dataDir), /without per-block pin metadata/)
  })

  it('does not include a content identifier in a namespace read error', async () => {
    const dataDir = join(directory, 'unreadable-registry-unit')
    const recordPath = join(
      dataDir,
      'datastore',
      'adm',
      'files',
      `${PERSISTED_CID.toString()}.data`
    )
    await mkdir(join(dataDir, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'adm', 'files'), { recursive: true })
    await mkdir(join(dataDir, 'blockstore'), { recursive: true })
    await writeFile(join(dataDir, 'datastore', 'pkcs8', 'self.data'), 'key')
    await writeFile(recordPath, '{"cid":"x"}')
    await chmod(recordPath, 0o000)

    try {
      await assert.rejects(prepareDataDirectory(dataDir), (err: unknown) => {
        return (
          err instanceof DataDirectoryError &&
          /Cannot read datastore namespace "adm\/files": EACCES/.test(err.message) &&
          !err.message.includes(PERSISTED_CID.toString())
        )
      })
    } finally {
      await chmod(recordPath, 0o600)
    }
  })

  it('allows post-migration changes before the next checkpoint and after a membership change', async () => {
    const legacy = join(directory, 'drift-legacy')
    const explicit = join(directory, 'drift-explicit')
    const membership = 'a'.repeat(64)
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(explicit, 'blockstore'), { recursive: true })
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const targetBlockstore = new FsBlockstore(join(explicit, 'blockstore'))
    await targetBlockstore.open()
    await targetBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await targetBlockstore.close()

    await prepareDataDirectory(explicit, {
      explicit: true,
      legacyDirectory: legacy,
      membershipVersion: membership
    })
    await mkdir(join(explicit, 'datastore', 'adm', 'files'), { recursive: true })
    await writeFile(
      join(explicit, 'datastore', 'adm', 'files', `${PERSISTED_CID.toString()}.data`),
      '{"state":"temporary"}'
    )

    await assert.doesNotReject(
      prepareDataDirectory(explicit, {
        explicit: true,
        legacyDirectory: legacy,
        membershipVersion: membership
      })
    )
    await assert.doesNotReject(
      prepareDataDirectory(explicit, {
        explicit: true,
        legacyDirectory: legacy,
        membershipVersion: 'b'.repeat(64)
      })
    )
  })

  it('does not create a directory inside legacy state when dataDir follows a symlink', async () => {
    const legacy = join(directory, 'symlink-child-legacy')
    const link = join(directory, 'symlink-child-link')
    await mkdir(join(legacy, 'blockstore'), { recursive: true })
    await mkdir(join(legacy, 'datastore'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'peer-key.data'), 'state')
    await symlink(legacy, link, 'dir')

    await assert.rejects(
      prepareDataDirectory(join(link, 'accidental-subdir'), {
        explicit: true,
        legacyDirectory: legacy
      }),
      /resolves below the legacy directory/
    )
    await assert.rejects(stat(join(legacy, 'accidental-subdir')), { code: 'ENOENT' })
  })

  it('refuses a populated blockstore that lost its peer key', async () => {
    const dataDir = join(directory, 'blocks-without-identity')
    await mkdir(join(dataDir, 'datastore'), { recursive: true })
    const blockstore = new FsBlockstore(join(dataDir, 'blockstore'))
    await blockstore.open()
    await blockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await blockstore.close()

    await assert.rejects(prepareDataDirectory(dataDir), /missing the peer identity/)
  })

  it('keeps a malformed fallback checkpoint from aborting startup', async () => {
    const dataDir = join(directory, 'fallback-malformed-checkpoint')
    await mkdir(join(dataDir, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'adm', 'health'), { recursive: true })
    await mkdir(join(dataDir, 'blockstore'), { recursive: true })
    await writeFile(join(dataDir, 'datastore', 'pkcs8', 'self.data'), 'key')
    await writeFile(join(dataDir, 'datastore', 'adm', 'health', 'checkpoint.data'), '{bad')

    await assert.doesNotReject(prepareDataDirectory(dataDir, { explicit: false }))
  })

  it('refuses a fallback store whose pins remain after the blocks were removed', async () => {
    const dataDir = join(directory, 'fallback-empty-shards')
    const blockstore = new FsBlockstore(join(dataDir, 'blockstore'))
    await mkdir(join(dataDir, 'datastore', 'pin'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'pinned-block'), { recursive: true })
    await mkdir(join(dataDir, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(dataDir, 'datastore', 'pkcs8', 'self.data'), 'key')
    await writeFile(join(dataDir, 'datastore', 'pin', 'pin.data'), 'pin')
    await writeFile(join(dataDir, 'datastore', 'pinned-block', 'block.data'), 'ref')
    await blockstore.open()
    await blockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await blockstore.delete(PERSISTED_CID)
    await blockstore.close()

    await assert.rejects(
      prepareDataDirectory(dataDir, { explicit: false }),
      /requires locally held content/
    )
  })

  it('refuses a marker and checkpoint that do not stand in for copied blocks', async () => {
    const legacy = join(directory, 'marker-checkpoint-legacy')
    const explicit = join(directory, 'marker-checkpoint-explicit')
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(legacy, 'datastore', 'adm', 'files'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'adm', 'health'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(
      join(legacy, 'datastore', 'adm', 'files', `${PERSISTED_CID.toString()}.data`),
      '{"state":"temporary"}'
    )
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    const completedAt = Date.now()
    await writeFile(
      join(explicit, '.ipfs-node-migration.json'),
      `${JSON.stringify({
        version: 1,
        sourceDirectory: await realpath(legacy),
        targetDirectory: await realpath(explicit),
        completedAt
      })}\n`
    )
    await writeFile(
      join(explicit, 'datastore', 'adm', 'health', 'checkpoint.data'),
      JSON.stringify({
        height: 0,
        completedAt: completedAt - 1_000,
        membershipVersion: 'a'.repeat(64),
        attestedPeers: 0
      })
    )

    await assert.rejects(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy }),
      /no copied blockstore content/
    )
  })

  it('refuses an emptied target while the populated legacy copy remains', async () => {
    const legacy = join(directory, 'operated-legacy')
    const explicit = join(directory, 'operated-explicit')
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const targetBlockstore = new FsBlockstore(join(explicit, 'blockstore'))
    await targetBlockstore.open()
    await targetBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await targetBlockstore.close()

    await prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    const emptied = new FsBlockstore(join(explicit, 'blockstore'))
    await emptied.open()
    await emptied.delete(PERSISTED_CID)
    await emptied.close()

    await assert.rejects(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy }),
      /no copied blockstore content/
    )
    await rm(legacy, { recursive: true, force: true })
    await assert.doesNotReject(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    )
  })

  it('refuses a marker with completedAt 0 and a copied checkpoint on an empty target', async () => {
    const legacy = join(directory, 'forged-marker-legacy')
    const explicit = join(directory, 'forged-marker-explicit')
    const completedAt = Date.now() - 86_400_000
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(legacy, 'datastore', 'adm', 'files'), { recursive: true })
    await mkdir(join(legacy, 'datastore', 'adm', 'health'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await mkdir(join(explicit, 'datastore', 'adm', 'health'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    await writeFile(
      join(legacy, 'datastore', 'adm', 'files', `${PERSISTED_CID.toString()}.data`),
      '{"state":"temporary"}'
    )
    const checkpoint = JSON.stringify({
      height: 0,
      completedAt,
      membershipVersion: 'a'.repeat(64),
      attestedPeers: 0
    })
    await writeFile(join(legacy, 'datastore', 'adm', 'health', 'checkpoint.data'), checkpoint)
    await writeFile(join(explicit, 'datastore', 'adm', 'health', 'checkpoint.data'), checkpoint)
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await writeFile(
      join(explicit, '.ipfs-node-migration.json'),
      `${JSON.stringify({
        version: 1,
        sourceDirectory: await realpath(legacy),
        targetDirectory: await realpath(explicit),
        completedAt: 0
      })}\n`
    )

    await assert.rejects(
      prepareDataDirectory(explicit, {
        explicit: true,
        legacyDirectory: legacy,
        membershipVersion: 'a'.repeat(64)
      }),
      /no copied blockstore content/
    )
  })

  it('ignores a stale legacy symlink after a completed migration', async () => {
    const legacy = join(directory, 'stale-legacy')
    const explicit = join(directory, 'stale-explicit')
    await mkdir(join(legacy, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(legacy, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const legacyBlockstore = new FsBlockstore(join(legacy, 'blockstore'))
    await legacyBlockstore.open()
    await legacyBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await legacyBlockstore.close()
    await mkdir(join(explicit, 'datastore', 'pkcs8'), { recursive: true })
    await writeFile(join(explicit, 'datastore', 'pkcs8', 'self.data'), 'legacy-key')
    const targetBlockstore = new FsBlockstore(join(explicit, 'blockstore'))
    await targetBlockstore.open()
    await targetBlockstore.put(PERSISTED_CID, PERSISTED_BYTES)
    await targetBlockstore.close()

    await prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    await symlink(join(legacy, 'datastore'), join(legacy, 'datastore', 'stale-link'))

    await assert.doesNotReject(
      prepareDataDirectory(explicit, { explicit: true, legacyDirectory: legacy })
    )
  })

  it('reports a dangling data-directory symbolic link', async () => {
    const dataDir = join(directory, 'dangling-data-dir')
    await symlink(join(directory, 'missing-data-dir-target'), dataDir)

    await assert.rejects(prepareDataDirectory(dataDir), /symbolic link whose target is missing/)
  })

  it('refuses a fallback datastore namespace that is a symbolic link', async () => {
    const dataDir = join(directory, 'fallback-namespace-link')
    const outside = join(directory, 'fallback-namespace-outside')
    await mkdir(join(dataDir, 'datastore', 'adm'), { recursive: true })
    await mkdir(join(dataDir, 'blockstore'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'record.data'), '{"state":"temporary"}')
    await symlink(outside, join(dataDir, 'datastore', 'adm', 'files'), 'dir')

    await assert.rejects(
      prepareDataDirectory(dataDir, { explicit: false }),
      /must not be a symbolic link/
    )
  })
})
