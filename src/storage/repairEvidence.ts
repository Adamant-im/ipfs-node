/**
 * Validation of the persisted replication-repair cycle evidence.
 *
 * Kept apart from `replication.cron.ts` so the rules can be exercised without
 * importing a module that starts a Helia node and opens the datastore.
 */

import { createHash } from 'node:crypto'
import type { PlacementTier } from './placement.js'

export interface RepairCycleEvidence {
  membershipVersion: string
  policyVersion: string
  cursor?: string
  startedAt: number
  /** The cycle cannot claim to have covered its candidate set. */
  superseded: boolean
  examined: number
  checked: number
  underReplicated: number
  repaired: number
  stillMissing: number
  unrecoverable: number
  lastCompletedAt: number | null
  lastCompletedSuccessfully: boolean
  lastCompletedBacklog: number
  /** Consecutive complete unsuccessful repair cycles. */
  consecutiveUnsuccessfulCycles: number
  lastCompletedExamined: number
  lastCompletedStillMissing: number
  lastCompletedUnrecoverable: number
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/** Stable digest for the placement policy persisted with repair evidence. */
export function repairPolicyVersion(placement: readonly PlacementTier[]): string {
  return createHash('sha256').update(JSON.stringify(placement)).digest('hex')
}

/** Validate repair-evidence shape without applying a host-clock comparison. */
export function parseEvidenceShape(value: unknown): RepairCycleEvidence | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }

  const parsed = value as Partial<RepairCycleEvidence>
  const valid =
    typeof parsed.membershipVersion === 'string' &&
    typeof parsed.policyVersion === 'string' &&
    (parsed.cursor === undefined || typeof parsed.cursor === 'string') &&
    isCount(parsed.startedAt) &&
    (parsed.examined === undefined || isCount(parsed.examined)) &&
    (parsed.superseded === undefined || typeof parsed.superseded === 'boolean') &&
    isCount(parsed.checked) &&
    isCount(parsed.underReplicated) &&
    isCount(parsed.repaired) &&
    isCount(parsed.stillMissing) &&
    isCount(parsed.unrecoverable) &&
    (parsed.lastCompletedAt === null || isCount(parsed.lastCompletedAt)) &&
    typeof parsed.lastCompletedSuccessfully === 'boolean' &&
    isCount(parsed.lastCompletedBacklog) &&
    (parsed.consecutiveUnsuccessfulCycles === undefined ||
      isCount(parsed.consecutiveUnsuccessfulCycles)) &&
    (parsed.lastCompletedExamined === undefined || isCount(parsed.lastCompletedExamined)) &&
    (parsed.lastCompletedStillMissing === undefined || isCount(parsed.lastCompletedStillMissing)) &&
    (parsed.lastCompletedUnrecoverable === undefined ||
      isCount(parsed.lastCompletedUnrecoverable)) &&
    parsed.checked <= (parsed.examined ?? parsed.checked) &&
    (!parsed.lastCompletedSuccessfully || parsed.lastCompletedBacklog === 0)

  if (!valid) {
    return null
  }

  const consecutiveUnsuccessfulCycles =
    parsed.consecutiveUnsuccessfulCycles !== undefined
      ? parsed.consecutiveUnsuccessfulCycles
      : parsed.lastCompletedSuccessfully
        ? 0
        : (parsed.lastCompletedBacklog ?? 0) > 0
          ? 1
          : 0

  return {
    ...parsed,
    consecutiveUnsuccessfulCycles,
    lastCompletedExamined: parsed.lastCompletedExamined ?? 0,
    lastCompletedStillMissing: parsed.lastCompletedStillMissing ?? parsed.lastCompletedBacklog ?? 0,
    lastCompletedUnrecoverable: parsed.lastCompletedUnrecoverable ?? 0,
    examined: parsed.examined ?? parsed.checked,
    superseded: parsed.superseded ?? false
  } as RepairCycleEvidence
}

/**
 * Accept only repair evidence this node could have written.
 *
 * A negative counter or a completion stamped ahead of the clock is not merely
 * malformed: `evaluateHealth` measures repair freshness from `lastCompletedAt`,
 * so a future timestamp would read as permanently fresh and let a node with an
 * unverified registry advertise itself as ready.
 *
 * @param value raw value decoded from the datastore, of any shape
 * @param now current time, used to reject state from ahead of the clock
 * @returns the evidence, or `null` when it cannot be trusted
 */
export function parseEvidence(value: unknown, now: number): RepairCycleEvidence | null {
  const evidence = parseEvidenceShape(value)
  if (
    evidence === null ||
    evidence.startedAt > now ||
    (evidence.lastCompletedAt !== null && evidence.lastCompletedAt > now)
  ) {
    return null
  }
  return evidence
}
