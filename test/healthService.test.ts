import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HealthConfig } from '../src/config.js'
import { runHealthCheckpointAttempt } from '../src/health/checkpoint.js'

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

describe('health checkpoint service attempt', () => {
  it('keeps pre-attestation storage fields after an in-place cache refresh', async () => {
    const now = 12_345
    let releaseAttestation: () => void = () => undefined
    let markAttestationStarted: () => void = () => undefined
    const attestationStarted = new Promise<void>((resolve) => {
      markAttestationStarted = resolve
    })
    const attestationReleased = new Promise<void>((resolve) => {
      releaseAttestation = resolve
    })
    const storage = {
      updatedAt: now,
      availableBytes: 2_000,
      reservedBytes: 1_000
    }

    const attemptPromise = runHealthCheckpointAttempt({
      policy,
      now,
      runtime: {
        heliaReady: true,
        startupComplete: true,
        startupHealthy: true,
        membershipVersion: 'a'.repeat(64),
        previous: null
      },
      readRepair: (timestamp) => ({
        required: true,
        schedule: '0 */30 * * * *',
        completedAt: timestamp,
        healthy: true,
        backlog: 0,
        consecutiveUnsuccessfulCycles: 0,
        lastCycle: null
      }),
      readStorage: () => storage,
      countAttestations: async () => {
        markAttestationStarted()
        await attestationReleased
        return 1
      }
    })

    await attestationStarted
    storage.updatedAt = now + 1
    releaseAttestation()

    const attempt = await attemptPromise
    assert.equal(attempt.storage.updatedAt, now)
    assert.equal(attempt.repair.completedAt, now)
    assert.equal(attempt.evaluated.snapshot.checks.clockConsistent, true)
    assert.equal(attempt.evaluated.snapshot.checks.storageFresh, true)
    assert.equal(attempt.evaluated.snapshot.state, 'ready')
  })
})
