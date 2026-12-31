import { useEffect } from 'react';
import { create } from 'zustand';
import type {
  PreferencesLoadResult,
  PreferencesSaveResult,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isSendWhileRunning,
  resolveSendWhileRunningPreference,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  holdsStoredPreferences,
  standInRowLoad,
  unconfirmedRowLoad,
  type UnconfirmedRowLoad,
} from '@/components/settings/stored-preference-reads';

export interface SendWhileRunningState {
  saved: SendWhileRunning | undefined;
  hydrated: boolean;
  loaded: boolean;
  confirmed: SendWhileRunning | undefined;
  saving: boolean;
  saveFailed: boolean;
  loadFailure: UnconfirmedRowLoad | null;
  retrying: boolean;
  setChoice: (choice: SendWhileRunning) => Promise<void>;
  retryLoad: () => void;
}

function savedChoice(value: unknown): SendWhileRunning | undefined {
  return isSendWhileRunning(value) ? value : undefined;
}

type SaveVerdict =
  | { readonly kind: 'kept' | 'dropped' }
  | { readonly kind: 'unknown'; readonly requested: SendWhileRunning };

let subscribed = false;
let canonicalReadVersion = 0;
let mutationGeneration = 0;
let pendingSaves = 0;
let lastConfirmed: SendWhileRunning | undefined;
let heldVerdict: SaveVerdict | null = null;

function replyVerdict(
  reply: PreferencesSaveResult,
  requested: SendWhileRunning,
): SaveVerdict {
  if (!holdsStoredPreferences(reply)) return { kind: 'unknown', requested };
  return savedChoice(reply.sendWhileRunning) === undefined
    ? { kind: 'dropped' }
    : { kind: 'kept' };
}

function failedOnReadBack(
  verdict: SaveVerdict,
  stored: SendWhileRunning | undefined,
): boolean {
  switch (verdict.kind) {
    case 'kept':
      return stored === undefined;
    case 'dropped':
      return true;
    case 'unknown':
      return stored !== verdict.requested;
  }
}

function applyCanonicalRead(): Promise<void> {
  if (typeof window.api?.loadPreferences !== 'function') {
    heldVerdict = null;
    useSendWhileRunningStore.setState({ hydrated: true, saving: false });
    return Promise.resolve();
  }
  const version = ++canonicalReadVersion;
  const isCurrent = (): boolean =>
    version === canonicalReadVersion && pendingSaves === 0;
  const settle = (
    stored: PreferencesLoadResult | null,
    load?: UnconfirmedRowLoad,
  ): void => {
    const verdict = heldVerdict;
    heldVerdict = null;
    if (stored === null) {
      const { hydrated } = useSendWhileRunningStore.getState();
      useSendWhileRunningStore.setState({
        saving: false,
        ...(verdict === null
          ? {}
          : { saved: lastConfirmed, saveFailed: true, loaded: false }),
        ...(hydrated || load === undefined ? {} : { loadFailure: load }),
      });
      return;
    }
    lastConfirmed = savedChoice(stored.sendWhileRunning);
    useSendWhileRunningStore.setState({
      saved: lastConfirmed,
      hydrated: true,
      loaded: true,
      confirmed: lastConfirmed,
      saving: false,
      loadFailure: null,
      ...(verdict === null
        ? {}
        : { saveFailed: failedOnReadBack(verdict, lastConfirmed) }),
    });
  };
  return Promise.resolve()
    .then(() => window.api.loadPreferences())
    .then((preferences) => {
      if (!isCurrent()) return;
      if (holdsStoredPreferences(preferences)) settle(preferences);
      else settle(null, standInRowLoad(preferences));
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      if (isCurrent()) settle(null, unconfirmedRowLoad(error));
    });
}

export function ensureSendWhileRunningSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  if (typeof window.api?.onPreferencesSynced === 'function') {
    window.api.onPreferencesSynced(() => {
      void applyCanonicalRead();
    });
  }
  void applyCanonicalRead();
}

export const useSendWhileRunningStore = create<SendWhileRunningState>(
  (set, get) => ({
    saved: undefined,
    hydrated: false,
    loaded: false,
    confirmed: undefined,
    saving: false,
    saveFailed: false,
    loadFailure: null,
    retrying: false,
    setChoice: async (choice: SendWhileRunning): Promise<void> => {
      ensureSendWhileRunningSubscription();
      canonicalReadVersion += 1;
      const generation = ++mutationGeneration;
      heldVerdict = null;
      pendingSaves += 1;
      set({ saved: choice, saving: true, saveFailed: false });
      let verdict: SaveVerdict;
      try {
        verdict = replyVerdict(
          await window.api.savePreferences({ sendWhileRunning: choice }),
          choice,
        );
      } catch (error) {
        reportClientAppError(error);
        verdict = { kind: 'unknown', requested: choice };
      }
      pendingSaves -= 1;
      if (generation === mutationGeneration) heldVerdict = verdict;
      if (pendingSaves === 0) await applyCanonicalRead();
    },
    retryLoad: (): void => {
      if (get().retrying) return;
      set({ retrying: true });
      void applyCanonicalRead().finally(() => set({ retrying: false }));
    },
  }),
);

export function useSendWhileRunningPreference(): SendWhileRunning {
  const saved = useSendWhileRunningStore((state) => state.saved);
  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);
  return resolveSendWhileRunningPreference(saved);
}
