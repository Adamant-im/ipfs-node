import type { HealthRepairLastCycle } from './state.js'

export interface CheckpointRepairEvidence {
  required: boolean
  schedule: string
  completedAt: number | null
  healthy: boolean
  backlog: number
  consecutiveUnsuccessfulCycles: number
  lastCycle: HealthRepairLastCycle | null
}

export interface CheckpointStorageEvidence {
  updatedAt: number | null
  availableBytes: number
  reservedBytes: number
}

export interface HealthEvidence {
  now: number
  repair: CheckpointRepairEvidence
  storage: CheckpointStorageEvidence
  attestedPeers: number
}

/**
 * Capture checkpoint evidence on one event-loop turn before peer attestation.
 *
 * Storage and repair refreshes that complete while attestation is awaited belong
 * to the next checkpoint. Reading the timestamps after the await can otherwise
 * make otherwise-valid observations appear to be from the future relative to
 * the attempt's `now`.
 *
 * @param now Timestamp that dates the complete checkpoint attempt
 * @param readRepair Synchronous repair evidence reader
 * @param readStorage Synchronous storage metrics reader
 * @param countAttestations Peer attestation operation bounded by the caller
 */
export async function collectHealthEvidence(
  now: number,
  readRepair: (timestamp: number) => CheckpointRepairEvidence,
  readStorage: () => CheckpointStorageEvidence,
  countAttestations: (timestamp: number) => Promise<number>
): Promise<HealthEvidence> {
  const repairSnapshot = readRepair(now)
  const storageSnapshot = readStorage()
  const repair = {
    ...repairSnapshot,
    lastCycle: repairSnapshot.lastCycle === null ? null : { ...repairSnapshot.lastCycle }
  }
  const storage = {
    updatedAt: storageSnapshot.updatedAt,
    availableBytes: storageSnapshot.availableBytes,
    reservedBytes: storageSnapshot.reservedBytes
  }
  const attestedPeers = await countAttestations(now)

  return { now, repair, storage, attestedPeers }
}
