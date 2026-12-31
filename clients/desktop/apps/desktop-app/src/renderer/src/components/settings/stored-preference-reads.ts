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

const ROW_LOAD_FAILED = "Couldn't load this setting. Try again.";
const ROW_LOAD_NEEDS_RESTART = {
  local: `Couldn't load your settings. Restart ${brandText.appName} to try again.`,
  connected: `Couldn't load your settings. Restart ${brandText.appName} on the connected computer to try again.`,
} as const;

export type PreferenceMarkers = Pick<
  PreferencesLoadResult,
  '__error' | '__preferencesUnconfirmed'
>;

export function holdsStoredPreferences(
  preferences: Partial<PreferencesLoadResult>,
): boolean {
  return (
    preferences.__preferencesUnconfirmed !== true &&
    preferences.__error === undefined
  );
}

export interface UnconfirmedRowLoad {
  readonly details?: string;
  readonly needsRestart?: keyof typeof ROW_LOAD_NEEDS_RESTART;
}

export function unconfirmedRowLoad(error: unknown): UnconfirmedRowLoad {
  const appError = toAppError(resolveClientAppError(error));
  const details = appError
    ? inlineFailureReason({ error: appError })
    : undefined;
  return details === undefined ? {} : { details };
}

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

function restartMessage(load: UnconfirmedRowLoad): string | undefined {
  return load.needsRestart === undefined
    ? undefined
    : ROW_LOAD_NEEDS_RESTART[load.needsRestart];
}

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

export type StoredPreferenceSave =
  | { readonly saved: true }
  | { readonly saved: false; readonly error: unknown };

export interface StoredPreference<Value> {
  readonly value: Value | null;
  readonly current: () => Value | null;
  readonly loadFailure: SettingsRowFailure | null;
  readonly saving: boolean;
  readonly save: (
    next: Value,
    patch: PreferencesSavePatch,
  ) => Promise<StoredPreferenceSave>;
}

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
  const storedRef = useRef<Value | null>(null);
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
    void load();
    const unsubscribe =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            if (savesOutRef.current > 0) return;
            if (!holdsStoredPreferences(preferences)) return;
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
      if (saveRef.current !== own) return result;
      if (recheckOnSaveFailure && !result.saved) {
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
