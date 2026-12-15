import { useEffect } from 'react';
import { create } from 'zustand';
import type {
  PreferencesLoadResult,
  PreferencesSaveResult,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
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
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

export interface SendWhileRunningState {
  /** The saved choice, or `undefined` while none is saved (or loaded). */
  saved: SendWhileRunning | undefined;
  /** True once main has answered a read with the stored preferences. */
  hydrated: boolean;
  /**
   * True after a successful read (including one showing nothing is saved),
   * until a pick's read-back fails: that save may have landed, so what main
   * stores is unknown, and sends while a turn runs queue until a read
   * succeeds (CAN-9825). Other failed reads leave it as it was.
   */
  loaded: boolean;
  /**
   * The last value main confirmed. Unlike `saved`, an optimistic choice still
   * being saved never shows here; sends while a turn runs follow this one.
   */
  confirmed: SendWhileRunning | undefined;
  /**
   * True from a pick until a read of main has judged it. Its outcome is
   * unknown until then, so sends while a turn runs queue meanwhile (CAN-7355).
   */
  saving: boolean;
  /**
   * The newest pick was not confirmed by reading it back (CAN-9825). Cleared
   * by the next pick; other reads leave it as it is.
   */
  saveFailed: boolean;
  /**
   * The first read failed, so the saved choice is unknown. Null once a read
   * succeeds, and while none has failed.
   */
  loadFailure: UnconfirmedRowLoad | null;
  /** A read is running after `retryLoad`. */
  retrying: boolean;
  /**
   * Shows the choice at once and persists it. A read of main then decides
   * what shows and whether `saveFailed` is set. Never rejects.
   */
  setChoice: (choice: SendWhileRunning) => Promise<void>;
  /** Reads the saved choice again after the first read failed. */
  retryLoad: () => void;
}

function savedChoice(value: unknown): SendWhileRunning | undefined {
  return isSendWhileRunning(value) ? value : undefined;
}

/**
 * What the newest pick's reply said, until a read of main judges it.
 * `kept`: main stored a valid choice (possibly another window's, saved
 * later). `dropped`: main answered without a valid choice, as an older paired
 * host that does not know the field does. `unknown`: no stored answer (the
 * save threw or main answered with stand-ins), so it may or may not have
 * committed.
 */
type SaveVerdict =
  | { readonly kind: 'kept' | 'dropped' }
  | { readonly kind: 'unknown'; readonly requested: SendWhileRunning };

let subscribed = false;
/**
 * Version of the newest read. Broadcasts can arrive out of order, so each one
 * starts a fresh read and only the newest may write. `setChoice` bumps it so
 * an older read cannot overwrite an explicit change.
 */
let canonicalReadVersion = 0;
/** Overlapping saves can settle out of order; only the newest is judged. */
let mutationGeneration = 0;
/**
 * Saves still in flight. A read that lands meanwhile can predate the commit,
 * so it is dropped; when the last one settles, a read follows.
 */
let pendingSaves = 0;
/** Last value main confirmed. Failures restore this, never an optimistic one. */
let lastConfirmed: SendWhileRunning | undefined;
/** The newest pick's reply, held until the first current read after it. */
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

/**
 * Whether a held verdict, judged against what main stores now, is a failure.
 * A pick is confirmed by reading it back: any valid stored value confirms a
 * kept reply (another window may have saved since), and only the choice
 * itself confirms a pick whose reply never came.
 */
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

/**
 * The only place a read's answer, and the newest pick's outcome, reach the
 * store (CAN-9825). A superseded read, or one that lands while a save is in
 * flight, changes nothing.
 */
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
      // Not read back means not confirmed; an unread first load is unknown.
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
  // A resolved promise first so a synchronous throw from a partial test
  // double or a torn-down bridge lands in `.catch`.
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

/**
 * Loads the saved choice and follows changes for the lifetime of the window,
 * so a choice saved in another window shows here too. Idempotent.
 */
export function ensureSendWhileRunningSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  // App-lifetime subscription; guarded so tests with a partial `window.api`
  // still render.
  if (typeof window.api?.onPreferencesSynced === 'function') {
    window.api.onPreferencesSynced(() => {
      void applyCanonicalRead();
    });
  }
  void applyCanonicalRead();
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
    saving: false,
    saveFailed: false,
    loadFailure: null,
    retrying: false,
    setChoice: async (choice: SendWhileRunning): Promise<void> => {
      ensureSendWhileRunningSubscription();
      // An explicit change outranks any read already in flight.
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
      // Replies can be late, and another window can save meanwhile: once no
      // save is in flight, main's stored value decides what shows.
      if (pendingSaves === 0) await applyCanonicalRead();
    },
    retryLoad: (): void => {
      if (get().retrying) return;
      set({ retrying: true });
      void applyCanonicalRead().finally(() => set({ retrying: false }));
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
