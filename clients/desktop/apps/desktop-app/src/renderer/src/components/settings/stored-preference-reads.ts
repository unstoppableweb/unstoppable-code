import { useCallback, useEffect, useRef, useState } from 'react';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import type {
  PreferencesData,
  PreferencesLoadResult,
  PreferencesSavePatch,
} from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import type { SettingsRowFailure } from '@canopy/ui-shared/components';
import { brandText } from '@/lib/brand';
import { inlineFailureReason } from '@/lib/inline-app-error';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

// The sentence the hosted settings rows show for a setting that could not be
// read (`SETTINGS_ROW_LOAD_ERROR_COPY` in `@canopy/ui-app/settings`). These
// pages are not hosted pages, so they keep their own copy of the words; the
// row failure draws "Try again" as its action and trims it from the sentence.
const ROW_LOAD_FAILED = "Couldn't load this setting. Try again.";
// While a failed recovery is latched every read answers with stand-ins until
// the app restarts (`PreferencesLoadResult.__preferencesUnconfirmed`), so the
// row says so instead of offering a Try again that cannot work. A window that
// shows a paired computer reads that computer's preferences and its latch, so
// it names that computer as the one to restart.
const ROW_LOAD_NEEDS_RESTART = {
  local: `Couldn't load your settings. Restart ${brandText.appName} to try again.`,
  connected: `Couldn't load your settings. Restart ${brandText.appName} on the connected computer to try again.`,
} as const;

/** The marks main puts on a reply or broadcast that holds stand-ins. */
export type PreferenceMarkers = Pick<
  PreferencesLoadResult,
  '__error' | '__preferencesUnconfirmed'
>;

/**
 * Whether a preference reply or broadcast holds what the host has stored.
 * Main marks one that does not: `__error` on a read it had to answer with
 * defaults or a recovered copy, `__preferencesUnconfirmed` while a failed
 * recovery is latched or a save was answered before the stored preferences
 * were read. A marked one counts as no answer: its values are stand-ins.
 */
export function holdsStoredPreferences(
  // Any reply or broadcast: the marks are optional on all of them.
  preferences: Partial<PreferencesLoadResult>,
): boolean {
  return (
    preferences.__preferencesUnconfirmed !== true &&
    preferences.__error === undefined
  );
}

/**
 * A load that failed and left a row with no value from the host. The row
 * draws no value and takes no change until one arrives: a value made up here
 * would be shown, and could be built on, as the person's saved choice.
 * `details` is the raw reason, for Copy details.
 */
export interface UnconfirmedRowLoad {
  readonly details?: string;
  /**
   * The preferences are latched unconfirmed: only a restart of the app on
   * this computer, or on the connected one, reads them.
   */
  readonly needsRestart?: keyof typeof ROW_LOAD_NEEDS_RESTART;
}

/** A read that was refused or never answered. */
export function unconfirmedRowLoad(error: unknown): UnconfirmedRowLoad {
  const appError = toAppError(resolveClientAppError(error));
  const details = appError
    ? inlineFailureReason({ error: appError })
    : undefined;
  return details === undefined ? {} : { details };
}

/** A read the host answered with stand-ins: it failed, with main's reason. */
export function standInRowLoad(reply: PreferenceMarkers): UnconfirmedRowLoad {
  return {
    ...(reply.__error === undefined ? {} : { details: reply.__error.message }),
    ...(reply.__preferencesUnconfirmed === true
      ? {
          needsRestart:
            readRemoteControlContext().mode === 'remote'
              ? 'connected'
              : 'local',
        }
      : {}),
  };
}

/**
 * What a failed load says when only a restart can read the preferences, and
 * so offers no Try again; undefined when trying again can work.
 */
function restartMessage(load: UnconfirmedRowLoad): string | undefined {
  return load.needsRestart === undefined
    ? undefined
    : ROW_LOAD_NEEDS_RESTART[load.needsRestart];
}

/**
 * The row's failure for a load that left it with no value from the host. It
 * offers Try again unless only a restart can read the preferences.
 */
export function rowLoadFailure(
  load: UnconfirmedRowLoad,
  retry: { readonly run: () => void; readonly running: boolean },
  errorSource: string,
): SettingsRowFailure {
  const needsRestart = restartMessage(load);
  return {
    errorSource,
    testId: `${errorSource}-error`,
    ...(needsRestart !== undefined
      ? { message: needsRestart }
      : {
          message: ROW_LOAD_FAILED,
          onRetry: retry.run,
          retrying: retry.running,
        }),
    ...(load.details === undefined ? {} : { details: load.details }),
  };
}

/**
 * A whole settings page's failed load, for its `ErrorState`: the page's own
 * `message` with Try again, or, while only a restart can read the
 * preferences, the rows' restart sentence and no Try again.
 */
export function pageLoadFailure(
  load: UnconfirmedRowLoad,
  message: string,
  retry: () => void,
): { readonly message: string; readonly onRetry?: () => void } {
  const needsRestart = restartMessage(load);
  return needsRestart !== undefined
    ? { message: needsRestart }
    : { message, onRetry: retry };
}

/**
 * How a save ended. `error` is what the save threw, already reported; it is
 * null when the host answered with a reply that held stand-ins.
 */
export type StoredPreferenceSave =
  | { readonly saved: true }
  | { readonly saved: false; readonly error: unknown };

/**
 * A value a settings row builds its saves on: a list or an object that is
 * written whole, so a save made from the wrong copy erases what is stored.
 */
export interface StoredPreference<Value> {
  /**
   * What the host has stored, with a change being saved shown on top. Null
   * until the host has said: the row then draws no value and takes no change.
   */
  readonly value: Value | null;
  /** `value` as of now, for a handler that outlives its render. */
  readonly current: () => Value | null;
  /** The first read failed: for the row's subtitle and control. */
  readonly loadFailure: SettingsRowFailure | null;
  readonly saving: boolean;
  /**
   * Shows `next`, writes `patch`, then shows what the host stored. A failed
   * save, or a reply that holds stand-ins, puts the stored value back.
   */
  readonly save: (
    next: Value,
    patch: PreferencesSavePatch,
  ) => Promise<StoredPreferenceSave>;
}

/**
 * Reads one stored value for a row, as `select` picks it from the
 * preferences, and keeps it to what the host has confirmed: a read or a
 * broadcast that holds stored values, or the reply to a save made here. A
 * read that fails, or is answered with stand-ins, is shown as failed only
 * while nothing was ever read; on a page shown again it changes nothing.
 * `select` must keep its identity between renders.
 */
export function useStoredPreference<Value>(
  select: (preferences: PreferencesData) => Value,
  errorSource: string,
  options?: { readonly recheckOnSaveFailure: boolean },
): StoredPreference<Value> {
  const recheckOnSaveFailure = options?.recheckOnSaveFailure;
  const [value, setValue] = useState<Value | null>(null);
  const [unconfirmedLoad, setUnconfirmedLoad] =
    useState<UnconfirmedRowLoad | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState(false);
  const shownRef = useRef<Value | null>(null);
  // What the host has stored, without a change being saved on top.
  const storedRef = useRef<Value | null>(null);
  // The reads and saves started here: only the newest one's answer is shown.
  const readRef = useRef(0);
  const saveRef = useRef(0);
  const savesOutRef = useRef(0);

  const show = useCallback((next: Value | null): void => {
    shownRef.current = next;
    setValue(next);
  }, []);
  const current = useCallback((): Value | null => shownRef.current, []);

  const load = useCallback(
    (recoveringSave?: number): Promise<void> => {
      const started = readRef.current + 1;
      readRef.current = started;
      // While a save is out its reply is the newest value.
      const isOutOfDate = (): boolean =>
        readRef.current !== started ||
        (recoveringSave === undefined
          ? savesOutRef.current > 0
          : saveRef.current !== recoveringSave);
      return window.api
        .loadPreferences()
        .then((reply) => {
          if (isOutOfDate()) return;
          if (!holdsStoredPreferences(reply)) {
            setUnconfirmedLoad(standInRowLoad(reply));
            return;
          }
          storedRef.current = select(reply);
          show(storedRef.current);
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          if (!isOutOfDate()) setUnconfirmedLoad(unconfirmedRowLoad(error));
        });
    },
    [select, show],
  );

  useEffect(() => {
    // Settings keeps a page mounted while another is shown, and runs this
    // again when it comes back: the row reads again, and keeps what it has
    // when that read fails.
    void load();
    const unsubscribe =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            if (savesOutRef.current > 0) return;
            if (!holdsStoredPreferences(preferences)) return;
            // A read still out was asked before this value was saved.
            readRef.current += 1;
            storedRef.current = select(preferences);
            show(storedRef.current);
          })
        : undefined;
    return (): void => {
      readRef.current += 1;
      unsubscribe?.();
    };
  }, [load, select, show]);

  const retry = useCallback((): void => {
    setRetrying(true);
    void load().finally(() => setRetrying(false));
  }, [load]);

  const save = useCallback(
    async (
      next: Value,
      patch: PreferencesSavePatch,
    ): Promise<StoredPreferenceSave> => {
      const own = saveRef.current + 1;
      saveRef.current = own;
      savesOutRef.current += 1;
      setSaving(true);
      show(next);
      let result: StoredPreferenceSave;
      try {
        const reply = await window.api.savePreferences(patch);
        if (holdsStoredPreferences(reply)) {
          storedRef.current = select(reply);
          result = { saved: true };
        } else {
          result = { saved: false, error: null };
        }
      } catch (error: unknown) {
        reportClientAppError(error);
        result = { saved: false, error };
      }
      savesOutRef.current -= 1;
      if (savesOutRef.current === 0) setSaving(false);
      // A newer change made here is still shown; its own answer follows.
      if (saveRef.current !== own) return result;
      if (recheckOnSaveFailure && !result.saved) {
        // A lost reply can mean the host committed the change. For controls
        // such as dictation, never restore access from the pre-write value.
        storedRef.current = null;
        show(null);
        await load(own);
      } else {
        show(storedRef.current);
      }
      return result;
    },
    [load, recheckOnSaveFailure, select, show],
  );

  return {
    value,
    current,
    loadFailure:
      value === null && unconfirmedLoad !== null
        ? rowLoadFailure(
            unconfirmedLoad,
            { run: retry, running: retrying },
            errorSource,
          )
        : null,
    saving,
    save,
  };
}
