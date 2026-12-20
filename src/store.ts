import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import { homedir } from 'os'
import { join } from 'path'
import { config } from './config.js'
import { membershipVersion } from './health/membership.js'
import { repairPolicyVersion } from './storage/repairEvidence.js'
import { prepareDataDirectory, resolveDataDirectory } from './storage/dataDirectory.js'
import { logger } from './utils/logger.js'

interface PersistentStoreSettings {
  storeFolder: string
  dataDir?: string
}

interface PersistentStoreOptions {
  homeDirectory?: string
  membershipVersion?: string
  repairPolicyVersion?: string
}

export interface PersistentStores {
  dataDirectoryPath: string
  blockstorePath: string
  datastorePath: string
  blockstore: FsBlockstore
  datastore: FsDatastore
  open(): Promise<void>
}

/**
 * Create one persistent store set from validated node configuration.
 *
 * Tests and process entry points use the same path selection and migration
 * validation, while a caller can supply a different home directory without
 * changing process-wide state.
 *
 * @param settings Validated store-folder and optional absolute-path settings
 * @param options Home and membership context used for migration checks
 */
export function createPersistentStores(
  settings: PersistentStoreSettings,
  options: PersistentStoreOptions = {}
): PersistentStores {
  const userHomeDir = options.homeDirectory ?? homedir()
  const legacyDataDirectoryPath = resolveDataDirectory(
    { storeFolder: settings.storeFolder },
    userHomeDir
  )
  const dataDirectoryPath = resolveDataDirectory(settings, userHomeDir)
  const blockstorePath = join(dataDirectoryPath, 'blockstore')
  const datastorePath = join(dataDirectoryPath, 'datastore')
  const blockstore = new FsBlockstore(blockstorePath)
  const datastore = new FsDatastore(datastorePath)

  return {
    dataDirectoryPath,
    blockstorePath,
    datastorePath,
    blockstore,
    datastore,
    async open(): Promise<void> {
      await prepareDataDirectory(dataDirectoryPath, {
        explicit: settings.dataDir !== undefined,
        legacyDirectory: settings.dataDir === undefined ? undefined : legacyDataDirectoryPath,
        membershipVersion: options.membershipVersion,
        repairPolicyVersion: options.repairPolicyVersion
      })
      await blockstore.open()
      await datastore.open()
    }
  }
}

const persistentStores = createPersistentStores(config, {
  membershipVersion: membershipVersion(config.nodes),
  repairPolicyVersion: repairPolicyVersion(config.replication.placement)
})

export const dataDirectoryPath = persistentStores.dataDirectoryPath
export const blockstorePath = persistentStores.blockstorePath
export const datastorePath = persistentStores.datastorePath
export const blockstore = persistentStores.blockstore
export const datastore = persistentStores.datastore

/**
 * Create the store directories if they are missing.
 *
 * Both stores default to `createIfMissing`, so this is safe to call on an
 * existing store and makes a first run on a clean machine deterministic instead
 * of relying on the first write to create the directory tree.
 */
export async function openStores(): Promise<void> {
  await persistentStores.open()
  logger.info(
    { event: 'data_directory', dataDirectory: dataDirectoryPath },
    'Persistent data directory ready'
  )
}
