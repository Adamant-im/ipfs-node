import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HealthConfig } from '../src/config.js'
import { collectHealthEvidence } from '../src/health/evidence.js'
import { isCompatibleRound } from '../src/health/protocol.js'
import { checkpointRound, evaluateHealth, refreshHealthSnapshot } from '../src/health/state.js'

const policy: HealthConfig = {
  checkpointIntervalMs: 1_000,
  maxCheckpointAgeMs: 3_000,
  storageMaxAgeMs: 2_000,
  repairMaxAgeMs: 5_000,
  repairBacklogGraceCycles: 0,
  clockSkewToleranceMs: 100,
  peerAttestationTimeoutMs: 100,
  requiredPeerCount: 1
}

const healthy = (now: number) => ({
  now,
  heliaReady: true,
  startupComplete: true,
  startupHealthy: true,
  storageUpdatedAt: now,
  storageAvailableBytes: 2_000,
  storageReservedBytes: 1_000,
  repairRequired: true,
  repairSchedule: '0 */30 * * * *',
  repairCompletedAt: now,
  repairHealthy: true,
  repairBacklog: 0,
  repairConsecutiveUnsuccessfulCycles: 0,
  repairLastCycle: null,
  attestedPeers: 1,
  membershipVersion: 'a'.repeat(64),
  previous: null
})

describe('health checkpoint state', () => {
  it('accepts adjacent fixed rounds during tolerated boundary skew', () => {
    assert.equal(isCompatibleRound(12_000, 13_000, 1_000), true)
    assert.equal(isCompatibleRound(12_000, 14_000, 1_000), false)
  })

  it('uses a fixed Unix-millisecond round rather than the request timestamp', () => {
    assert.equal(checkpointRound(12_345, 1_000), 12_000)
    const result = evaluateHealth(policy, healthy(12_345))

    assert.equal(result.snapshot.state, 'ready')
    assert.equal(result.snapshot.height, 12_000)
    assert.equal(result.snapshot.timestamp, 12_345)
    assert.equal(result.snapshot.checkpoint.observedAt, 12_345)
    assert.equal(result.snapshot.storage.measurementAgeMs, 0)
    assert.equal(result.snapshot.storage.reserveHealthy, true)
    assert.equal(result.snapshot.replication.backlog, 0)
  })

  it('freezes height when peer coverage is lost', () => {
    const prior = evaluateHealth(policy, healthy(12_345)).completed!
    const result = evaluateHealth(policy, {
      ...healthy(13_456),
      attestedPeers: 0,
      previous: prior
    })

    assert.equal(result.snapshot.state, 'degraded')
    assert.equal(result.snapshot.height, 12_000)
    assert.equal(result.completed, undefined)
  })

  it('reports stale after the last valid checkpoint exceeds its age bound', () => {
    const prior = evaluateHealth(policy, healthy(12_345)).completed!
    const result = evaluateHealth(policy, {
      ...healthy(16_000),
      storageUpdatedAt: 12_345,
      previous: prior
    })

    assert.equal(result.snapshot.state, 'stale')
    assert.equal(result.snapshot.height, prior.height)
  })

  it('distinguishes incomplete startup from a failed reconciliation', () => {
    const starting = evaluateHealth(policy, {
      ...healthy(12_345),
      startupComplete: false,
      startupHealthy: false
    })
    const failed = evaluateHealth(policy, {
      ...healthy(12_345),
      startupHealthy: false
    })

    assert.equal(starting.snapshot.state, 'starting')
    assert.equal(failed.snapshot.state, 'degraded')
  })

  it('does not advance while a known repair backlog remains', () => {
    const result = evaluateHealth(policy, {
      ...healthy(12_345),
      repairBacklog: 1
    })

    assert.equal(result.snapshot.state, 'degraded')
    assert.equal(result.snapshot.checks.repairFresh, false)
    assert.equal(result.completed, undefined)
  })

  it('tolerates repair backlog within repairBacklogGraceCycles', () => {
    const gracePolicy: HealthConfig = {
      ...policy,
      repairBacklogGraceCycles: 2
    }
    const result = evaluateHealth(gracePolicy, {
      ...healthy(12_345),
      repairHealthy: false,
      repairBacklog: 3,
      repairConsecutiveUnsuccessfulCycles: 2
    })

    assert.equal(result.snapshot.state, 'ready')
    assert.equal(result.snapshot.checks.repairFresh, true)
    assert.equal(result.snapshot.replication.consecutiveUnsuccessfulCycles, 2)
    assert.equal(result.snapshot.replication.backlog, 3)
    assert.notEqual(result.completed, undefined)
  })

  it('marks state degraded when consecutive unsuccessful cycles exceed repairBacklogGraceCycles', () => {
    const gracePolicy: HealthConfig = {
      ...policy,
      repairBacklogGraceCycles: 2
    }
    const result = evaluateHealth(gracePolicy, {
      ...healthy(12_345),
      repairHealthy: false,
      repairBacklog: 3,
      repairConsecutiveUnsuccessfulCycles: 3
    })

    assert.equal(result.snapshot.state, 'degraded')
    assert.equal(result.snapshot.checks.repairFresh, false)
    assert.equal(result.snapshot.replication.consecutiveUnsuccessfulCycles, 3)
    assert.equal(result.completed, undefined)
  })

  it('immediately fails state when non-repair checks fail regardless of repair grace', () => {
    const gracePolicy: HealthConfig = {
      ...policy,
      repairBacklogGraceCycles: 5
    }
    const result = evaluateHealth(gracePolicy, {
      ...healthy(12_345),
      repairHealthy: false,
      repairBacklog: 3,
      repairConsecutiveUnsuccessfulCycles: 1,
      storageAvailableBytes: 500
    })

    assert.equal(result.snapshot.state, 'degraded')
    assert.equal(result.snapshot.checks.storageReserve, false)
    assert.equal(result.snapshot.checks.repairFresh, true)
    assert.equal(result.completed, undefined)
  })

  it('marks repairFresh false and state degraded when repair cycle is overdue even within grace', () => {
    const gracePolicy: HealthConfig = {
      ...policy,
      repairBacklogGraceCycles: 5
    }
    const result = evaluateHealth(gracePolicy, {
      ...healthy(12_345),
      repairHealthy: false,
      repairCompletedAt: 12_345 - (policy.repairMaxAgeMs + 100),
      repairBacklog: 1,
      repairConsecutiveUnsuccessfulCycles: 1
    })

    assert.equal(result.snapshot.state, 'degraded')
    assert.equal(result.snapshot.checks.repairFresh, false)
    assert.equal(result.completed, undefined)
  })

  it('marks cached snapshot stale when repair cycle expires even within grace', () => {
    const gracePolicy: HealthConfig = {
      ...policy,
      repairBacklogGraceCycles: 5
    }
    const ready = evaluateHealth(gracePolicy, {
      ...healthy(12_345),
      repairHealthy: false,
      repairBacklog: 1,
      repairConsecutiveUnsuccessfulCycles: 1
    }).snapshot
    assert.equal(ready.state, 'ready')

    const expired = refreshHealthSnapshot(ready, 12_345 + policy.repairMaxAgeMs + 100, gracePolicy)
    assert.equal(expired.state, 'stale')
    assert.equal(expired.checks.repairFresh, false)
  })

  it('reports a cached ready checkpoint as stale when its age expires', () => {
    const ready = evaluateHealth(policy, healthy(12_345)).snapshot
    const refreshed = refreshHealthSnapshot(ready, 16_000, policy)

    assert.equal(refreshed.state, 'stale')
    assert.equal(refreshed.checks.checkpointFresh, false)
    assert.equal(refreshed.checkpoint.ageMs, 3_655)
    assert.equal(refreshed.height, ready.height)
  })

  it('expires cached storage and repair checks before the next checkpoint tick', () => {
    const ready = evaluateHealth(policy, healthy(12_345)).snapshot
    const storageExpired = refreshHealthSnapshot(ready, 14_500, policy)
    const repairExpired = refreshHealthSnapshot(ready, 17_500, policy)

    assert.equal(storageExpired.state, 'degraded')
    assert.equal(storageExpired.checks.storageFresh, false)
    assert.equal(storageExpired.checks.repairFresh, true)
    assert.equal(repairExpired.state, 'stale')
    assert.equal(repairExpired.checks.repairFresh, false)
  })

  it('dates non-checkpoint evidence by the attempt, not by the last success', () => {
    const prior = evaluateHealth(policy, healthy(12_345)).completed!
    const failed = evaluateHealth(policy, {
      ...healthy(13_000),
      attestedPeers: 0,
      previous: prior
    }).snapshot

    // The attempt at 13_000 produced membership and checks; observedAt still
    // points at the successful round, so the two must not share a timestamp.
    assert.equal(failed.evaluatedAt, 13_000)
    assert.equal(failed.checkpoint.observedAt, 12_345)
    assert.equal(failed.membership.attestedPeers, 0)

    // A read moves `timestamp` but must not move the evaluation time with it.
    const read = refreshHealthSnapshot(failed, 13_500, policy)
    assert.equal(read.timestamp, 13_500)
    assert.equal(read.evaluatedAt, 13_000)
  })

  it('refuses to advance while the clock is behind the last checkpoint', () => {
    const prior = evaluateHealth(policy, healthy(12_345)).completed!
    // The clock moved back past the checkpoint this node already recorded.
    const rolledBack = evaluateHealth(policy, { ...healthy(9_000), previous: prior })

    assert.equal(rolledBack.snapshot.checks.clockConsistent, false)
    assert.notEqual(rolledBack.snapshot.state, 'ready')
    // Nothing is persisted, so no round can claim to have started after it ended.
    assert.equal(rolledBack.completed, undefined)
    assert.equal(rolledBack.snapshot.height, prior.height)
  })

  it('does not treat a repair completion from the future as fresh', () => {
    const result = evaluateHealth(policy, {
      ...healthy(12_345),
      repairCompletedAt: 20_000
    })

    assert.equal(result.snapshot.checks.repairFresh, false)
    assert.notEqual(result.snapshot.state, 'ready')
  })

  it('refuses a storage measurement from ahead of the attempt', () => {
    // No previous checkpoint to notice the rollback — the state after one that
    // was discarded, or after a membership change reset it.
    const result = evaluateHealth(policy, {
      ...healthy(5_000),
      storageUpdatedAt: 10_000,
      previous: null
    })

    assert.equal(result.snapshot.checks.clockConsistent, false)
    assert.equal(result.snapshot.checks.storageFresh, false)
    assert.notEqual(result.snapshot.state, 'ready')
    assert.equal(result.completed, undefined)
  })

  it('captures storage before an attestation that overlaps a refresh', async () => {
    const now = 12_345
    let releaseAttestation: () => void = () => undefined
    let markAttestationStarted: () => void = () => undefined
    const attestationStarted = new Promise<void>((resolve) => {
      markAttestationStarted = resolve
    })
    const attestationReleased = new Promise<void>((resolve) => {
      releaseAttestation = resolve
    })
    let storage = {
      updatedAt: now,
      availableBytes: 2_000,
      reservedBytes: 1_000
    }

    const evidencePromise = collectHealthEvidence(
      now,
      (timestamp) => ({ completedAt: timestamp, healthy: true }),
      () => storage,
      async () => {
        markAttestationStarted()
        await attestationReleased
        return 1
      }
    )

    await attestationStarted
    storage = { ...storage, updatedAt: now + 1 }
    releaseAttestation()
    const evidence = await evidencePromise
    const result = evaluateHealth(policy, {
      ...healthy(now),
      storageUpdatedAt: evidence.storage.updatedAt,
      storageAvailableBytes: evidence.storage.availableBytes,
      storageReservedBytes: evidence.storage.reservedBytes,
      attestedPeers: evidence.attestedPeers
    })

    assert.equal(evidence.storage.updatedAt, now)
    assert.equal(evidence.repair.completedAt, now)
    assert.equal(result.snapshot.checks.clockConsistent, true)
    assert.equal(result.snapshot.state, 'ready')
  })

  it('fails safe on the first read after the clock moves back', () => {
    const ready = evaluateHealth(policy, healthy(10_000)).snapshot
    assert.equal(ready.state, 'ready')

    // `age` clamps a negative duration to zero, so without an explicit lower
    // bound this would read as a brand new observation instead of an impossible
    // one, and stay `ready` until the next scheduled evaluation.
    const rolledBack = refreshHealthSnapshot(ready, 5_000, policy)

    assert.equal(rolledBack.checks.clockConsistent, false)
    assert.equal(rolledBack.checks.checkpointFresh, false)
    assert.equal(rolledBack.checks.storageFresh, false)
    assert.equal(rolledBack.state, 'degraded')
  })

  it('keeps the maximum checkpoint age inclusive', () => {
    const ready = evaluateHealth(policy, healthy(12_345)).snapshot
    const boundary = refreshHealthSnapshot(ready, 15_345, policy)

    assert.notEqual(boundary.state, 'stale')
    assert.equal(boundary.checkpoint.ageMs, boundary.checkpoint.maxAgeMs)
  })
})
