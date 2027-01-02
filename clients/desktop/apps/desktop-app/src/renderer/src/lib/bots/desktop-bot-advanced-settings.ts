import { useCallback, useEffect, useState } from 'react';
import {
  BotsWriteRefusedError,
  type BotsWriteFailureReason,
} from '@canopy/app-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BotActiveHours,
  BotSuggestionsPerDay,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  saveDesktopBotCheckInSetting,
  saveDesktopBotPluginSelections,
  saveDesktopBotResumeAfterUsageLimits,
  saveDesktopBotWorkAtOnce,
} from './desktop-bots-client';

export interface DesktopBotAdvancedValues {
  readonly pluginSelections?: ChatTabPluginSelections;
  readonly workAtOnce?: 1 | 2 | 3;
  readonly resumeAfterUsageLimits?: boolean;
  readonly checkIns: boolean;
  readonly activeHours: BotActiveHours | null;
  readonly suggestionsPerDay: BotSuggestionsPerDay;
}

type AdvancedKey = keyof DesktopBotAdvancedValues;

export interface DesktopBotAdvancedDraft {
  readonly values: DesktopBotAdvancedValues | null;
  readonly loadFailed: boolean;
  readonly retrying: boolean;
  readonly retry: () => void;
  readonly change: (next: Partial<DesktopBotAdvancedValues>) => void;
  readonly dirty: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly save: () => Promise<boolean>;
}

interface StoredDraft {
  readonly botId: string;
  readonly saved: DesktopBotAdvancedValues;
  readonly values: DesktopBotAdvancedValues;
  readonly unsure: readonly AdvancedKey[];
  readonly failure: BotsWriteFailureReason | null;
}

const KEYS: readonly AdvancedKey[] = [
  'workAtOnce',
  'pluginSelections',
  'resumeAfterUsageLimits',
  'checkIns',
  'suggestionsPerDay',
  'activeHours',
];

function sameSetting(
  key: AdvancedKey,
  left: DesktopBotAdvancedValues,
  right: DesktopBotAdvancedValues,
): boolean {
  return key === 'pluginSelections'
    ? pluginSelectionsEqual(left[key], right[key])
    : JSON.stringify(left[key]) === JSON.stringify(right[key]);
}

function changedKeys({
  values,
  saved,
  unsure,
}: StoredDraft): readonly AdvancedKey[] {
  return KEYS.filter(
    (key) => unsure.includes(key) || !sameSetting(key, values, saved),
  );
}

async function loadAdvanced(botId: string): Promise<DesktopBotAdvancedValues> {
  if (botId !== APP_ADVISOR_BOT_ID) {
    try {
      const settings = await window.api.bots.loadSettings({ botId });
      return {
        pluginSelections: settings.pluginSelections,
        workAtOnce: settings.workAtOnce,
        resumeAfterUsageLimits: settings.resumeAfterUsageLimits,
        checkIns: settings.checkIns.enabled,
        activeHours: settings.activeHours,
        suggestionsPerDay: settings.suggestionsPerDay,
      };
    } catch (error) {
      reportClientAppError(error);
    }
  }
  const settings = await window.api.bots.loadCheckIns({ botId });
  return {
    checkIns: settings.checkIns.enabled,
    activeHours: settings.activeHours,
    suggestionsPerDay: settings.suggestionsPerDay,
  };
}

function checkInsOnly(
  botId: string,
  values: DesktopBotAdvancedValues,
): boolean {
  return botId !== APP_ADVISOR_BOT_ID && values.workAtOnce === undefined;
}

async function saveKey(
  botId: string,
  key: AdvancedKey,
  values: DesktopBotAdvancedValues,
): Promise<void> {
  switch (key) {
    case 'workAtOnce':
      if (values.workAtOnce === undefined)
        throw new Error('Missing custom Bot setting.');
      await saveDesktopBotWorkAtOnce(botId, values.workAtOnce);
      return;
    case 'pluginSelections':
      if (values.pluginSelections === undefined)
        throw new Error('Missing custom Bot setting.');
      await saveDesktopBotPluginSelections(botId, values.pluginSelections);
      return;
    case 'resumeAfterUsageLimits':
      if (values.resumeAfterUsageLimits === undefined)
        throw new Error('Missing custom Bot setting.');
      await saveDesktopBotResumeAfterUsageLimits(
        botId,
        values.resumeAfterUsageLimits,
      );
      return;
    case 'checkIns':
      await saveDesktopBotCheckInSetting({
        botId,
        kind: 'checkIns',
        enabled: values.checkIns,
        surface: 'settings',
      });
      return;
    case 'suggestionsPerDay':
      await saveDesktopBotCheckInSetting({
        botId,
        kind: 'suggestionsPerDay',
        suggestionsPerDay: values.suggestionsPerDay,
      });
      return;
    case 'activeHours':
      await saveDesktopBotCheckInSetting({
        botId,
        kind: 'activeHours',
        activeHours: values.activeHours,
      });
  }
}

export function useDesktopBotAdvancedDraft(
  botId: string | null,
): DesktopBotAdvancedDraft {
  const [stored, setStored] = useState<StoredDraft | null>(null);
  const [failedBotId, setFailedBotId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const own = stored?.botId === botId ? stored : null;
  const update = useCallback(
    (change: (current: StoredDraft) => StoredDraft): void =>
      setStored((current) =>
        current?.botId === botId ? change(current) : current,
      ),
    [botId],
  );
  useEffect(() => {
    if (botId === null) return;
    let cancelled = false;
    void loadAdvanced(botId)
      .then((loaded) => {
        if (cancelled) return;
        setStored((current) => {
          const prior = current?.botId === botId ? current : null;
          return {
            botId,
            saved: loaded,
            values:
              prior === null
                ? loaded
                : changedKeys(prior).reduce(
                    (kept, key) => ({ ...kept, [key]: prior.values[key] }),
                    loaded,
                  ),
            unsure: prior?.unsure ?? [],
            failure: prior?.failure ?? null,
          };
        });
        setFailedBotId(checkInsOnly(botId, loaded) ? botId : null);
        setRetrying(false);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (cancelled) return;
        setFailedBotId(botId);
        setRetrying(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, attempt]);
  const changed = own === null ? [] : changedKeys(own);
  const change = useCallback(
    (next: Partial<DesktopBotAdvancedValues>): void =>
      update((current) => ({
        ...current,
        values: { ...current.values, ...next },
        failure: null,
      })),
    [update],
  );
  return {
    values: own?.values ?? null,
    loadFailed: botId !== null && failedBotId === botId,
    retrying,
    retry: (): void => {
      setRetrying(true);
      setAttempt((current) => current + 1);
    },
    change,
    dirty: changed.length > 0,
    failure: own?.failure ?? null,
    save: async (): Promise<boolean> => {
      if (own === null || botId === null) return false;
      const { values } = own;
      update((current) => ({ ...current, failure: null }));
      try {
        for (const key of changed) {
          await saveKey(botId, key, values);
          update((current) => ({
            ...current,
            saved: { ...current.saved, [key]: values[key] },
            unsure: current.unsure.filter((other) => other !== key),
          }));
        }
        return true;
      } catch (error) {
        reportClientAppError(error);
        const failure =
          error instanceof BotsWriteRefusedError
            ? error.reason
            : 'storage_failed';
        const now = await loadAdvanced(botId).catch((reason: unknown) => {
          reportClientAppError(reason);
          return null;
        });
        if (
          now === null ||
          (checkInsOnly(botId, now) && !checkInsOnly(botId, values))
        ) {
          update((current) => ({
            ...current,
            unsure: changedKeys(current),
            failure,
          }));
          return false;
        }
        const left = changed.filter((key) => !sameSetting(key, values, now));
        update((current) => ({
          ...current,
          saved: now,
          values: left.reduce(
            (kept, key) => ({ ...kept, [key]: values[key] }),
            now,
          ),
          unsure: [],
          failure: left.length === 0 ? null : failure,
        }));
        return left.length === 0;
      }
    },
  };
}
