import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, opendir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve } from 'node:path'

interface DataDirectoryConfig {
  storeFolder: string
  dataDir?: string
}

interface PersistentDirectoryState {
  isDirectory: boolean
  hasEntries: boolean
}

interface PersistentStoreState {
  blockstore: PersistentDirectoryState
  datastore: PersistentDirectoryState
}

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

function isRootPath(value: string): boolean {
  return value === parse(value).root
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

async function inspectPersistentDirectory(path: string): Promise<PersistentDirectoryState> {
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

  let entries
  try {
    entries = await opendir(path)
    try {
      return { isDirectory: true, hasEntries: (await entries.read()) !== null }
    } finally {
      await entries.close()
    }
  } catch (err) {
    throw new DataDirectoryError(`Cannot read persistent store "${path}": ${errorMessage(err)}`)
  }
}

async function inspectPersistentStore(dataDirectory: string): Promise<PersistentStoreState> {
  const [blockstore, datastore] = await Promise.all([
    inspectPersistentDirectory(join(dataDirectory, 'blockstore')),
    inspectPersistentDirectory(join(dataDirectory, 'datastore'))
  ])
  return { blockstore, datastore }
}

function isPopulated(store: PersistentStoreState): boolean {
  return store.blockstore.hasEntries || store.datastore.hasEntries
}

function isInitialized(store: PersistentStoreState): boolean {
  return store.blockstore.isDirectory && store.datastore.isDirectory && store.datastore.hasEntries
}

async function ensureDirectory(dataDirectory: string): Promise<void> {
  try {
    await mkdir(dataDirectory, { recursive: true })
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
 * @param dataDirectory Effective normalized directory used for both stores
 * @param legacyDirectory Optional legacy `$HOME/<storeFolder>` path for migration safety
 */
export async function prepareDataDirectory(
  dataDirectory: string,
  legacyDirectory?: string
): Promise<void> {
  const normalized = normalizeDataDirectory(dataDirectory)
  await ensureDirectory(normalized)

  let canonicalDirectory: string
  try {
    canonicalDirectory = await realpath(normalized)
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot resolve data directory "${normalized}": ${errorMessage(err)}`
    )
  }

  if (isRootPath(canonicalDirectory)) {
    throw new DataDirectoryError(`Data directory "${normalized}" resolves to the filesystem root`)
  }

  if (legacyDirectory !== undefined && resolve(legacyDirectory) !== normalized) {
    const [targetStore, legacyStore] = await Promise.all([
      inspectPersistentStore(normalized),
      inspectPersistentStore(resolve(legacyDirectory))
    ])

    if (isPopulated(legacyStore) && !isInitialized(targetStore)) {
      throw new DataDirectoryError(
        `Data directory "${normalized}" is empty or uninitialized while legacy directory ` +
          `"${resolve(legacyDirectory)}" contains persistent node state. Stop the node, copy the ` +
          'complete legacy directory into the target, verify ownership and content, and retry.'
      )
    }
  }

  await verifyWritable(normalized)
}
