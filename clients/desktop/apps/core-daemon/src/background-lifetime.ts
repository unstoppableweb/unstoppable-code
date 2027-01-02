import type { CanopyObligationRegistry } from '@canopy/core-runtime/node';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonPreferenceDocument,
  DaemonPreferenceLog,
} from './preferences';

const PREFERENCE = 'runInBackground';

export interface DaemonBackgroundLifetime {
  held(this: void): boolean;
  close(this: void): void;
}

export function startDaemonBackgroundLifetime(options: {
  readonly preferences: Pick<
    DaemonPreferenceDocument,
    'readTyped' | 'commitEvents'
  >;
  readonly obligations: Pick<CanopyObligationRegistry, 'hold'>;
  readonly log: Pick<DaemonPreferenceLog, 'warn'>;
}): DaemonBackgroundLifetime {
  const { preferences, obligations, log } = options;
  const { journal } = preferences.commitEvents;
  let release: (() => void) | undefined;
  let latest = 0;

  const settle = (on: boolean): void => {
    if (on) {
      release ??= obligations.hold('background');
      return;
    }
    const held = release;
    release = undefined;
    held?.();
  };
  const read = async (): Promise<boolean> => {
    try {
      const { preferences: saved } = await preferences.readTyped();
      return saved.runInBackground === true;
    } catch (error) {
      log.warn(
        'The background setting could not be read; the daemon exits when idle.',
        { error: String(error) },
      );
      return false;
    }
  };
  const refresh = async (): Promise<void> => {
    latest += 1;
    const current = latest;
    const on = await read();
    if (current === latest) settle(on);
  };

  const subscribed = journal.subscribe(journal.head(), ({ event }) => {
    const { keys } = event.payload;
    if (
      event.name === CORE_CONFIG_INVALIDATED_EVENT ||
      (event.name === CORE_CONFIG_COMMITTED_EVENT &&
        Array.isArray(keys) &&
        keys.includes(PREFERENCE))
    )
      void refresh();
  });
  void refresh();

  return {
    held: () => release !== undefined,
    close: () => {
      latest += 1;
      if (subscribed.kind === 'subscribed') subscribed.unsubscribe();
      settle(false);
    },
  };
}
