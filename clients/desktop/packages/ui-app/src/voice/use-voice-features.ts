'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type {
  ReadAloudTurnState,
  VoiceFeaturesClient,
} from '@canopy/app-core/client';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';

const IDLE: ReadAloudTurnState = { phase: 'idle' };
const noSubscription = (): (() => void) => () => undefined;

/**
 * The host's voice features while they are on, or null: a host without the
 * `voiceFeatures` capability (web in v1), or with its voice flag off now.
 * Follows the flag as it changes.
 */
export function useVoiceFeatures(): VoiceFeaturesClient | null {
  const client = useOptionalCanopyClient();
  const voice =
    client?.capabilities.voiceFeatures === true
      ? (client.voiceFeatures ?? null)
      : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      voice ? voice.subscribeEnabled(listener) : noSubscription(),
    [voice],
  );
  const enabled = useSyncExternalStore(
    subscribe,
    () => voice?.enabled() ?? false,
    () => false,
  );
  return enabled ? voice : null;
}

/** The read aloud state of the reply `key`: idle unless it is the active one. */
export function useReadAloudTurnState(
  voice: VoiceFeaturesClient | null,
  key: string,
): ReadAloudTurnState {
  const subscribe = useCallback(
    (listener: () => void) =>
      voice ? voice.readAloud.subscribe(listener) : noSubscription(),
    [voice],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      const snapshot = voice?.readAloud.snapshot();
      return snapshot && snapshot.key === key ? snapshot.state : IDLE;
    },
    () => IDLE,
  );
}

/**
 * The key among `keys` that read aloud is on now, or `fallback` when none
 * is: one reading several messages answers to any of their keys.
 */
export function useReadAloudMemberKey(
  voice: VoiceFeaturesClient | null,
  keys: readonly string[],
  fallback: string,
): string {
  const subscribe = useCallback(
    (listener: () => void) =>
      voice ? voice.readAloud.subscribe(listener) : noSubscription(),
    [voice],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      const active = voice?.readAloud.snapshot().key;
      return active != null && keys.includes(active) ? active : fallback;
    },
    () => fallback,
  );
}

/**
 * The key read aloud is getting ready or playing now when `accepts` takes
 * it, or null: idle, the last reading failed, or another key. A component
 * that only cares about its own keys re-renders only for them.
 */
export function useReadAloudActiveKey(
  voice: VoiceFeaturesClient | null,
  accepts: (key: string) => boolean,
): string | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      voice ? voice.readAloud.subscribe(listener) : noSubscription(),
    [voice],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      const snapshot = voice?.readAloud.snapshot();
      return snapshot &&
        snapshot.key !== null &&
        snapshot.state.phase !== 'idle' &&
        snapshot.state.phase !== 'failed' &&
        accepts(snapshot.key)
        ? snapshot.key
        : null;
    },
    () => null,
  );
}
