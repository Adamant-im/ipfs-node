import { randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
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
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { NextToLast } from 'blockstore-fs/sharding'
import { Key } from 'interface-datastore'
import { CID } from 'multiformats/cid'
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
const INFO_SELF_KEY = new Key('/info/self')
const REGISTRY_NAMESPACE = 'adm/files'
const PIN_INTENT_NAMESPACE = 'adm/pin-intent'
const PIN_NAMESPACE = 'pin'
const PINNED_BLOCK_NAMESPACE = 'pinned-block'
const BLOCK_SHARDING = new NextToLast()
const MIGRATION_MARKER_FILE = '.ipfs-node-migration.json'
const CID_CANDIDATE =
  /\b(?:b[a-z2-7]{6,}|B[A-Z2-7]{6,}|z[1-9A-HJ-NP-Za-km-z]{6,}|f[0-9a-f]{7,}|Qm[1-9A-HJ-NP-Za-km-z]{44})\b/g

/** A controlled failure while validating or preparing persistent storage. */
export class DataDirectoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DataDirectoryError'
  }
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code
  if (typeof code === 'string' && code.length > 0) {
    return code
  }
  if (err instanceof Error && err.name.length > 0) {
    return err.name
  }
  return 'UNKNOWN'
}

function scrubStorageText(value: string): string {
  CID_CANDIDATE.lastIndex = 0
  return value.replace(CID_CANDIDATE, (token) => {
    try {
      CID.parse(token)
      return '[cid]'
    } catch {
      return token
    }
  })
}

function storageFailure(action: string, err: unknown, subject?: string): DataDirectoryError {
  const where = subject === undefined ? '' : ` "${scrubStorageText(subject)}"`
  return new DataDirectoryError(`Cannot ${action}${where}: ${errorCode(err)}`)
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

function namespacePath(dataDirectory: string, namespace: string): string {
  return join(dataDirectory, 'datastore', ...namespace.split('/'))
}

async function classifyEntry(
  entry: Dirent,
  entryPath: string
): Promise<'directory' | 'symlink' | 'file' | 'other'> {
  if (entry.isSymbolicLink()) return 'symlink'
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'

  // Some Linux filesystems report DT_UNKNOWN, so Dirent predicates are not enough.
  const stats = await lstat(entryPath)
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'
  return 'other'
}

async function resolveProspectivePath(path: string): Promise<string> {
  const missing: string[] = []
  let current = resolve(path)

  for (;;) {
    try {
      const resolved = await realpath(current)
      return missing.length === 0 ? resolved : join(resolved, ...missing)
    } catch (err) {
      if (!isMissing(err)) {
        throw storageFailure('resolve data directory', err)
      }
      const parent = dirname(current)
      if (parent === current) {
        throw storageFailure('resolve data directory', err)
      }
      missing.unshift(basename(current))
      current = parent
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err) {
    if (isMissing(err)) {
      return false
    }
    throw storageFailure('inspect data directory', err)
  }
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
  deep = false,
  rejectSymlinkRoot = false
): Promise<PersistentDirectoryState> {
  let stats
  try {
    stats = rejectSymlinkRoot ? await lstat(path) : await stat(path)
  } catch (err) {
    if (isMissing(err)) {
      return { isDirectory: false, hasEntries: false }
    }
    throw storageFailure(`inspect persistent ${kind}`, err)
  }

  if (rejectSymlinkRoot && stats.isSymbolicLink()) {
    throw new DataDirectoryError(`Persistent ${kind} must not be a symbolic link`)
  }

  if (!stats.isDirectory()) {
    throw new DataDirectoryError(`Persistent ${kind} must be a directory`)
  }

  let canonicalPath: string
  try {
    canonicalPath = await realpath(path)
  } catch (err) {
    throw storageFailure(`resolve persistent ${kind}`, err)
  }

  if (selectedDirectory !== undefined && !isWithin(selectedDirectory, canonicalPath)) {
    throw new DataDirectoryError(`Persistent ${kind} resolves outside the selected data directory`)
  }
  if (legacyDirectory !== undefined && isSameOrWithin(legacyDirectory, canonicalPath)) {
    throw new DataDirectoryError(`Persistent ${kind} resolves into the legacy data directory`)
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
      throw storageFailure(`read persistent ${kind}`, err)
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
          `Persistent ${kind} resolves outside the selected data directory`
        )
      }
      if (legacyDirectory !== undefined && isSameOrWithin(legacyDirectory, resolved)) {
        throw new DataDirectoryError(`Persistent ${kind} resolves into the legacy data directory`)
      }
      if (visited.has(resolved)) continue
      visited.add(resolved)

      const entries = await opendir(current)
      for await (const entry of entries) {
        const entryPath = join(entry.parentPath, entry.name)
        const entryKind = await classifyEntry(entry, entryPath)
        if (entryKind === 'directory') {
          pending.push(entryPath)
        } else if (entryKind === 'symlink') {
          throw new DataDirectoryError(`Persistent ${kind} contains a symbolic link`)
        } else if (entryKind === 'file') {
          if (kind === 'datastore') {
            hasEntries ||= entry.name.endsWith('.data')
          } else if (entry.name.endsWith(BLOCK_SHARDING.extension)) {
            let cid
            try {
              cid = BLOCK_SHARDING.decode(entry.name)
            } catch {
              throw new DataDirectoryError('Blockstore file has an invalid name')
            }
            const encoded = BLOCK_SHARDING.encode(cid)
            const expected = join(encoded.dir, encoded.file)
            const actual = relative(path, entryPath)
            if (actual !== expected) {
              throw new DataDirectoryError('Blockstore file is outside its expected shard')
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
    throw storageFailure(`read persistent ${kind}`, err)
  }

  return { isDirectory: true, hasEntries, canonicalPath }
}

async function inspectPersistentStore(
  dataDirectory: string,
  selectedDirectory?: string,
  legacyDirectory?: string,
  deep = false,
  rejectSymlinkRoot = false
): Promise<PersistentStoreState> {
  const [blockstore, datastore] = await Promise.all([
    inspectPersistentDirectory(
      join(dataDirectory, 'blockstore'),
      'blockstore',
      selectedDirectory,
      legacyDirectory,
      deep,
      rejectSymlinkRoot
    ),
    inspectPersistentDirectory(
      join(dataDirectory, 'datastore'),
      'datastore',
      selectedDirectory,
      legacyDirectory,
      deep,
      rejectSymlinkRoot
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
    throw new DataDirectoryError('Cannot resolve a persistent datastore key')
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

function decodeJsonRecord(value: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(decoder.decode(value)) as unknown
  } catch {
    throw new DataDirectoryError(`Cannot parse persistent datastore record "${label}"`)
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
    throw storageFailure('read persistent datastore record', err, key.toString())
  }
}

async function readOptionalCheckpoint(
  dataDirectory: string,
  strict = true
): Promise<DatastoreRecord & { checkpoint?: HealthCheckpoint }> {
  const value = await readOptionalDatastoreValue(dataDirectory, CHECKPOINT_KEY)
  if (value === null) {
    return { exists: false }
  }

  let parsedShape: unknown
  try {
    parsedShape = JSON.parse(decoder.decode(value)) as unknown
  } catch {
    if (!strict) {
      return { exists: true, bytes: value }
    }
    throw new DataDirectoryError(
      'Cannot parse persistent datastore record "/adm/health/checkpoint"'
    )
  }

  const parsed = parseCheckpointShape(parsedShape)
  if (parsed === null) {
    if (!strict) {
      return { exists: true, bytes: value }
    }
    throw new DataDirectoryError('Persistent checkpoint "/adm/health/checkpoint" is malformed')
  }
  return { exists: true, bytes: value, checkpoint: parsed }
}

async function readOptionalRepairEvidence(
  dataDirectory: string,
  strict = true
): Promise<DatastoreRecord & { evidence?: RepairCycleEvidence }> {
  const value = await readOptionalDatastoreValue(dataDirectory, REPAIR_STATE_KEY)
  if (value === null) {
    return { exists: false }
  }

  let parsedShape: unknown
  try {
    parsedShape = JSON.parse(decoder.decode(value)) as unknown
  } catch {
    if (!strict) {
      return { exists: true, bytes: value }
    }
    throw new DataDirectoryError(
      'Cannot parse persistent datastore record "/adm/health/repair-cycle"'
    )
  }

  const parsed = parseEvidenceShape(parsedShape)
  if (parsed === null) {
    if (!strict) {
      return { exists: true, bytes: value }
    }
    throw new DataDirectoryError(
      'Persistent repair-cycle evidence "/adm/health/repair-cycle" is malformed'
    )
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
      throw new DataDirectoryError('Migration marker must be a regular file')
    }
    contents = await readFile(path)
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    if (isMissing(err)) {
      return null
    }
    throw storageFailure('read migration marker', err)
  }

  const value = decodeJsonRecord(contents, MIGRATION_MARKER_FILE)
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
    throw new DataDirectoryError('Migration marker is malformed')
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
    throw storageFailure('record successful migration', err)
  }
}

interface NamespaceEntry {
  name: string
  path: string
}

async function* iterateNamespaceEntries(
  dataDirectory: string,
  namespace: string
): AsyncGenerator<NamespaceEntry> {
  const root = namespacePath(dataDirectory, namespace)
  const pending = [root]
  const visited = new Set<string>()

  try {
    const rootStats = await lstat(root)
    if (rootStats.isSymbolicLink()) {
      throw new DataDirectoryError(`Datastore namespace "${namespace}" must not be a symbolic link`)
    }
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    if (isMissing(err)) {
      return
    }
    throw storageFailure('inspect datastore namespace', err, namespace)
  }

  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(dataDirectory)
  } catch (err) {
    throw storageFailure('inspect datastore namespace', err, namespace)
  }

  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) continue

    let canonical: string
    try {
      canonical = await realpath(current)
    } catch (err) {
      if (isMissing(err) && current === root) {
        return
      }
      throw storageFailure('inspect datastore namespace', err, namespace)
    }
    if (!isSameOrWithin(canonicalRoot, canonical)) {
      throw new DataDirectoryError(
        `Datastore namespace "${namespace}" resolves outside the selected data directory`
      )
    }
    if (visited.has(canonical)) continue
    visited.add(canonical)

    let entries
    try {
      entries = await opendir(current)
    } catch (err) {
      if (isMissing(err) && current === root) {
        return
      }
      throw storageFailure('inspect datastore namespace', err, namespace)
    }

    try {
      for await (const entry of entries) {
        const entryPath = join(entry.parentPath, entry.name)
        const entryKind = await classifyEntry(entry, entryPath)
        if (entryKind === 'directory') {
          pending.push(entryPath)
        } else if (entryKind === 'symlink') {
          throw new DataDirectoryError(
            `Datastore namespace "${namespace}" contains a symbolic link`
          )
        } else if (entryKind === 'file' && entry.name.endsWith('.data')) {
          yield { name: relative(root, entryPath), path: entryPath }
        }
      }
    } catch (err) {
      if (err instanceof DataDirectoryError) {
        throw err
      }
      throw storageFailure('read datastore namespace', err, namespace)
    } finally {
      await entries.close().catch(() => undefined)
    }
  }
}

async function namespaceHasEntries(dataDirectory: string, namespace: string): Promise<boolean> {
  for await (const _entry of iterateNamespaceEntries(dataDirectory, namespace)) {
    return true
  }
  return false
}

async function readNamespaceFile(path: string, namespace: string): Promise<Uint8Array> {
  try {
    return await readFile(path)
  } catch (err) {
    throw storageFailure('read datastore namespace', err, namespace)
  }
}

async function namespaceRecordExists(
  dataDirectory: string,
  namespace: string,
  name: string
): Promise<boolean> {
  try {
    const stats = await lstat(join(namespacePath(dataDirectory, namespace), name))
    return stats.isFile()
  } catch (err) {
    if (isMissing(err)) {
      return false
    }
    throw storageFailure('inspect datastore namespace', err, namespace)
  }
}

async function assertMatchingNamespace(
  sourceDirectory: string,
  targetDirectory: string,
  namespace: string
): Promise<void> {
  let missing = 0
  let extra = 0

  for await (const source of iterateNamespaceEntries(sourceDirectory, namespace)) {
    if (!(await namespaceRecordExists(targetDirectory, namespace, source.name))) {
      missing += 1
      continue
    }
    const [sourceBytes, targetBytes] = await Promise.all([
      readNamespaceFile(source.path, namespace),
      readNamespaceFile(join(namespacePath(targetDirectory, namespace), source.name), namespace)
    ])
    if (!equalBytes(sourceBytes, targetBytes)) {
      missing += 1
    }
  }

  for await (const target of iterateNamespaceEntries(targetDirectory, namespace)) {
    if (!(await namespaceRecordExists(sourceDirectory, namespace, target.name))) {
      extra += 1
    }
  }

  if (missing > 0 || extra > 0) {
    throw new DataDirectoryError(
      `Selected datastore namespace "${namespace}" does not match the legacy copy ` +
        `(${missing} missing or changed, ${extra} extra). Copy the complete datastore before startup.`
    )
  }
}

async function assertNamespaceReadable(dataDirectory: string, namespace: string): Promise<void> {
  for await (const entry of iterateNamespaceEntries(dataDirectory, namespace)) {
    await readNamespaceFile(entry.path, namespace)
  }
}

function recordRequiresLocalContent(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true
  }
  const record = value as {
    state?: unknown
    pinned?: unknown
    heldLocally?: unknown
  }
  if (record.heldLocally !== true) {
    return false
  }
  return record.state === 'confirmed' || record.state === 'temporary' || record.pinned === true
}

async function selectedStoreRequiresLocalContent(dataDirectory: string): Promise<boolean> {
  if (await namespaceHasEntries(dataDirectory, PIN_NAMESPACE)) {
    return true
  }

  for await (const entry of iterateNamespaceEntries(dataDirectory, REGISTRY_NAMESPACE)) {
    const bytes = await readNamespaceFile(entry.path, REGISTRY_NAMESPACE)
    let parsed: unknown
    try {
      parsed = JSON.parse(decoder.decode(bytes)) as unknown
    } catch {
      return true
    }
    if (recordRequiresLocalContent(parsed)) {
      return true
    }
  }

  return false
}

async function blockstoreHasActualBlocks(dataDirectory: string): Promise<boolean> {
  const root = join(dataDirectory, 'blockstore')
  const pending = [root]

  try {
    while (pending.length > 0) {
      const current = pending.pop()
      if (current === undefined) continue

      let entries
      try {
        entries = await opendir(current)
      } catch (err) {
        if (isMissing(err) && current === root) {
          return false
        }
        throw err
      }

      try {
        for await (const entry of entries) {
          const entryPath = join(entry.parentPath, entry.name)
          const entryKind = await classifyEntry(entry, entryPath)
          if (entryKind === 'directory') {
            pending.push(entryPath)
          } else if (entryKind === 'file' && entry.name.endsWith(BLOCK_SHARDING.extension)) {
            try {
              const cid = BLOCK_SHARDING.decode(entry.name)
              const encoded = BLOCK_SHARDING.encode(cid)
              if (relative(root, entryPath) === join(encoded.dir, encoded.file)) {
                return true
              }
            } catch {
              // A non-block file does not count as content.
            }
          }
        }
      } finally {
        await entries.close().catch(() => undefined)
      }
    }
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    throw storageFailure('read persistent blockstore', err)
  }

  return false
}

async function storeLooksInitialized(dataDirectory: string, strict = true): Promise<boolean> {
  if (await blockstoreHasActualBlocks(dataDirectory)) {
    return true
  }
  if ((await readOptionalDatastoreValue(dataDirectory, INFO_SELF_KEY)) !== null) {
    return true
  }
  if ((await readOptionalCheckpoint(dataDirectory, strict)).exists) {
    return true
  }
  if ((await readOptionalRepairEvidence(dataDirectory, strict)).exists) {
    return true
  }
  for (const namespace of [
    REGISTRY_NAMESPACE,
    PIN_INTENT_NAMESPACE,
    PIN_NAMESPACE,
    PINNED_BLOCK_NAMESPACE
  ]) {
    if (await namespaceHasEntries(dataDirectory, namespace)) {
      return true
    }
  }
  return false
}

async function assertSelectedIdentity(dataDirectory: string, strict = true): Promise<void> {
  const identity = await readOptionalDatastoreValue(dataDirectory, SELF_KEY)
  if (identity !== null) {
    return
  }
  if (await storeLooksInitialized(dataDirectory, strict)) {
    throw new DataDirectoryError(
      'Selected datastore is missing the peer identity of an already initialized store. ' +
        'Restore datastore/pkcs8/self.data before startup.'
    )
  }
}

async function assertSelectedPinProtection(dataDirectory: string): Promise<void> {
  const hasPins = await namespaceHasEntries(dataDirectory, PIN_NAMESPACE)
  if (!hasPins) {
    return
  }
  if (!(await namespaceHasEntries(dataDirectory, PINNED_BLOCK_NAMESPACE))) {
    throw new DataDirectoryError(
      'Selected datastore has direct pins without per-block pin metadata. ' +
        'Restore datastore/pinned-block before startup.'
    )
  }
}

async function assertSelectedLocalContent(dataDirectory: string): Promise<void> {
  if (await blockstoreHasActualBlocks(dataDirectory)) {
    return
  }
  if (await selectedStoreRequiresLocalContent(dataDirectory)) {
    throw new DataDirectoryError(
      'Selected blockstore is missing while the datastore still requires locally held content. ' +
        'Restore the complete blockstore before startup.'
    )
  }
}

async function assertSelectedOperationalState(
  dataDirectory: string,
  membershipVersion?: string,
  repairPolicy?: string,
  strict = true
): Promise<void> {
  const now = Date.now()
  const [checkpointRecord, repairRecord] = await Promise.all([
    readOptionalCheckpoint(dataDirectory, strict),
    readOptionalRepairEvidence(dataDirectory, strict)
  ])
  const checkpoint = checkpointRecord.checkpoint
  const repair = repairRecord.evidence

  if (
    checkpoint !== undefined &&
    checkpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(checkpoint, now)
  ) {
    throw new DataDirectoryError(
      'Selected health checkpoint is ahead of the local clock by more than the tolerated window. ' +
        'Correct the clock before startup.'
    )
  }

  if (
    repair !== undefined &&
    repair.membershipVersion === membershipVersion &&
    repair.policyVersion === repairPolicy &&
    (repair.startedAt > now || (repair.lastCompletedAt !== null && repair.lastCompletedAt > now))
  ) {
    throw new DataDirectoryError(
      'Selected repair-cycle evidence is ahead of the local clock. Correct the clock before startup.'
    )
  }
}

async function assertSelectedStoreIntegrity(
  dataDirectory: string,
  membershipVersion?: string,
  repairPolicy?: string,
  strict = true
): Promise<void> {
  await assertSelectedOperationalState(dataDirectory, membershipVersion, repairPolicy, strict)
  await assertSelectedIdentity(dataDirectory, strict)
  await assertSelectedPinProtection(dataDirectory)
  await assertSelectedLocalContent(dataDirectory)
  await assertNamespaceReadable(dataDirectory, REGISTRY_NAMESPACE)
  await assertNamespaceReadable(dataDirectory, PIN_INTENT_NAMESPACE)
}

function migrationMatches(
  marker: MigrationMarker | null,
  sourceDirectory: string,
  targetDirectory: string
): boolean {
  return marker?.sourceDirectory === sourceDirectory && marker.targetDirectory === targetDirectory
}

async function assertLegacyStoreRoots(legacyDirectory: string): Promise<void> {
  for (const kind of ['blockstore', 'datastore'] as const) {
    const path = join(legacyDirectory, kind)
    try {
      const stats = await lstat(path)
      if (stats.isSymbolicLink()) {
        throw new DataDirectoryError(`Persistent ${kind} must not be a symbolic link`)
      }
    } catch (err) {
      if (err instanceof DataDirectoryError) {
        throw err
      }
      if (isMissing(err)) {
        continue
      }
      throw storageFailure(`inspect persistent ${kind}`, err)
    }
  }
}

async function assertPostMigrationSourceGuard(
  targetDirectory: string,
  legacyDirectory: string
): Promise<void> {
  if (
    (await blockstoreHasActualBlocks(legacyDirectory)) &&
    !(await blockstoreHasActualBlocks(targetDirectory))
  ) {
    throw new DataDirectoryError(
      'Selected data directory has no copied blockstore content while the legacy directory is ' +
        'populated. Copy the complete legacy directory and retry.'
    )
  }
}

async function assertIdentityMatch(
  targetDirectory: string,
  legacyDirectory: string
): Promise<void> {
  const legacyIdentity = await readOptionalDatastoreValue(legacyDirectory, SELF_KEY)
  if (legacyIdentity === null) {
    return
  }

  const targetIdentity = await readOptionalDatastoreValue(targetDirectory, SELF_KEY)
  if (targetIdentity === null) {
    throw new DataDirectoryError(
      'Selected data directory is missing the legacy peer identity. Copy ' +
        'datastore/pkcs8/self.data with the complete store and retry.'
    )
  }
  if (!equalBytes(legacyIdentity, targetIdentity)) {
    throw new DataDirectoryError(
      'Selected data directory contains a peer identity that does not match the legacy store. ' +
        'Refusing to switch the node to a different Peer ID.'
    )
  }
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
      'Selected data directory has no copied datastore while the legacy directory contains ' +
        'persistent node state. Copy the complete legacy directory and retry.'
    )
  }

  await assertIdentityMatch(targetDirectory, legacyDirectory)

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
      '/adm/health/checkpoint'
    )
  }
  if (
    legacyCheckpoint !== undefined &&
    legacyCheckpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(legacyCheckpoint, now)
  ) {
    throw new DataDirectoryError(
      'Legacy health checkpoint is ahead of the local clock by more than the tolerated window. ' +
        'Correct the clock before migrating persistent state.'
    )
  }
  if (
    targetCheckpoint !== undefined &&
    targetCheckpoint.membershipVersion === membershipVersion &&
    checkpointAheadOfClock(targetCheckpoint, now)
  ) {
    throw new DataDirectoryError(
      'Target health checkpoint is ahead of the local clock by more than the tolerated window. ' +
        'Correct the clock before opening the migrated store.'
    )
  }

  if (legacy.blockstore.hasEntries && !target.blockstore.hasEntries) {
    throw new DataDirectoryError(
      'Selected data directory has no copied blockstore content while the legacy directory is ' +
        'populated. Copy the complete legacy directory and retry.'
    )
  }

  if (membershipVersion !== undefined && repairPolicy !== undefined) {
    const [legacyRepairRecord, targetRepairRecord] = await Promise.all([
      readOptionalRepairEvidence(legacyDirectory),
      readOptionalRepairEvidence(targetDirectory)
    ])
    const legacyRepair = legacyRepairRecord.evidence
    const targetRepair = targetRepairRecord.evidence
    // Compare the stored bytes even when the source policy is no longer current.
    // A later policy cycle can otherwise revive an obsolete successful sweep.
    assertMatchingOptionalRecord(legacyRepairRecord, targetRepairRecord, '/adm/health/repair-cycle')
    if (
      legacyRepair !== undefined &&
      legacyRepair.membershipVersion === membershipVersion &&
      legacyRepair.policyVersion === repairPolicy &&
      (legacyRepair.startedAt > now ||
        (legacyRepair.lastCompletedAt !== null && legacyRepair.lastCompletedAt > now))
    ) {
      throw new DataDirectoryError(
        'Legacy repair-cycle evidence is ahead of the local clock. ' +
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
        'Target repair-cycle evidence is ahead of the local clock. ' +
          'Correct the clock before opening the migrated store.'
      )
    }
  }

  for (const namespace of [
    REGISTRY_NAMESPACE,
    PIN_INTENT_NAMESPACE,
    PIN_NAMESPACE,
    PINNED_BLOCK_NAMESPACE
  ]) {
    await assertMatchingNamespace(legacyDirectory, targetDirectory, namespace)
  }
}

function assertMatchingOptionalRecord(
  source: DatastoreRecord,
  target: DatastoreRecord,
  label: string
): void {
  if (
    source.exists !== target.exists ||
    (source.bytes !== undefined &&
      target.bytes !== undefined &&
      !equalBytes(source.bytes, target.bytes))
  ) {
    throw new DataDirectoryError(
      `Selected data directory does not preserve legacy record "${label}". ` +
        'Copy the complete datastore before startup.'
    )
  }
}

async function ensureDirectory(dataDirectory: string): Promise<void> {
  try {
    const existing = await lstat(dataDirectory)
    if (existing.isSymbolicLink()) {
      try {
        await stat(dataDirectory)
      } catch (err) {
        if (isMissing(err)) {
          throw new DataDirectoryError('Data directory is a symbolic link whose target is missing')
        }
        throw storageFailure('inspect data directory', err)
      }
    }
  } catch (err) {
    if (err instanceof DataDirectoryError) {
      throw err
    }
    if (!isMissing(err)) {
      throw storageFailure('inspect data directory', err)
    }
  }

  try {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  } catch (err) {
    throw storageFailure('create data directory', err)
  }

  let stats
  try {
    stats = await stat(dataDirectory)
  } catch (err) {
    throw storageFailure('inspect data directory', err)
  }

  if (!stats.isDirectory()) {
    throw new DataDirectoryError('Data directory must be a directory')
  }
}

async function ensureStoreDirectories(dataDirectory: string): Promise<void> {
  try {
    await Promise.all([
      mkdir(join(dataDirectory, 'blockstore'), { recursive: true, mode: 0o700 }),
      mkdir(join(dataDirectory, 'datastore'), { recursive: true, mode: 0o700 })
    ])
  } catch (err) {
    throw storageFailure('create persistent stores', err)
  }
}

async function verifyWritable(dataDirectory: string): Promise<void> {
  const probePath = join(dataDirectory, `.ipfs-node-write-check-${process.pid}-${randomUUID()}`)

  try {
    await access(dataDirectory, constants.R_OK | constants.W_OK | constants.X_OK)
    await writeFile(probePath, 'ok\n', { flag: 'wx', mode: 0o600 })
  } catch (err) {
    throw storageFailure('open and write data directory', err)
  }

  try {
    await unlink(probePath)
  } catch (err) {
    throw storageFailure('remove write check from the data directory', err)
  }
}

/**
 * Create and verify the effective persistent directory before Helia starts.
 *
 * When an explicit directory is selected next to a populated legacy store, an
 * empty or uninitialized target is refused. The first copy must match the
 * source identity and operational records. After `.ipfs-node-migration.json`
 * exists, later starts keep identity and selected-store checks and allow
 * mutable lifecycle, pin, and repair drift.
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
      'Selected data directory is inside the legacy directory. ' +
        'Use the exact legacy path or choose a separate target outside it.'
    )
  }

  const prospectiveDirectory = await resolveProspectivePath(selectedPath)
  let canonicalLegacy: string | undefined
  if (legacyPath !== undefined) {
    try {
      canonicalLegacy = await realpath(legacyPath)
    } catch (err) {
      if (!isMissing(err)) {
        throw storageFailure('resolve legacy data directory', err)
      }
    }
  }

  const sameLexicalPath = legacyPath !== undefined && legacyPath === selectedPath
  if (
    canonicalLegacy !== undefined &&
    !sameLexicalPath &&
    isWithin(canonicalLegacy, prospectiveDirectory)
  ) {
    throw new DataDirectoryError(
      'Selected data directory resolves below the legacy directory. ' +
        'Use the exact legacy path or choose a separate target outside it.'
    )
  }
  if (
    canonicalLegacy !== undefined &&
    canonicalLegacy === prospectiveDirectory &&
    !sameLexicalPath
  ) {
    throw new DataDirectoryError(
      'Selected data directory resolves to the legacy directory. ' +
        'Use the exact legacy path or a separate path for migrated state.'
    )
  }

  const selectedExists = await pathExists(selectedPath)
  if (selectedExists) {
    await ensureDirectory(selectedPath)
  }

  const canonicalDirectory = selectedExists ? await realpath(selectedPath) : prospectiveDirectory

  if (options.explicit && isRootPath(canonicalDirectory)) {
    throw new DataDirectoryError('Data directory resolves to the filesystem root')
  }

  let sameAsLegacy = false
  let migrationToRecord: { sourceDirectory: string; targetDirectory: string } | undefined
  const rejectSymlinkRoot = options.explicit
  const strictRecords = options.explicit
  if (legacyPath !== undefined) {
    sameAsLegacy =
      canonicalLegacy !== undefined && canonicalLegacy === canonicalDirectory && sameLexicalPath

    const targetStore = await inspectPersistentStore(
      selectedPath,
      canonicalDirectory,
      sameAsLegacy ? undefined : canonicalLegacy,
      true,
      rejectSymlinkRoot
    )
    if (canonicalLegacy !== undefined && !sameAsLegacy) {
      const marker = await readMigrationMarker(selectedPath)
      const completed = migrationMatches(marker, canonicalLegacy, canonicalDirectory)
      if (!completed || marker === null) {
        const legacyStore = await inspectPersistentStore(
          legacyPath,
          undefined,
          undefined,
          true,
          true
        )
        await assertMigrationIntegrity(
          selectedPath,
          legacyPath,
          targetStore,
          legacyStore,
          options.membershipVersion,
          options.repairPolicyVersion
        )
        if (isPopulated(legacyStore)) {
          migrationToRecord = {
            sourceDirectory: canonicalLegacy,
            targetDirectory: canonicalDirectory
          }
        }
      } else {
        await assertLegacyStoreRoots(legacyPath)
        await assertIdentityMatch(selectedPath, legacyPath)
        await assertPostMigrationSourceGuard(selectedPath, legacyPath)
      }
    }

    await assertSelectedStoreIntegrity(
      selectedPath,
      options.membershipVersion,
      options.repairPolicyVersion,
      strictRecords
    )
  } else if (options.explicit) {
    await inspectPersistentStore(selectedPath, canonicalDirectory, undefined, true, true)
    await assertSelectedStoreIntegrity(
      selectedPath,
      options.membershipVersion,
      options.repairPolicyVersion
    )
  } else {
    await inspectPersistentStore(selectedPath)
    await assertSelectedStoreIntegrity(
      selectedPath,
      options.membershipVersion,
      options.repairPolicyVersion,
      false
    )
  }

  if (!selectedExists) {
    await ensureDirectory(selectedPath)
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
