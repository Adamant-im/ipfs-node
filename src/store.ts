import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import { homedir } from 'os'
import { join } from 'path'
import { config } from './config.js'
import { prepareDataDirectory, resolveDataDirectory } from './storage/dataDirectory.js'
import { logger } from './utils/logger.js'

const userHomeDir = homedir()
const legacyDataDirectoryPath = resolveDataDirectory(
  { storeFolder: config.storeFolder },
  userHomeDir
)

export const dataDirectoryPath = resolveDataDirectory(config, userHomeDir)
export const blockstorePath = join(dataDirectoryPath, 'blockstore')
export const datastorePath = join(dataDirectoryPath, 'datastore')

export const blockstore = new FsBlockstore(blockstorePath)
export const datastore = new FsDatastore(datastorePath)

/**
 * Create the store directories if they are missing.
 *
 * Both stores default to `createIfMissing`, so this is safe to call on an
 * existing store and makes a first run on a clean machine deterministic instead
 * of relying on the first write to create the directory tree.
 */
export async function openStores(): Promise<void> {
  await prepareDataDirectory(
    dataDirectoryPath,
    config.dataDir === undefined ? undefined : legacyDataDirectoryPath
  )
  await blockstore.open()
  await datastore.open()
  logger.info(
    { event: 'data_directory', dataDirectory: dataDirectoryPath },
    'Persistent data directory ready'
  )
}
