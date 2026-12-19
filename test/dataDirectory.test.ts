import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { FsBlockstore } from 'blockstore-fs'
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
    await writeFile(join(legacy, 'datastore', 'peer-key'), 'state')

    await assert.rejects(
      prepareDataDirectory(explicit, legacy),
      (err: unknown) =>
        err instanceof DataDirectoryError &&
        /legacy directory[\s\S]*contains persistent node state/.test(err.message)
    )
  })

  it('accepts a copied store when the explicit target is initialized', async () => {
    const legacy = join(directory, 'initialized-legacy')
    const explicit = join(directory, 'initialized-explicit')
    for (const path of [legacy, explicit]) {
      await mkdir(join(path, 'blockstore'), { recursive: true })
      await mkdir(join(path, 'datastore'), { recursive: true })
      await writeFile(join(path, 'datastore', 'peer-key'), 'state')
    }

    await assert.doesNotReject(prepareDataDirectory(explicit, legacy))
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
})
