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
