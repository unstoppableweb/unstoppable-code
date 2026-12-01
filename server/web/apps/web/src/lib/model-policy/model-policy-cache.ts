import type { CanopyOrgEnforcedSettings } from '@canopy/protocol';

// Accept up to 10 s of cross-replica policy staleness; the LLM proxy still enforces spend per call.
const TTL_MS = 10_000;
const snapshots = new Map<
  number,
  { settings: CanopyOrgEnforcedSettings[]; expiresAtMs: number }
>();
const inFlight = new Map<number, Promise<CanopyOrgEnforcedSettings[]>>();

export function invalidateModelPolicyForUser(userId?: number): void {
  if (userId === undefined) {
    snapshots.clear();
    inFlight.clear();
  } else {
    snapshots.delete(userId);
    inFlight.delete(userId);
  }
}

export function loadModelPolicyForUser(
  userId: number,
  load: () => Promise<CanopyOrgEnforcedSettings[]>,
): Promise<CanopyOrgEnforcedSettings[]> {
  const now = Date.now();
  const snapshot = snapshots.get(userId);
  if (snapshot !== undefined && snapshot.expiresAtMs > now)
    return Promise.resolve(snapshot.settings);
  const existing = inFlight.get(userId);
  if (existing !== undefined) return existing;
  for (const [key, value] of snapshots) {
    if (value.expiresAtMs <= now) snapshots.delete(key);
  }
  const pending = load().then((settings) => {
    // An invalidation also detaches old reads so they cannot refill the cache.
    if (inFlight.get(userId) === pending) {
      snapshots.set(userId, { settings, expiresAtMs: Date.now() + TTL_MS });
    }
    return settings;
  });
  inFlight.set(userId, pending);
  const clear = (): void => {
    if (inFlight.get(userId) === pending) inFlight.delete(userId);
  };
  void pending.then(clear, clear);
  return pending;
}
