import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  opendir,
  readFile,
  realpath,
  rename,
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
const MIGRATION_MARKER_FILE = '.ipfs-node-migration.json'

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
          throw new DataDirectoryError(
            `Persistent store "${path}" contains symbolic link "${entryPath}"`
          )
        } else if (entry.isFile()) {
          if (kind === 'datastore') {
            hasEntries ||= entry.name.endsWith('.data')
          } else if (entry.name.endsWith(BLOCK_SHARDING.extension)) {
            let cid
            try {
              cid = BLOCK_SHARDING.decode(entry.name)
            } catch (err) {
              throw new DataDirectoryError(
                `Blockstore file "${entryPath}" has an invalid name: ${errorMessage(err)}`
              )
            }
            const encoded = BLOCK_SHARDING.encode(cid)
            const expected = join(encoded.dir, encoded.file)
            const actual = relative(path, entryPath)
            if (actual !== expected) {
              throw new DataDirectoryError(
                `Blockstore file "${entryPath}" is outside its expected shard "${expected}"`
              )
            }
            hasEntries = true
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
  bytes?: Uint8Array
}

interface MigrationMarker {
  version: 1
  sourceDirectory: string
  targetDirectory: string
  completedAt: number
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
  if (parsed === null) {
    throw new DataDirectoryError(`Persistent checkpoint "${path}" is malformed`)
  }
  return { exists: true, bytes: value, checkpoint: parsed }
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
  if (parsed === null) {
    throw new DataDirectoryError(`Persistent repair-cycle evidence "${path}" is malformed`)
  }
  return { exists: true, bytes: value, evidence: parsed }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right))
}

function markerPath(dataDirectory: string): string {
  return join(dataDirectory, MIGRATION_MARKER_FILE)
}

async function readMigrationMarker(dataDirectory: string): Promise<MigrationMarker | null> {
  const path = markerPath(dataDirectory)
  let contents: Uint8Array
  try {
    const stats = await lstat(path)
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new DataDirectoryError(`Migration marker "${path}" must be a regular file`)
    }
    contents = await readFile(path)
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    if (isMissing(err)) {
      return null
    }
    throw new DataDirectoryError(`Cannot read migration marker "${path}": ${errorMessage(err)}`)
  }

  const value = decodeJsonRecord(contents, path)
  if (
    typeof value !== 'object' ||
    value === null ||
    (value as Partial<MigrationMarker>).version !== 1 ||
    typeof (value as Partial<MigrationMarker>).sourceDirectory !== 'string' ||
    typeof (value as Partial<MigrationMarker>).targetDirectory !== 'string' ||
    !isAbsolute((value as Partial<MigrationMarker>).sourceDirectory as string) ||
    !isAbsolute((value as Partial<MigrationMarker>).targetDirectory as string) ||
    !Number.isSafeInteger((value as Partial<MigrationMarker>).completedAt) ||
    ((value as Partial<MigrationMarker>).completedAt as number) < 0
  ) {
    throw new DataDirectoryError(`Migration marker "${path}" is malformed`)
  }

  return value as MigrationMarker
}

async function writeMigrationMarker(dataDirectory: string, marker: MigrationMarker): Promise<void> {
  const path = markerPath(dataDirectory)
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`

  try {
    await writeFile(temporaryPath, `${JSON.stringify(marker)}\n`, {
      flag: 'wx',
      mode: 0o600
    })
    await rename(temporaryPath, path)
  } catch (err) {
    try {
      await unlink(temporaryPath)
    } catch {
      // The temporary file may not have been created.
    }
    throw new DataDirectoryError(
      `Cannot record successful migration in "${path}": ${errorMessage(err)}`
    )
  }
}

async function datastoreNamespaceRecords(
  dataDirectory: string,
  namespace: string
): Promise<Map<string, Uint8Array>> {
  const root = join(dataDirectory, 'datastore', namespace)
  const records = new Map<string, Uint8Array>()
  const pending = [root]
  const visited = new Set<string>()

  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) continue

    let entries
    try {
      entries = await opendir(current)
    } catch (err) {
      if (isMissing(err) && current === root) {
        return records
      }
      throw new DataDirectoryError(
        `Cannot inspect datastore namespace "${current}": ${errorMessage(err)}`
      )
    }

    const canonical = await realpath(current)
    if (visited.has(canonical)) continue
    visited.add(canonical)

    try {
      for await (const entry of entries) {
        const entryPath = join(entry.parentPath, entry.name)
        if (entry.isDirectory()) {
          pending.push(entryPath)
        } else if (entry.isSymbolicLink()) {
          throw new DataDirectoryError(
            `Datastore namespace "${root}" contains symbolic link "${entryPath}"`
          )
        } else if (entry.isFile() && entry.name.endsWith('.data')) {
          records.set(relative(root, entryPath), await readFile(entryPath))
        }
      }
    } catch (err) {
      throw new DataDirectoryError(
        `Cannot read datastore namespace "${current}": ${errorMessage(err)}`
      )
    }
  }

  return records
}

async function assertMatchingNamespace(
  sourceDirectory: string,
  targetDirectory: string,
  namespace: string
): Promise<void> {
  const [source, target] = await Promise.all([
    datastoreNamespaceRecords(sourceDirectory, namespace),
    datastoreNamespaceRecords(targetDirectory, namespace)
  ])
  const missing = [...source].filter(
    ([name, value]) => !target.has(name) || !equalBytes(target.get(name)!, value)
  )
  const extra = [...target.keys()].filter((name) => !source.has(name))

  if (missing.length > 0 || extra.length > 0) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" does not match legacy datastore ` +
        `namespace "${namespace}" (${missing.length} missing or changed, ${extra.length} extra). ` +
        'Copy the complete datastore before startup.'
    )
  }
}

async function assertSelectedOperationalState(
  dataDirectory: string,
  membershipVersion?: string,
  repairPolicy?: string
): Promise<void> {
  const now = Date.now()
  const [checkpointRecord, repairRecord] = await Promise.all([
    readOptionalCheckpoint(dataDirectory),
    readOptionalRepairEvidence(dataDirectory)
  ])
  const checkpoint = checkpointRecord.checkpoint
  const repair = repairRecord.evidence

  if (
    checkpoint !== undefined &&
    checkpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(checkpoint, now)
  ) {
    throw new DataDirectoryError(
      `Selected health checkpoint in "${dataDirectory}" is ahead of the local clock by more ` +
        'than the tolerated window. Correct the clock before startup.'
    )
  }

  if (
    repair !== undefined &&
    repair.membershipVersion === membershipVersion &&
    repair.policyVersion === repairPolicy &&
    (repair.startedAt > now || (repair.lastCompletedAt !== null && repair.lastCompletedAt > now))
  ) {
    throw new DataDirectoryError(
      `Selected repair-cycle evidence in "${dataDirectory}" is ahead of the local clock. ` +
        'Correct the clock before startup.'
    )
  }
}

function migrationMatches(
  marker: MigrationMarker | null,
  sourceDirectory: string,
  targetDirectory: string
): boolean {
  return marker?.sourceDirectory === sourceDirectory && marker.targetDirectory === targetDirectory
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
  if (legacyCheckpoint === undefined || legacyCheckpoint.membershipVersion === membershipVersion) {
    assertMatchingOptionalRecord(
      legacyCheckpointRecord,
      targetCheckpointRecord,
      targetDirectory,
      '/adm/health/checkpoint'
    )
  }
  if (
    legacyCheckpoint !== undefined &&
    legacyCheckpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(legacyCheckpoint, now)
  ) {
    throw new DataDirectoryError(
      `Legacy health checkpoint is ahead of the local clock by more than the tolerated window. ` +
        'Correct the clock before migrating persistent state.'
    )
  }
  if (
    targetCheckpoint !== undefined &&
    targetCheckpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(targetCheckpoint, now)
  ) {
    throw new DataDirectoryError(
      `Target health checkpoint is ahead of the local clock by more than the tolerated window. ` +
        'Correct the clock before opening the migrated store.'
    )
  }

  if (legacy.blockstore.hasEntries && !target.blockstore.hasEntries) {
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
    if (
      legacyRepair === undefined ||
      (legacyRepair.membershipVersion === membershipVersion &&
        legacyRepair.policyVersion === repairPolicy)
    ) {
      assertMatchingOptionalRecord(
        legacyRepairRecord,
        targetRepairRecord,
        targetDirectory,
        '/adm/health/repair-cycle'
      )
    }
    if (
      legacyRepair !== undefined &&
      legacyRepair.membershipVersion === membershipVersion &&
      legacyRepair.policyVersion === repairPolicy &&
      (legacyRepair.startedAt > now ||
        (legacyRepair.lastCompletedAt !== null && legacyRepair.lastCompletedAt > now))
    ) {
      throw new DataDirectoryError(
        `Legacy repair-cycle evidence is ahead of the local clock in "${legacyDirectory}". ` +
          'Correct the clock before migrating persistent state.'
      )
    }
    if (
      targetRepair !== undefined &&
      targetRepair.membershipVersion === membershipVersion &&
      targetRepair.policyVersion === repairPolicy &&
      (targetRepair.startedAt > now ||
        (targetRepair.lastCompletedAt !== null && targetRepair.lastCompletedAt > now))
    ) {
      throw new DataDirectoryError(
        `Target repair-cycle evidence is ahead of the local clock in "${targetDirectory}". ` +
          'Correct the clock before opening the migrated store.'
      )
    }
  }

  for (const namespace of [REGISTRY_DIRECTORY, join('adm', 'pin-intent'), 'pin', 'pinned-block']) {
    await assertMatchingNamespace(legacyDirectory, targetDirectory, namespace)
  }
}

function assertMatchingOptionalRecord(
  source: DatastoreRecord,
  target: DatastoreRecord,
  targetDirectory: string,
  label: string
): void {
  if (
    source.exists !== target.exists ||
    (source.bytes !== undefined &&
      target.bytes !== undefined &&
      !equalBytes(source.bytes, target.bytes))
  ) {
    throw new DataDirectoryError(
      `Data directory "${targetDirectory}" does not preserve legacy record "${label}". ` +
        'Copy the complete datastore before startup.'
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
  const legacyPath =
    options.explicit && options.legacyDirectory !== undefined
      ? resolve(options.legacyDirectory)
      : undefined

  if (
    legacyPath !== undefined &&
    legacyPath !== selectedPath &&
    isWithin(legacyPath, selectedPath)
  ) {
    throw new DataDirectoryError(
      `Data directory "${selectedPath}" is inside legacy directory "${legacyPath}". ` +
        'Use the exact legacy path or choose a separate target outside it.'
    )
  }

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
  let migrationToRecord: { sourceDirectory: string; targetDirectory: string } | undefined
  if (legacyPath !== undefined) {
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
      !sameLexicalPath &&
      isWithin(canonicalLegacy, canonicalDirectory)
    ) {
      throw new DataDirectoryError(
        `Data directory "${selectedPath}" resolves below legacy directory "${legacyPath}". ` +
          'Use the exact legacy path or choose a separate target outside it.'
      )
    }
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

    const targetStore = await inspectPersistentStore(
      selectedPath,
      canonicalDirectory,
      sameAsLegacy ? undefined : canonicalLegacy,
      true
    )
    if (canonicalLegacy !== undefined && !sameAsLegacy) {
      const marker = await readMigrationMarker(selectedPath)
      const completed = migrationMatches(marker, canonicalLegacy, canonicalDirectory)

      if (!completed) {
        const legacyStore = await inspectPersistentStore(legacyPath, undefined, undefined, true)
        await assertMigrationIntegrity(
          selectedPath,
          legacyPath,
          targetStore,
          legacyStore,
          options.membershipVersion,
          options.repairPolicyVersion
        )
        migrationToRecord = {
          sourceDirectory: canonicalLegacy,
          targetDirectory: canonicalDirectory
        }
      }
    }
  } else if (options.explicit) {
    await inspectPersistentStore(selectedPath, canonicalDirectory, undefined, true)
  } else {
    await inspectPersistentStore(selectedPath)
  }

  if (options.explicit) {
    await assertSelectedOperationalState(
      selectedPath,
      options.membershipVersion,
      options.repairPolicyVersion
    )
  }

  await ensureStoreDirectories(selectedPath)

  if (options.explicit && !sameAsLegacy) {
    await verifyWritable(selectedPath)
  }
  await Promise.all([
    verifyWritable(join(selectedPath, 'blockstore')),
    verifyWritable(join(selectedPath, 'datastore'))
  ])

  if (migrationToRecord !== undefined) {
    await writeMigrationMarker(selectedPath, {
      version: 1,
      ...migrationToRecord,
      completedAt: Date.now()
    })
  }
}
