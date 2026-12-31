import {
  FeatureFlagEventSchema,
  FeatureFlagSnapshotGetResultSchema,
  type FeatureFlagSnapshotGetResult,
} from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CanopyCoreRelayApi } from '../../../shared/canopy-core-relay';

export type CoreFeatureFlags = Pick<
  FeatureFlagSnapshotGetResult,
  'flags' | 'provenance'
>;

const RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function followCoreFeatureFlags(
  relay: CanopyCoreRelayApi,
  apply: (flags: CoreFeatureFlags | null) => void,
  ipcSnapshots: () => number,
): () => void {
  let stopped = false;
  let subscriptionId: string | null = null;
  let delay = RETRY_MS;
  const close = (): void => {
    if (subscriptionId !== null)
      void relay.invoke({ kind: 'closeStream', subscriptionId });
    subscriptionId = null;
  };

  const readSnapshot = (): ReturnType<CanopyCoreRelayApi['invoke']> =>
    relay.invoke({
      kind: 'request',
      method: 'core.featureFlag.snapshot.get',
      params: {},
    });

  async function followOnce(): Promise<boolean> {
    let seen = ipcSnapshots();
    let read = await readSnapshot();
    while (read.ok && !stopped && ipcSnapshots() !== seen) {
      seen = ipcSnapshots();
      read = await readSnapshot();
    }
    if (!read.ok || stopped) return false;
    let current: CoreFeatureFlags = FeatureFlagSnapshotGetResultSchema.parse(
      read.value,
    );
    apply(current);
    const opened = await relay.invoke({
      kind: 'openStream',
      method: 'core.featureFlag.events',
      params: {},
    });
    if (!opened.ok || !isRecord(opened.value)) return false;
    const id = opened.value.subscriptionId;
    if (typeof id !== 'string') return false;
    subscriptionId = id;
    while (!stopped) {
      const next = await relay.invoke({
        kind: 'readStream',
        subscriptionId: id,
      });
      if (stopped) break;
      if (!next.ok && next.error.kind === 'deadline_exceeded') {
        if (ipcSnapshots() !== seen) return true;
        continue;
      }
      const frame = next.ok ? next.value : null;
      if (!isRecord(frame) || frame.kind !== 'item')
        return (
          isRecord(frame) &&
          isRecord(frame.error) &&
          frame.error.code === 'core.featureFlag.snapshotRequired'
        );
      if (ipcSnapshots() !== seen) return true;
      const event = FeatureFlagEventSchema.parse(frame.item);
      current = {
        flags: { ...current.flags, ...event.changed },
        provenance: event.provenance,
      };
      apply(current);
      delay = RETRY_MS;
    }
    return false;
  }

  void (async (): Promise<void> => {
    while (!stopped) {
      const snapshotRequired = await followOnce().catch((error: unknown) => {
        reportClientAppError(error);
        return false;
      });
      close();
      if (stopped) return;
      apply(null);
      if (snapshotRequired) continue;
      await new Promise((done) => setTimeout(done, delay));
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  })();
  return (): void => {
    stopped = true;
    close();
  };
}
