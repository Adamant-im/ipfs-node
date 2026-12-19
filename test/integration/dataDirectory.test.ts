import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import { CID } from 'multiformats/cid'
import { createIpfsNode, type IpfsNode } from '../../src/ipfs-node.js'
import { loadHealthCheckpoint, saveHealthCheckpoint } from '../../src/health/persistence.js'
import { prepareDataDirectory } from '../../src/storage/dataDirectory.js'

const LISTEN = ['/ip4/127.0.0.1/tcp/0']
const CONTENT_CID = CID.parse('bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku')
const CONTENT_BYTES = new Uint8Array([1, 2, 3])

interface StartedNode {
  node: IpfsNode
  blockstore: FsBlockstore
  datastore: FsDatastore
}

async function startNode(dataDir: string): Promise<StartedNode> {
  await prepareDataDirectory(dataDir)
  const blockstore = new FsBlockstore(join(dataDir, 'blockstore'))
  const datastore = new FsDatastore(join(dataDir, 'datastore'))
  await blockstore.open()
  await datastore.open()
  const node = await createIpfsNode({ blockstore, datastore, listen: LISTEN })
  return { node, blockstore, datastore }
}

async function stopNode(started: StartedNode): Promise<void> {
  await started.node.stop()
  await started.blockstore.close()
  await started.datastore.close()
}

describe('explicit data directory integration', () => {
  it('preserves the peer identity, content, and health checkpoint across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ipfs-node-data-dir-integration-'))
    let started: StartedNode | undefined
    const completedAt = Date.now()
    const checkpoint = {
      height: Math.floor(completedAt / 60_000) * 60_000,
      completedAt,
      membershipVersion: 'a'.repeat(64),
      attestedPeers: 0
    }

    try {
      started = await startNode(directory)
      const peerId = started.node.libp2p.peerId.toString()
      await started.blockstore.put(CONTENT_CID, CONTENT_BYTES)
      await saveHealthCheckpoint(started.datastore, checkpoint)
      await stopNode(started)
      started = undefined

      started = await startNode(directory)
      const restoredChunks: Uint8Array[] = []
      for await (const chunk of started.blockstore.get(CONTENT_CID)) {
        restoredChunks.push(chunk)
      }

      assert.equal(started.node.libp2p.peerId.toString(), peerId)
      assert.deepEqual(Buffer.concat(restoredChunks), Buffer.from(CONTENT_BYTES))
      assert.deepEqual(await loadHealthCheckpoint(started.datastore), checkpoint)
    } finally {
      if (started !== undefined) {
        await stopNode(started)
      }
      await rm(directory, { recursive: true, force: true })
    }
  })
})
