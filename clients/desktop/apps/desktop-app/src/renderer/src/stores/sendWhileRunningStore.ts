import { useEffect } from 'react';
import { create } from 'zustand';
import type { PreferencesSaveResult } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  isSendWhileRunning,
  resolveSendWhileRunningPreference,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

export interface SendWhileRunningState {
  /** The saved choice, or `undefined` while none is saved (or loaded). */
  saved: SendWhileRunning | undefined;
  /** True once the saved preference loaded (or could not load). */
  hydrated: boolean;
  /**
   * True once main confirmed a value (a read or save succeeded), including
   * that nothing is saved. A failed read or save leaves it as it was.
   */
  loaded: boolean;
  /**
   * The last value main confirmed. Unlike `saved`, an optimistic choice still
   * being saved never shows here; sends while a turn runs follow this one.
   */
  confirmed: SendWhileRunning | undefined;
  /**
   * Applies the choice at once and persists it. Rejects (after restoring the
   * last saved value) when the save fails so callers can explain.
   */
  setChoice: (choice: SendWhileRunning) => Promise<void>;
}

function savedChoice(value: unknown): SendWhileRunning | undefined {
  return isSendWhileRunning(value) ? value : undefined;
}

let subscribed = false;
/**
 * Monotonic version for canonical reads. Preference broadcasts can arrive out
 * of order, so each one triggers a fresh read and only the newest outstanding
 * read may write. `setChoice` bumps it so an older read cannot overwrite an
 * explicit change.
 */
let canonicalReadVersion = 0;
/** Overlapping saves can settle out of order; only the latest rolls back. */
let mutationGeneration = 0;
/**
 * Saves still in flight. A read that lands meanwhile can predate the commit
 * (another window's save broadcasts first), so it is dropped: the save's own
 * result is read after commit, and a failure reads again.
 */
let pendingSaves = 0;
/** Last value main confirmed. Rollbacks restore this, never an optimistic one. */
let lastConfirmed: SendWhileRunning | undefined;

function applyCanonicalRead(): void {
  if (typeof window.api?.loadPreferences !== 'function') {
    useSendWhileRunningStore.setState({ hydrated: true });
    return;
  }
  const version = ++canonicalReadVersion;
  // A resolved promise first so a synchronous throw from a partial test
  // double or a torn-down bridge lands in `.catch`.
  void Promise.resolve()
    .then(() => window.api.loadPreferences())
    .then((preferences) => {
      if (version !== canonicalReadVersion || pendingSaves > 0) return;
      lastConfirmed = savedChoice(preferences.sendWhileRunning);
      useSendWhileRunningStore.setState({
        saved: lastConfirmed,
        hydrated: true,
        loaded: true,
        confirmed: lastConfirmed,
      });
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      if (version !== canonicalReadVersion || pendingSaves > 0) return;
      // Keep the last confirmed value until another sync can be read.
      useSendWhileRunningStore.setState({ hydrated: true });
    });
}

/**
 * Loads the saved choice and follows changes for the lifetime of the window.
 * Idempotent; safe to call from every consumer.
 */
export function ensureSendWhileRunningSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  // App-lifetime subscription; guarded so tests with a partial `window.api`
  // still render.
  if (typeof window.api?.onPreferencesSynced === 'function') {
    window.api.onPreferencesSynced(() => {
      applyCanonicalRead();
    });
  }
  applyCanonicalRead();
}

/**
 * Renderer mirror of `PreferencesData.sendWhileRunning` (Settings → Models →
 * Composer → "When a turn is running"), in the same shape as
 * `chatDetailStore`. Main owns the persisted value; the store reads it once,
 * follows `preferences:synced`, and issues saves from Settings.
 */
export const useSendWhileRunningStore = create<SendWhileRunningState>(
  (set, get) => ({
    saved: undefined,
    hydrated: false,
    loaded: false,
    confirmed: undefined,
    setChoice: async (choice: SendWhileRunning): Promise<void> => {
      ensureSendWhileRunningSubscription();
      // An explicit change outranks any canonical read already in flight.
      canonicalReadVersion += 1;
      const generation = ++mutationGeneration;
      if (get().saved !== choice) set({ saved: choice });
      pendingSaves += 1;
      let reply: PreferencesSaveResult;
      try {
        reply = await window.api.savePreferences({ sendWhileRunning: choice });
      } catch (error) {
        pendingSaves -= 1;
        if (generation === mutationGeneration) set({ saved: lastConfirmed });
        // Let canonical state reconcile whatever overlapping saves left.
        applyCanonicalRead();
        throw error;
      }
      pendingSaves -= 1;
      if (generation !== mutationGeneration) return;
      lastConfirmed = savedChoice(reply.sendWhileRunning);
      set({
        saved: lastConfirmed,
        hydrated: true,
        loaded: true,
        confirmed: lastConfirmed,
      });
    },
  }),
);

/**
 * What a send made while a turn runs does by default on this computer: the
 * saved choice, else Steer while Labs → "Steer by default" is on and Queue
 * while it is off.
 */
export function useSendWhileRunningPreference(): SendWhileRunning {
  const saved = useSendWhileRunningStore((state) => state.saved);
  const steerByDefault = useLabsExperimentEnabled(
    STEER_BY_DEFAULT_EXPERIMENT.id,
  );
  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);
  return resolveSendWhileRunningPreference(saved, steerByDefault);
}
