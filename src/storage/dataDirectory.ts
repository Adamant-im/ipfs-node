import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  mkdir,
  opendir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { NextToLast } from 'blockstore-fs/sharding'
import { Key } from 'interface-datastore'
import { checkpointAheadOfClock, parseCheckpointShape } from '../health/persistence.js'
import type { HealthCheckpoint } from '../health/state.js'
import { parseEvidenceShape, type RepairCycleEvidence } from './repairEvidence.js'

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
  /** Placement-policy digest used to compare repair evidence during migration. */
  repairPolicyVersion?: string
}

const decoder = new TextDecoder()
const SELF_KEY = new Key('/pkcs8/self')
const CHECKPOINT_KEY = new Key('/adm/health/checkpoint')
const REPAIR_STATE_KEY = new Key('/adm/health/repair-cycle')
const REGISTRY_DIRECTORY = join('adm', 'files')
const BLOCK_SHARDING = new NextToLast()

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
  kind: 'blockstore' | 'datastore',
  selectedDirectory?: string,
  legacyDirectory?: string,
  deep = false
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

  if (!deep) {
    try {
      const entries = await opendir(path)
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

  let hasEntries = false
  const pending = [path]
  const visited = new Set<string>()

  try {
    while (pending.length > 0) {
      const current = pending.pop()
      if (current === undefined) continue

      const resolved = await realpath(current)
      if (selectedDirectory !== undefined && !isWithin(selectedDirectory, resolved)) {
        throw new DataDirectoryError(
          `Persistent store "${path}" resolves outside selected data directory ` +
            `"${selectedDirectory}"`
        )
      }
      if (legacyDirectory !== undefined && isSameOrWithin(legacyDirectory, resolved)) {
        throw new DataDirectoryError(
          `Persistent store "${path}" resolves into legacy data directory "${legacyDirectory}"`
        )
      }
      if (visited.has(resolved)) continue
      visited.add(resolved)

      const entries = await opendir(current)
      for await (const entry of entries) {
        const entryPath = join(entry.parentPath, entry.name)
        if (entry.isDirectory()) {
          pending.push(entryPath)
        } else if (entry.isSymbolicLink()) {
          const target = await realpath(entryPath)
          const targetStats = await stat(entryPath)
          if (selectedDirectory !== undefined && !isWithin(selectedDirectory, target)) {
            throw new DataDirectoryError(
              `Persistent store link "${entryPath}" resolves outside selected data directory ` +
                `"${selectedDirectory}"`
            )
          }
          if (legacyDirectory !== undefined && isSameOrWithin(legacyDirectory, target)) {
            throw new DataDirectoryError(
              `Persistent store link "${entryPath}" resolves into legacy data directory ` +
                `"${legacyDirectory}"`
            )
          }
          if (targetStats.isDirectory()) {
            pending.push(entryPath)
          }
        } else if (entry.isFile()) {
          if (kind === 'datastore') {
            hasEntries ||= entry.name.endsWith('.data')
          } else if (!hasEntries && entry.name.endsWith(BLOCK_SHARDING.extension)) {
            try {
              BLOCK_SHARDING.decode(entry.name)
              hasEntries = true
            } catch {
              // A foreign or temporary file is not a blockstore entry.
            }
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    throw new DataDirectoryError(`Cannot read persistent store "${path}": ${errorMessage(err)}`)
  }

  return { isDirectory: true, hasEntries, canonicalPath }
}

async function inspectPersistentStore(
  dataDirectory: string,
  selectedDirectory?: string,
  legacyDirectory?: string,
  deep = false
): Promise<PersistentStoreState> {
  const [blockstore, datastore] = await Promise.all([
    inspectPersistentDirectory(
      join(dataDirectory, 'blockstore'),
      'blockstore',
      selectedDirectory,
      legacyDirectory,
      deep
    ),
    inspectPersistentDirectory(
      join(dataDirectory, 'datastore'),
      'datastore',
      selectedDirectory,
      legacyDirectory,
      deep
    )
  ])
  return { blockstore, datastore }
}

function isPopulated(store: PersistentStoreState): boolean {
  return store.blockstore.hasEntries || store.datastore.hasEntries
}

function datastoreFilePath(dataDirectory: string, key: Key): string {
  const components = key.toString().split('/').filter(Boolean)
  const name = components.pop()
  if (name === undefined) {
    throw new DataDirectoryError(`Cannot resolve datastore key "${key.toString()}"`)
  }
  return join(dataDirectory, 'datastore', ...components, `${name}.data`)
}

interface DatastoreRecord {
  exists: boolean
  value?: unknown
}

function decodeJsonRecord(value: Uint8Array, path: string): unknown {
  try {
    return JSON.parse(decoder.decode(value)) as unknown
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot parse persistent datastore record "${path}": ${errorMessage(err)}`
    )
  }
}

async function readOptionalDatastoreValue(
  dataDirectory: string,
  key: Key
): Promise<Uint8Array | null> {
  const path = datastoreFilePath(dataDirectory, key)
  try {
    return await readFile(path)
  } catch (err) {
    if (isMissing(err)) {
      return null
    }
    throw new DataDirectoryError(
      `Cannot read persistent datastore record "${path}": ${errorMessage(err)}`
    )
  }
}

async function readOptionalCheckpoint(
  dataDirectory: string
): Promise<DatastoreRecord & { checkpoint?: HealthCheckpoint }> {
  const value = await readOptionalDatastoreValue(dataDirectory, CHECKPOINT_KEY)
  if (value === null) {
    return { exists: false }
  }

  const path = datastoreFilePath(dataDirectory, CHECKPOINT_KEY)
  const parsed = parseCheckpointShape(decodeJsonRecord(value, path))
  return { exists: true, value: parsed, checkpoint: parsed ?? undefined }
}

async function readOptionalRepairEvidence(
  dataDirectory: string
): Promise<DatastoreRecord & { evidence?: RepairCycleEvidence }> {
  const value = await readOptionalDatastoreValue(dataDirectory, REPAIR_STATE_KEY)
  if (value === null) {
    return { exists: false }
  }

  const path = datastoreFilePath(dataDirectory, REPAIR_STATE_KEY)
  const parsed = parseEvidenceShape(decodeJsonRecord(value, path))
  return { exists: true, value: parsed, evidence: parsed ?? undefined }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

async function registryRecordNames(dataDirectory: string): Promise<Set<string>> {
  const path = join(dataDirectory, 'datastore', REGISTRY_DIRECTORY)
  const records = new Set<string>()
  let entries
  try {
    entries = await opendir(path)
  } catch (err) {
    if (isMissing(err)) {
      return records
    }
    throw new DataDirectoryError(
      `Cannot inspect lifecycle registry "${path}": ${errorMessage(err)}`
    )
  }

  try {
    for await (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.data')) {
        records.add(entry.name)
      }
    }
  } catch (err) {
    throw new DataDirectoryError(`Cannot read lifecycle registry "${path}": ${errorMessage(err)}`)
  }
  return records
}

async function assertMigrationIntegrity(
  targetDirectory: string,
  legacyDirectory: string,
  target: PersistentStoreState,
  legacy: PersistentStoreState,
  membershipVersion?: string,
  repairPolicy?: string
): Promise<void> {
  if (!isPopulated(legacy)) {
    return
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

  const now = Date.now()
  const [legacyCheckpointRecord, targetCheckpointRecord] = await Promise.all([
    readOptionalCheckpoint(legacyDirectory),
    readOptionalCheckpoint(targetDirectory)
  ])
  const legacyCheckpoint = legacyCheckpointRecord.checkpoint
  const targetCheckpoint = targetCheckpointRecord.checkpoint

  if (legacyCheckpoint !== undefined && checkpointAheadOfClock(legacyCheckpoint, now)) {
    throw new DataDirectoryError(
      `Legacy health checkpoint is ahead of the local clock by more than the tolerated window. ` +
        'Correct the clock before migrating persistent state.'
    )
  }
  if (targetCheckpoint !== undefined && checkpointAheadOfClock(targetCheckpoint, now)) {
    throw new DataDirectoryError(
      `Target health checkpoint is ahead of the local clock by more than the tolerated window. ` +
        'Correct the clock before opening the migrated store.'
    )
  }

  let targetIsAuthoritative = false
  if (
    membershipVersion !== undefined &&
    legacyCheckpoint?.membershipVersion === membershipVersion
  ) {
    if (
      targetCheckpoint === undefined ||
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
    targetIsAuthoritative = targetCheckpoint.completedAt > legacyCheckpoint.completedAt
  } else if (
    membershipVersion !== undefined &&
    legacyCheckpoint !== undefined &&
    targetCheckpoint !== undefined &&
    targetCheckpoint.membershipVersion === membershipVersion &&
    targetCheckpoint.completedAt > legacyCheckpoint.completedAt
  ) {
    targetIsAuthoritative = true
  }

  if (legacy.blockstore.hasEntries && !target.blockstore.hasEntries && !targetIsAuthoritative) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" has no copied blockstore content while legacy ` +
        `directory "${legacyDirectory}" is populated. Copy the complete legacy directory and retry.`
    )
  }

  if (membershipVersion !== undefined && repairPolicy !== undefined) {
    const [legacyRepairRecord, targetRepairRecord] = await Promise.all([
      readOptionalRepairEvidence(legacyDirectory),
      readOptionalRepairEvidence(targetDirectory)
    ])
    const legacyRepair = legacyRepairRecord.evidence
    const targetRepair = targetRepairRecord.evidence

    if (legacyRepairRecord.exists && legacyRepair === undefined) {
      throw new DataDirectoryError(
        `Legacy repair-cycle evidence is unreadable or malformed in "${legacyDirectory}". ` +
          'Repair it before migrating persistent state.'
      )
    }
    if (
      legacyRepair?.membershipVersion === membershipVersion &&
      legacyRepair.policyVersion === repairPolicy
    ) {
      if (
        legacyRepair.startedAt > now ||
        (legacyRepair.lastCompletedAt !== null && legacyRepair.lastCompletedAt > now)
      ) {
        throw new DataDirectoryError(
          `Legacy repair-cycle evidence is ahead of the local clock in "${legacyDirectory}". ` +
            'Correct the clock before migrating persistent state.'
        )
      }
      if (targetRepairRecord.exists && targetRepair === undefined) {
        throw new DataDirectoryError(
          `Target repair-cycle evidence is malformed in "${targetDirectory}". ` +
            'Restore the complete datastore before startup.'
        )
      }
      if (
        targetRepair === undefined ||
        targetRepair.membershipVersion !== membershipVersion ||
        targetRepair.policyVersion !== repairPolicy
      ) {
        throw new DataDirectoryError(
          `Data directory "${targetDirectory}" is missing matching repair-cycle evidence. ` +
            'Copy /adm/health/repair-cycle with the complete datastore.'
        )
      }
      if (
        targetRepair.startedAt > now ||
        (targetRepair.lastCompletedAt !== null && targetRepair.lastCompletedAt > now)
      ) {
        throw new DataDirectoryError(
          `Target repair-cycle evidence is ahead of the local clock in "${targetDirectory}". ` +
            'Correct the clock before opening the migrated store.'
        )
      }

      const targetCompletion = targetRepair.lastCompletedAt ?? Number.NEGATIVE_INFINITY
      const legacyCompletion = legacyRepair.lastCompletedAt ?? Number.NEGATIVE_INFINITY
      if (targetCompletion < legacyCompletion) {
        throw new DataDirectoryError(
          `Data directory "${targetDirectory}" predates the legacy repair-cycle result. ` +
            'Copy the latest complete datastore or invalidate it and run a fresh repair cycle.'
        )
      }
      if (
        targetCompletion === legacyCompletion &&
        (targetRepair.lastCompletedSuccessfully !== legacyRepair.lastCompletedSuccessfully ||
          targetRepair.lastCompletedBacklog !== legacyRepair.lastCompletedBacklog ||
          targetRepair.lastCompletedExamined !== legacyRepair.lastCompletedExamined ||
          targetRepair.lastCompletedStillMissing !== legacyRepair.lastCompletedStillMissing ||
          targetRepair.lastCompletedUnrecoverable !== legacyRepair.lastCompletedUnrecoverable)
      ) {
        throw new DataDirectoryError(
          `Data directory "${targetDirectory}" does not match the legacy repair-cycle result. ` +
            'Copy the complete datastore before startup.'
        )
      }
    }
  }

  const [legacyRegistry, targetRegistry] = await Promise.all([
    registryRecordNames(legacyDirectory),
    registryRecordNames(targetDirectory)
  ])
  const missingRegistryRecords = [...legacyRegistry].filter((name) => !targetRegistry.has(name))
  if (missingRegistryRecords.length > 0 && !targetIsAuthoritative) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" is missing ${missingRegistryRecords.length} lifecycle ` +
        `registry record(s) from "${legacyDirectory}". Copy /adm/files before startup so ` +
        'temporary uploads keep their state.'
    )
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
  try {
    await Promise.all([
      mkdir(join(dataDirectory, 'blockstore'), { recursive: true, mode: 0o700 }),
      mkdir(join(dataDirectory, 'datastore'), { recursive: true, mode: 0o700 })
    ])
  } catch (err) {
    throw new DataDirectoryError(
      `Cannot create persistent stores below "${dataDirectory}": ${errorMessage(err)}`
    )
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

  let sameAsLegacy = false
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

    const sameLexicalPath = legacyPath === selectedPath
    if (
      canonicalLegacy !== undefined &&
      canonicalLegacy === canonicalDirectory &&
      !sameLexicalPath
    ) {
      throw new DataDirectoryError(
        `Data directory "${selectedPath}" resolves to the legacy directory "${legacyPath}". ` +
          'Use the exact legacy path or a separate path for migrated state.'
      )
    }
    sameAsLegacy =
      canonicalLegacy !== undefined && canonicalLegacy === canonicalDirectory && sameLexicalPath

    const [targetStore, legacyStore] = await Promise.all([
      inspectPersistentStore(
        selectedPath,
        canonicalDirectory,
        sameAsLegacy ? undefined : canonicalLegacy,
        !sameAsLegacy && canonicalLegacy !== undefined
      ),
      canonicalLegacy === undefined || sameAsLegacy
        ? {
            blockstore: { isDirectory: false, hasEntries: false },
            datastore: { isDirectory: false, hasEntries: false }
          }
        : inspectPersistentStore(legacyPath, undefined, undefined, true)
    ])

    if (canonicalLegacy !== undefined && !sameAsLegacy) {
      await assertMigrationIntegrity(
        selectedPath,
        legacyPath,
        targetStore,
        legacyStore,
        options.membershipVersion,
        options.repairPolicyVersion
      )
    }
  } else {
    await inspectPersistentStore(selectedPath, options.explicit ? canonicalDirectory : undefined)
  }

  await ensureStoreDirectories(selectedPath)

  if (options.explicit && !sameAsLegacy) {
    await verifyWritable(selectedPath)
  }
  await Promise.all([
    verifyWritable(join(selectedPath, 'blockstore')),
    verifyWritable(join(selectedPath, 'datastore'))
  ])
}
