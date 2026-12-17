'use client';

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  runningTurnSendChoice,
  type RunningTurnSendChoice,
} from '@canopy/app-state';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  resolveSendWhileRunningPreference,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  accountSendWhileRunningForAccountSchema,
  accountSendWhileRunningUpdateSchema,
} from '@canopy/protocol/settings/account-send-while-running';
import {
  loadAccountRow,
  queueAccountRowSave,
  useAccountRowsReload,
} from './account-row-saves';

/** How the newest pick failed, until the next pick. */
export type SendWhileRunningSaveFailure =
  | { readonly kind: 'failed'; readonly caught: unknown }
  | { readonly kind: 'refused' };

/**
 * The account's "When a turn is running" choice as this tab knows it
 * (CAN-7352): one state per settings client, read by Account → Appearance,
 * by a composer's steer tip picker and by its sends (CAN-10289), so a pick in
 * either place is the one the next send follows.
 */
export interface SendWhileRunningAccountState {
  /** The account the last read answered for; `null` before one answers. */
  readonly account: string | null;
  /** Labs "Steer by default" for that account; `null` before a read. */
  readonly steerByDefault: boolean | null;
  /** The choice the account holds, as last read or saved. */
  readonly saved: SendWhileRunning | null;
  /** The newest pick while its save runs. */
  readonly requested: SendWhileRunning | null;
  /** A read answered for the account shown. */
  readonly loaded: boolean;
  /** A read is running, so a change made elsewhere may not be here yet. */
  readonly reading: boolean;
  readonly saveFailure: SendWhileRunningSaveFailure | null;
}

const INITIAL: SendWhileRunningAccountState = {
  account: null,
  steerByDefault: null,
  saved: null,
  requested: null,
  loaded: false,
  reading: false,
  saveFailure: null,
};

interface ChoiceStore {
  state: SendWhileRunningAccountState;
  readonly listeners: Set<() => void>;
  /** Only the newest read may write. */
  readGeneration: number;
  /**
   * Bumped by every pick. A read waits only for saves queued before it
   * started, so one that answers after a later pick may predate its save.
   */
  pickEpoch: number;
}

const stores = new WeakMap<AccountOrganizationSettingsClient, ChoiceStore>();

function storeFor(client: AccountOrganizationSettingsClient): ChoiceStore {
  let store = stores.get(client);
  if (store === undefined) {
    store = {
      state: INITIAL,
      listeners: new Set(),
      readGeneration: 0,
      pickEpoch: 0,
    };
    stores.set(client, store);
  }
  return store;
}

function update(
  store: ChoiceStore,
  patch: Partial<SendWhileRunningAccountState>,
): void {
  store.state = { ...store.state, ...patch };
  for (const listener of store.listeners) listener();
}

/**
 * Reads the account's choice and Labs state again, after the saves already
 * queued for it. A read superseded by a newer one changes nothing; one that
 * a pick overtook reads again behind that pick's save. A read that fails, or
 * that an account reload overtook, leaves the choice unknown until a read
 * answers for the account now signed in, so sends queue meanwhile. Rejects
 * when the read fails.
 */
export async function readSendWhileRunningAccountChoice(
  client: AccountOrganizationSettingsClient,
): Promise<void> {
  const store = storeFor(client);
  const generation = ++store.readGeneration;
  const pickEpoch = store.pickEpoch;
  update(store, { reading: true });
  try {
    const loaded = await loadAccountRow('sendWhileRunning', async () => {
      const parsed = accountSendWhileRunningForAccountSchema.safeParse(
        await client.read('account.appearance.sendWhileRunning.read', {}),
      );
      if (!parsed.success)
        throw new Error('Invalid send-while-running response');
      return parsed.data;
    });
    if (generation !== store.readGeneration) return;
    if (loaded === null) {
      // The tab's account changed; the reload's own read answers for it.
      update(store, { loaded: false });
      return;
    }
    if (pickEpoch !== store.pickEpoch)
      return await readSendWhileRunningAccountChoice(client);
    update(store, {
      account: loaded.account,
      steerByDefault: loaded.steerByDefault,
      saved: loaded.sendWhileRunning,
      loaded: true,
      reading: false,
      // A fresh read shows what the account holds; an older save's failure
      // no longer describes it.
      ...(store.state.requested === null ? { saveFailure: null } : {}),
    });
  } catch (caught: unknown) {
    if (generation === store.readGeneration)
      update(store, { loaded: false, reading: false });
    throw caught;
  }
}

/**
 * Saves a pick for the account the state was read for. The pick shows at
 * once; until its save settles the choice is unknown, so a send meanwhile
 * queues (CAN-7355). Saves keep their order with the Settings row's.
 */
export function pickSendWhileRunningAccountChoice(
  client: AccountOrganizationSettingsClient,
  next: SendWhileRunning,
): void {
  const store = storeFor(client);
  const { account } = store.state;
  if (account === null) return;
  store.pickEpoch += 1;
  update(store, { requested: next, saveFailure: null });
  queueAccountRowSave({
    key: 'sendWhileRunning',
    account,
    write: async () => {
      const parsed = accountSendWhileRunningUpdateSchema.safeParse(
        await client.write('account.appearance.sendWhileRunning.update', {
          sendWhileRunning: next,
          account,
        }),
      );
      if (!parsed.success)
        throw new Error('Invalid send-while-running response');
      return parsed.data.sendWhileRunning;
    },
    // Saves finish in order, so each success is what the account holds.
    onSaved: (choice) => update(store, { saved: choice }),
    onFailed: (caught) =>
      update(store, { saveFailure: { kind: 'failed', caught } }),
    onRefused: () => update(store, { saveFailure: { kind: 'refused' } }),
    onSettled: () => update(store, { requested: null }),
  });
}

/** The choice a send while a turn runs follows now, from the state as it is. */
export function sendWhileRunningAccountSendChoice(
  state: SendWhileRunningAccountState,
): RunningTurnSendChoice {
  return runningTurnSendChoice(
    {
      loaded: state.loaded && !state.reading,
      confirmed: state.saved ?? undefined,
      saving: state.requested !== null,
    },
    state.steerByDefault === true,
  );
}

/** The state now, for a send's press-time decision. */
export function currentSendWhileRunningAccountState(
  client: AccountOrganizationSettingsClient,
): SendWhileRunningAccountState {
  return storeFor(client).state;
}

/**
 * Follows the state and reads it when it mounts and whenever the signed-in
 * account reloads. `refreshOnFocus` also reads it when the window regains
 * focus or becomes visible, where a choice changed in another tab or window
 * shows up; until that read answers, sends queue. Pass `null` for a host
 * without an account (nothing is read, and the choice stays unknown).
 */
export function useSendWhileRunningAccountState(
  client: AccountOrganizationSettingsClient | null,
  options: {
    readonly refreshOnFocus?: boolean;
    readonly onLoadFailure?: (caught: unknown) => void;
  } = {},
): SendWhileRunningAccountState {
  const store = useMemo(
    () => (client === null ? null : storeFor(client)),
    [client],
  );
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (store === null) return (): void => undefined;
      store.listeners.add(listener);
      return (): void => {
        store.listeners.delete(listener);
      };
    },
    [store],
  );
  const snapshot = useCallback(
    (): SendWhileRunningAccountState => store?.state ?? INITIAL,
    [store],
  );
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const reload = useAccountRowsReload();
  const { refreshOnFocus = false, onLoadFailure } = options;
  useEffect(() => {
    if (client === null) return;
    readSendWhileRunningAccountChoice(client).catch((caught: unknown) =>
      onLoadFailure?.(caught),
    );
  }, [client, reload, onLoadFailure]);
  useEffect(() => {
    if (client === null || !refreshOnFocus) return;
    const refresh = (): void => {
      if (document.visibilityState !== 'visible') return;
      readSendWhileRunningAccountChoice(client).catch(() => undefined);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, refreshOnFocus]);
  return state;
}

/** The picker's value and the choice that applies while none is saved. */
export function sendWhileRunningAccountPicker(
  state: SendWhileRunningAccountState,
): {
  readonly value: SendWhileRunning | null;
  readonly fallback: SendWhileRunning;
} {
  return {
    value: state.requested ?? state.saved,
    fallback: resolveSendWhileRunningPreference(
      null,
      state.steerByDefault === true,
    ),
  };
}
