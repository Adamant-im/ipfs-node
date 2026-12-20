import type { HealthConfig } from '../config.js'
import { collectHealthEvidence } from './evidence.js'
import type {
  CheckpointRepairEvidence,
  CheckpointStorageEvidence,
  HealthEvidence
} from './evidence.js'
import { evaluateHealth, type HealthInputs } from './state.js'

export interface HealthCheckpointAttemptOptions {
  policy: HealthConfig
  now: number
  runtime: Pick<
    HealthInputs,
    'heliaReady' | 'startupComplete' | 'startupHealthy' | 'membershipVersion' | 'previous'
  >
  readRepair: (timestamp: number) => CheckpointRepairEvidence
  readStorage: () => CheckpointStorageEvidence
  countAttestations: (timestamp: number) => Promise<number>
}

export interface HealthCheckpointAttemptResult extends HealthEvidence {
  evaluated: ReturnType<typeof evaluateHealth>
}

/**
 * Run the pure portion of one health checkpoint after collecting immutable evidence.
 *
 * The readers run synchronously before peer attestation. Copying the storage
 * and repair fields inside {@link collectHealthEvidence} prevents later cache
 * updates from moving evidence ahead of the attempt's timestamp.
 *
 * @param options Policy, runtime state, and bounded evidence readers
 */
export async function runHealthCheckpointAttempt(
  options: HealthCheckpointAttemptOptions
): Promise<HealthCheckpointAttemptResult> {
  const evidence = await collectHealthEvidence(
    options.now,
    options.readRepair,
    options.readStorage,
    options.countAttestations
  )
  const evaluated = evaluateHealth(options.policy, {
    now: evidence.now,
    ...options.runtime,
    storageUpdatedAt: evidence.storage.updatedAt,
    storageAvailableBytes: evidence.storage.availableBytes,
    storageReservedBytes: evidence.storage.reservedBytes,
    repairRequired: evidence.repair.required,
    repairSchedule: evidence.repair.schedule,
    repairCompletedAt: evidence.repair.completedAt,
    repairHealthy: evidence.repair.healthy,
    repairBacklog: evidence.repair.backlog,
    repairConsecutiveUnsuccessfulCycles: evidence.repair.consecutiveUnsuccessfulCycles,
    repairLastCycle: evidence.repair.lastCycle,
    attestedPeers: evidence.attestedPeers
  })

  return { ...evidence, evaluated }
}
