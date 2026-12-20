import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, opendir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { FsDatastore } from 'datastore-fs'
import { Key } from 'interface-datastore'
import { parseCheckpoint } from '../health/persistence.js'
import type { HealthCheckpoint } from '../health/state.js'

interface DataDirectoryConfig {
  storeFolder: string
  dataDir?: string
}

interface PersistentDirectoryState {
  isDirectory: boolean
  hasEntries: boolean
  canonicalPath?: string
}

interface PersistentStoreState {
  blockstore: PersistentDirectoryState
  datastore: PersistentDirectoryState
}

export interface PrepareDataDirectoryOptions {
  /** Whether `dataDirectory` came from the strict absolute `dataDir` option. */
  explicit: boolean
  /** Legacy `$HOME/<storeFolder>` path used to detect incomplete migrations. */
  legacyDirectory?: string
  /** Membership digest whose existing checkpoint watermark must be preserved. */
  membershipVersion?: string
}

const decoder = new TextDecoder()
const SELF_KEY = new Key('/pkcs8/self')
const CHECKPOINT_KEY = new Key('/adm/health/checkpoint')

/** A controlled failure while validating or preparing persistent storage. */
export class DataDirectoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DataDirectoryError'
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT'
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ERR_NOT_FOUND'
}

function isRootPath(value: string): boolean {
  return value === parse(value).root
}

function isSameOrWithin(parent: string, child: string): boolean {
  const fromParent = relative(parent, child)
  return (
    fromParent === '' ||
    (fromParent !== '..' && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent))
  )
}

function isWithin(parent: string, child: string): boolean {
  const fromParent = relative(parent, child)
  return (
    fromParent !== '' &&
    fromParent !== '..' &&
    !fromParent.startsWith(`..${sep}`) &&
    !isAbsolute(fromParent)
  )
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

/**
 * Validate and normalize an explicitly configured absolute data directory.
 *
 * The normalized path is used unchanged by startup so that configuration
 * validation, store construction, and the operator-facing log agree about the
 * selected location.
 *
 * @param value Untrusted `dataDir` value from configuration
 */
export function normalizeDataDirectory(value: string): string {
  if (value.trim() !== value || hasControlCharacter(value)) {
    throw new DataDirectoryError('must not contain surrounding whitespace or control characters')
  }
  if (!isAbsolute(value)) {
    throw new DataDirectoryError('must be an absolute path')
  }

  const normalized = resolve(value)
  if (isRootPath(normalized)) {
    throw new DataDirectoryError('must not be the filesystem root')
  }

  return normalized
}

/**
 * Resolve the single directory that owns every persistent node state.
 *
 * `dataDir` is the explicit override. When it is absent, `storeFolder` is kept
 * relative to the process user's home directory for backward compatibility.
 *
 * @param value Validated storage location settings
 * @param userHomeDirectory Home directory used for the legacy fallback
 */
export function resolveDataDirectory(
  value: DataDirectoryConfig,
  userHomeDirectory = homedir()
): string {
  return value.dataDir === undefined
    ? join(userHomeDirectory, value.storeFolder)
    : normalizeDataDirectory(value.dataDir)
}

async function inspectPersistentDirectory(
  path: string,
  selectedDirectory?: string,
  legacyDirectory?: string
): Promise<PersistentDirectoryState> {
  let stats
  try {
    stats = await stat(path)
  } catch (err) {
    if (isMissing(err)) {
      return { isDirectory: false, hasEntries: false }
    }
    throw new DataDirectoryError(`Cannot inspect persistent store "${path}": ${errorMessage(err)}`)
  }

  if (!stats.isDirectory()) {
    throw new DataDirectoryError(`Persistent store "${path}" must be a directory`)
  }

  let canonicalPath: string
  try {
    canonicalPath = await realpath(path)
  } catch (err) {
    throw new DataDirectoryError(`Cannot resolve persistent store "${path}": ${errorMessage(err)}`)
  }

  if (selectedDirectory !== undefined && !isWithin(selectedDirectory, canonicalPath)) {
    throw new DataDirectoryError(
      `Persistent store "${path}" resolves outside selected data directory "${selectedDirectory}"`
    )
  }
  if (legacyDirectory !== undefined && isSameOrWithin(legacyDirectory, canonicalPath)) {
    throw new DataDirectoryError(
      `Persistent store "${path}" resolves into legacy data directory "${legacyDirectory}"`
    )
  }

  let entries
  try {
    entries = await opendir(path)
    try {
      return {
        isDirectory: true,
        hasEntries: (await entries.read()) !== null,
        canonicalPath
      }
    } finally {
      await entries.close()
    }
  } catch (err) {
    throw new DataDirectoryError(`Cannot read persistent store "${path}": ${errorMessage(err)}`)
  }
}

async function inspectPersistentStore(
  dataDirectory: string,
  selectedDirectory?: string,
  legacyDirectory?: string
): Promise<PersistentStoreState> {
  const [blockstore, datastore] = await Promise.all([
    inspectPersistentDirectory(
      join(dataDirectory, 'blockstore'),
      selectedDirectory,
      legacyDirectory
    ),
    inspectPersistentDirectory(join(dataDirectory, 'datastore'), selectedDirectory, legacyDirectory)
  ])
  return { blockstore, datastore }
}

function isPopulated(store: PersistentStoreState): boolean {
  return store.blockstore.hasEntries || store.datastore.hasEntries
}

async function readOptionalDatastoreValue(
  dataDirectory: string,
  key: Key
): Promise<Uint8Array | null> {
  const store = new FsDatastore(join(dataDirectory, 'datastore'), { createIfMissing: false })

  try {
    return await store.get(key)
  } catch (err) {
    if (isNotFound(err)) {
      return null
    }
    throw new DataDirectoryError(
      `Cannot read "${key.toString()}" from "${join(dataDirectory, 'datastore')}": ` +
        errorMessage(err)
    )
  }
}

async function readOptionalCheckpoint(dataDirectory: string): Promise<HealthCheckpoint | null> {
  const value = await readOptionalDatastoreValue(dataDirectory, CHECKPOINT_KEY)
  if (value === null) {
    return null
  }

  try {
    return parseCheckpoint(JSON.parse(decoder.decode(value)) as unknown, Date.now())
  } catch (err) {
    if (err instanceof SyntaxError) {
      return null
    }
    throw err
  }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

async function assertMigrationIntegrity(
  targetDirectory: string,
  legacyDirectory: string,
  target: PersistentStoreState,
  legacy: PersistentStoreState,
  membershipVersion?: string
): Promise<void> {
  if (!isPopulated(legacy)) {
    return
  }

  if (legacy.blockstore.hasEntries && !target.blockstore.hasEntries) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" has no copied blockstore content while legacy ` +
        `directory "${legacyDirectory}" is populated. Copy the complete legacy directory and retry.`
    )
  }
  if (!target.datastore.isDirectory) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" has no copied datastore while legacy directory ` +
        `"${legacyDirectory}" contains persistent node state. Copy the complete legacy directory ` +
        'and retry.'
    )
  }

  const legacyIdentity = await readOptionalDatastoreValue(legacyDirectory, SELF_KEY)
  if (legacyIdentity !== null) {
    const targetIdentity = await readOptionalDatastoreValue(targetDirectory, SELF_KEY)
    if (targetIdentity === null) {
      throw new DataDirectoryError(
        `Data directory "${targetDirectory}" is missing the legacy peer identity. Copy ` +
          `datastore/pkcs8/self.data from "${legacyDirectory}" with the complete store and retry.`
      )
    }
    if (!equalBytes(legacyIdentity, targetIdentity)) {
      throw new DataDirectoryError(
        `Data directory "${targetDirectory}" contains a peer identity that does not match ` +
          `"${legacyDirectory}". Refusing to switch the node to a different Peer ID.`
      )
    }
  }

  if (membershipVersion !== undefined) {
    const legacyCheckpoint = await readOptionalCheckpoint(legacyDirectory)
    if (legacyCheckpoint?.membershipVersion === membershipVersion) {
      const targetCheckpoint = await readOptionalCheckpoint(targetDirectory)
      if (
        targetCheckpoint === null ||
        targetCheckpoint.membershipVersion !== membershipVersion ||
        targetCheckpoint.height < legacyCheckpoint.height ||
        targetCheckpoint.completedAt < legacyCheckpoint.completedAt
      ) {
        throw new DataDirectoryError(
          `Data directory "${targetDirectory}" does not preserve the legacy health checkpoint ` +
            `for membership ${membershipVersion}. Copy the complete datastore, including ` +
            '/adm/health/checkpoint, and retry.'
        )
      }
    }
  }
}

async function ensureDirectory(dataDirectory: string): Promise<void> {
  try {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot create data directory "${dataDirectory}": ${errorMessage(err)}`
    )
  }

  let stats
  try {
    stats = await stat(dataDirectory)
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot inspect data directory "${dataDirectory}": ${errorMessage(err)}`
    )
  }

  if (!stats.isDirectory()) {
    throw new DataDirectoryError(`Data directory "${dataDirectory}" must be a directory`)
  }
}

async function ensureStoreDirectories(dataDirectory: string): Promise<void> {
  await Promise.all([
    mkdir(join(dataDirectory, 'blockstore'), { recursive: true, mode: 0o700 }),
    mkdir(join(dataDirectory, 'datastore'), { recursive: true, mode: 0o700 })
  ])
}

async function verifyWritable(dataDirectory: string): Promise<void> {
  const probePath = join(dataDirectory, `.ipfs-node-write-check-${process.pid}-${randomUUID()}`)

  try {
    await access(dataDirectory, constants.R_OK | constants.W_OK | constants.X_OK)
    await writeFile(probePath, 'ok\n', { flag: 'wx', mode: 0o600 })
  } catch (err) {
    throw new DataDirectoryError(
      `Data directory "${dataDirectory}" cannot be opened and written: ${errorMessage(err)}`
    )
  }

  try {
    await unlink(probePath)
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot remove write check "${probePath}" from the data directory: ${errorMessage(err)}`
    )
  }
}

/**
 * Create and verify the effective persistent directory before Helia starts.
 *
 * When an explicit directory is selected next to a populated legacy store, an
 * empty or uninitialized target is refused. A migration must copy the complete
 * store first because the peer key, content, and operational state are one
 * consistency unit.
 *
 * @param dataDirectory Effective directory used for both stores
 * @param options Preparation mode and optional migration consistency settings
 */
export async function prepareDataDirectory(
  dataDirectory: string,
  options: PrepareDataDirectoryOptions = { explicit: true }
): Promise<void> {
  const selectedPath = options.explicit
    ? normalizeDataDirectory(dataDirectory)
    : resolve(dataDirectory)
  await ensureDirectory(selectedPath)

  let canonicalDirectory: string
  try {
    canonicalDirectory = await realpath(selectedPath)
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot resolve data directory "${selectedPath}": ${errorMessage(err)}`
    )
  }

  if (options.explicit && isRootPath(canonicalDirectory)) {
    throw new DataDirectoryError(`Data directory "${selectedPath}" resolves to the filesystem root`)
  }

  if (options.explicit && options.legacyDirectory !== undefined) {
    const legacyPath = resolve(options.legacyDirectory)
    let canonicalLegacy: string | undefined
    try {
      canonicalLegacy = await realpath(legacyPath)
    } catch (err) {
      if (!isMissing(err)) {
        throw new DataDirectoryError(
          `Cannot resolve legacy data directory "${legacyPath}": ${errorMessage(err)}`
        )
      }
    }

    const [targetStore, legacyStore] = await Promise.all([
      inspectPersistentStore(selectedPath, canonicalDirectory, canonicalLegacy),
      canonicalLegacy === undefined
        ? {
            blockstore: { isDirectory: false, hasEntries: false },
            datastore: { isDirectory: false, hasEntries: false }
          }
        : inspectPersistentStore(legacyPath)
    ])

    if (
      canonicalLegacy !== undefined &&
      canonicalLegacy === canonicalDirectory &&
      legacyPath !== selectedPath
    ) {
      throw new DataDirectoryError(
        `Data directory "${selectedPath}" resolves to the legacy directory "${legacyPath}". ` +
          'Use a separate path for migrated state.'
      )
    }

    if (canonicalLegacy !== undefined && canonicalLegacy !== canonicalDirectory) {
      await assertMigrationIntegrity(
        selectedPath,
        legacyPath,
        targetStore,
        legacyStore,
        options.membershipVersion
      )
    }
  } else if (options.explicit) {
    await inspectPersistentStore(selectedPath, canonicalDirectory)
  }

  await ensureStoreDirectories(selectedPath)

  if (options.explicit) {
    await verifyWritable(selectedPath)
  }
  await Promise.all([
    verifyWritable(join(selectedPath, 'blockstore')),
    verifyWritable(join(selectedPath, 'datastore'))
  ])
}
