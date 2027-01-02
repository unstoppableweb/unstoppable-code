import { useCallback, useEffect, useRef, useState } from 'react';
import { BotsWriteRefusedError } from '@canopy/app-core';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  applyBotTriggerChange,
  type BotTriggerChange,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotTemplateProvenance } from '@canopy/protocol/bots/bot-templates';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  saveDesktopBotAnswersTelegram,
  saveDesktopBotTriggerChange,
} from './desktop-bots-client';

export function useDesktopBotTriggersEnabled(): boolean {
  return useFeatureFlagsStore((store) =>
    store.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key),
  );
}

export interface DesktopBotTriggers {
  readonly triggers: BotTriggerSettings | null;
  readonly loadFailed: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly retry: () => void;
  readonly change: (change: BotTriggerChange) => void;
  readonly changePlanned: (
    plan: (saved: BotTriggerSettings) => readonly BotTriggerChange[],
  ) => void;
  readonly answersTelegram: boolean | null;
  readonly hasTelegramSwitch: boolean | null;
  readonly setAnswersTelegram: (answersTelegram: boolean) => void;
  readonly createdFromTemplate: BotTemplateProvenance | null;
}

export async function readSavedDesktopBotTriggers(
  botId: string,
): Promise<BotTriggerSettings | null> {
  try {
    return (await window.api.bots.loadTriggers({ botId })).triggers;
  } catch (error: unknown) {
    reportClientAppError(error);
    return null;
  }
}

interface BotSaves {
  latest: number;
  inFlight: number;
  failure: BotsWriteFailureReason | null;
  guessed: boolean;
  readonly settled: Set<() => void>;
}

const savesByBot = new Map<string, BotSaves>();

function botSaves(botId: string): BotSaves {
  let saves = savesByBot.get(botId);
  if (saves === undefined) {
    saves = {
      latest: 0,
      inFlight: 0,
      failure: null,
      guessed: false,
      settled: new Set(),
    };
    savesByBot.set(botId, saves);
  }
  return saves;
}

export function useDesktopBotTriggers(botId: string): DesktopBotTriggers {
  const saves = botSaves(botId);
  const [triggers, setTriggers] = useState<BotTriggerSettings | null>(null);
  const [answersTelegram, setAnswers] = useState<boolean | null>(null);
  const [hasTelegramSwitch, setHasTelegramSwitch] = useState<boolean | null>(
    null,
  );
  const [createdFromTemplate, setCreatedFromTemplate] =
    useState<BotTemplateProvenance | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [failure, setFailure] = useState(saves.failure);
  const [readAttempt, setReadAttempt] = useState(0);
  const reads = useRef(0);
  const loaded = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const read = ++reads.current;
    const savesAtStart = saves.latest;
    const current = (): boolean =>
      !cancelled &&
      read === reads.current &&
      saves.latest === savesAtStart &&
      saves.inFlight === 0;
    void window.api.bots
      .loadTriggers({ botId })
      .then((settings) => {
        if (!current()) return;
        loaded.current = true;
        saves.guessed = false;
        setLoadFailed(false);
        setTriggers(settings.triggers);
        setAnswers(settings.answersTelegram ?? false);
        setHasTelegramSwitch(settings.answersTelegram !== undefined);
        setCreatedFromTemplate(settings.createdFromTemplate);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!current() || (loaded.current && !saves.guessed)) return;
        setTriggers(null);
        setAnswers(null);
        setHasTelegramSwitch(null);
        setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, saves, readAttempt]);

  useEffect(() => {
    const readAgain = (): void => {
      setFailure(saves.failure);
      setReadAttempt((attempt) => attempt + 1);
    };
    const onFocus = (): void => {
      if (saves.inFlight === 0) setReadAttempt((attempt) => attempt + 1);
    };
    saves.settled.add(readAgain);
    window.addEventListener('focus', onFocus);
    return (): void => {
      saves.settled.delete(readAgain);
      window.removeEventListener('focus', onFocus);
    };
  }, [saves]);

  const save = useCallback(
    <T>(write: () => Promise<T>, apply: (saved: T) => void): void => {
      const attempt = ++saves.latest;
      saves.inFlight += 1;
      saves.failure = null;
      setFailure(null);
      void write()
        .then((saved) => {
          if (attempt === saves.latest) apply(saved);
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          if (attempt !== saves.latest) return;
          saves.failure =
            error instanceof BotsWriteRefusedError
              ? error.reason
              : 'storage_failed';
          saves.guessed = true;
        })
        .finally(() => {
          saves.inFlight -= 1;
          if (saves.inFlight > 0) return;
          for (const readAgain of saves.settled) readAgain();
        });
    },
    [saves],
  );

  const change = useCallback(
    (next: BotTriggerChange): void => {
      setTriggers((current) =>
        current === null
          ? current
          : applyBotTriggerChange(current, next, new Date().toISOString()),
      );
      save(() => saveDesktopBotTriggerChange(botId, next), setTriggers);
    },
    [botId, save],
  );

  const changePlanned = useCallback(
    (
      plan: (saved: BotTriggerSettings) => readonly BotTriggerChange[],
    ): void => {
      const now = new Date().toISOString();
      setTriggers((current) =>
        current === null
          ? current
          : plan(current).reduce(
              (shown, next) => applyBotTriggerChange(shown, next, now),
              current,
            ),
      );
      save(async () => {
        let saved = (await window.api.bots.loadTriggers({ botId })).triggers;
        for (const next of plan(saved))
          saved = await saveDesktopBotTriggerChange(botId, next);
        return saved;
      }, setTriggers);
    },
    [botId, save],
  );

  const setAnswersTelegram = useCallback(
    (next: boolean): void => {
      setAnswers(next);
      save(() => saveDesktopBotAnswersTelegram(botId, next), setAnswers);
    },
    [botId, save],
  );

  return {
    triggers,
    loadFailed,
    failure,
    retry: (): void => setReadAttempt((attempt) => attempt + 1),
    change,
    changePlanned,
    answersTelegram,
    hasTelegramSwitch,
    setAnswersTelegram,
    createdFromTemplate,
  };
}
