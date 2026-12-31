'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type {
  ReadAloudTurnState,
  VoiceFeaturesClient,
} from '@canopy/app-core/client';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';

const IDLE: ReadAloudTurnState = { phase: 'idle' };
const noSubscription = (): (() => void) => () => undefined;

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
