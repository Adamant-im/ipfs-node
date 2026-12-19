export interface HealthEvidence<Repair, Storage> {
  now: number
  repair: Repair
  storage: Storage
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
export async function collectHealthEvidence<Repair, Storage>(
  now: number,
  readRepair: (timestamp: number) => Repair,
  readStorage: () => Storage,
  countAttestations: (timestamp: number) => Promise<number>
): Promise<HealthEvidence<Repair, Storage>> {
  const repair = readRepair(now)
  const storage = readStorage()
  const attestedPeers = await countAttestations(now)

  return { now, repair, storage, attestedPeers }
}
