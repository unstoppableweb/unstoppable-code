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

export type SendWhileRunningSaveFailure =
  | { readonly kind: 'failed'; readonly caught: unknown }
  | { readonly kind: 'refused' };

export interface SendWhileRunningAccountState {
  readonly account: string | null;
  readonly saved: SendWhileRunning | null;
  readonly requested: SendWhileRunning | null;
  readonly loaded: boolean;
  readonly reading: boolean;
  readonly saveFailure: SendWhileRunningSaveFailure | null;
}

const INITIAL: SendWhileRunningAccountState = {
  account: null,
  saved: null,
  requested: null,
  loaded: false,
  reading: false,
  saveFailure: null,
};

interface ChoiceStore {
  state: SendWhileRunningAccountState;
  readonly listeners: Set<() => void>;
  readGeneration: number;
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
      update(store, { loaded: false });
      return;
    }
    if (pickEpoch !== store.pickEpoch)
      return await readSendWhileRunningAccountChoice(client);
    update(store, {
      account: loaded.account,
      saved: loaded.sendWhileRunning,
      loaded: true,
      reading: false,
      ...(store.state.requested === null ? { saveFailure: null } : {}),
    });
  } catch (caught: unknown) {
    if (generation === store.readGeneration)
      update(store, { loaded: false, reading: false });
    throw caught;
  }
}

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
    onSaved: (choice) => update(store, { saved: choice }),
    onFailed: (caught) =>
      update(store, { saveFailure: { kind: 'failed', caught } }),
    onRefused: () => update(store, { saveFailure: { kind: 'refused' } }),
    onSettled: () => update(store, { requested: null }),
  });
}

export function sendWhileRunningAccountSendChoice(
  state: SendWhileRunningAccountState,
): RunningTurnSendChoice {
  return runningTurnSendChoice({
    loaded: state.loaded && !state.reading,
    confirmed: state.saved ?? undefined,
    saving: state.requested !== null,
  });
}

export function currentSendWhileRunningAccountState(
  client: AccountOrganizationSettingsClient,
): SendWhileRunningAccountState {
  return storeFor(client).state;
}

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

export function sendWhileRunningAccountPicker(
  state: SendWhileRunningAccountState,
): {
  readonly value: SendWhileRunning | null;
  readonly fallback: SendWhileRunning;
} {
  return {
    value: state.requested ?? state.saved,
    fallback: resolveSendWhileRunningPreference(null),
  };
}
