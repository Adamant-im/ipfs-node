import { config } from './config.js'
import { createIpfsNode, createUnixFs } from './ipfs-node.js'
import { blockstore, datastore, openStores } from './store.js'
import { assertDirectPinsProtected } from './storage/pinning.js'
import { logger, scrubLogValue } from './utils/logger.js'
import { getAllowNodesMultiaddrs } from './utils/utils.js'
import type { IpfsNode } from './ipfs-node.js'

function abortStartup(err: unknown): never {
  const message = scrubLogValue(err instanceof Error ? err.message : String(err))
  console.error(message)
  process.exit(1)
}

try {
  await openStores()
} catch (err) {
  abortStartup(err)
}

/**
 * The Helia node backing the HTTP API.
 *
 * Created at import time so that the API routers can share a single node. See
 * `createIpfsNode` for the composition and why the Helia defaults are avoided.
 */
let startedHelia: IpfsNode
try {
  startedHelia = await createIpfsNode({
    blockstore,
    datastore,
    listen: config.peerDiscovery.listen,
    bootstrap: config.peerDiscovery.bootstrap,
    allow: getAllowNodesMultiaddrs()
  })
  await assertDirectPinsProtected(startedHelia)
} catch (err) {
  abortStartup(err)
}

export const helia = startedHelia

helia.libp2p.getMultiaddrs().forEach((addr) => {
  logger.info(`Listening on ${addr.toString()}`)
})

helia.libp2p.addEventListener('peer:discovery', (evt) => {
  logger.info(`Discovered peer: ${evt.detail.id.toString()}`)
})

helia.libp2p.addEventListener('peer:connect', (evt) => {
  logger.info(`Peer connected: ${evt.detail.toString()}`)
})

helia.libp2p.addEventListener('peer:disconnect', (evt) => {
  logger.info(`Peer disconnected: ${evt.detail.toString()}`)
})

helia.events.addEventListener('stop', () => {
  logger.info('Helia node stopped')
})

logger.info(`Helia is running! PeerID: ${helia.libp2p.peerId.toString()}`)

export const ifs = createUnixFs(helia)
