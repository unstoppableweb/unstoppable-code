/**
 * Bot triggers on desktop (CAN-10216): the release switch, and a custom
 * Bot's stored triggers with the one way to change them.
 *
 * Every read is the stored value as main parsed it; nothing is cached across
 * launches. Each change is applied to the shown value at once (the same
 * `applyBotTriggerChange` the writer uses), then replaced by main's answer.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { BotsWriteRefusedError } from '@canopy/app-core';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  applyBotTriggerChange,
  type BotTriggerChange,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { saveDesktopBotTriggerChange } from './desktop-bots-client';

/** Whether Bot triggers are released (`canopy-desktop-bot-triggers`). */
export function useDesktopBotTriggersEnabled(): boolean {
  return useFeatureFlagsStore((store) =>
    store.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key),
  );
}

export interface DesktopBotTriggers {
  /** `null` while the first read is pending or after a failed read. */
  readonly triggers: BotTriggerSettings | null;
  /**
   * A read failed while nothing trustworthy was shown: the first read, or
   * the read after a failed save, whose shown value was only a guess.
   */
  readonly loadFailed: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly retry: () => void;
  readonly change: (change: BotTriggerChange) => void;
}

/**
 * One Bot's saves in this window, kept apart from any one Triggers tab: a
 * tab mounted again (another settings tab, or settings reopened) while a
 * save is in flight still sees it.
 */
interface BotSaves {
  latest: number;
  inFlight: number;
  /** The last save failed; cleared by the next save. */
  failure: BotsWriteFailureReason | null;
  /** A failed save left a guessed value; a read that answers clears it. */
  guessed: boolean;
  /** Mounted tabs, told when the Bot's last save in flight settles. */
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

/**
 * One Bot's triggers. Mount it keyed by the Bot, so nothing (a pending
 * reply, a read) carries over to another Bot.
 *
 * Reads and saves are ordered apart: a read's answer is applied only when
 * none of the Bot's saves started since it was sent and none is in flight,
 * because a read can be served before a save commits. Only the latest
 * save's answer is applied. Focus reads nothing while a save is in flight;
 * when the Bot's last save settles, every mounted tab reads again.
 */
export function useDesktopBotTriggers(botId: string): DesktopBotTriggers {
  const saves = botSaves(botId);
  const [triggers, setTriggers] = useState<BotTriggerSettings | null>(null);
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
      .loadSettings({ botId })
      .then((settings) => {
        if (!current()) return;
        loaded.current = true;
        saves.guessed = false;
        setLoadFailed(false);
        setTriggers(settings.triggers);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!current() || (loaded.current && !saves.guessed)) return;
        setTriggers(null);
        setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, saves, readAttempt]);

  // Read again when the Bot's last save settles, and on focus (another
  // window may have changed them) unless a save is in flight.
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

  const change = useCallback(
    (next: BotTriggerChange): void => {
      const save = ++saves.latest;
      saves.inFlight += 1;
      saves.failure = null;
      setFailure(null);
      setTriggers((current) =>
        current === null ? current : applyBotTriggerChange(current, next),
      );
      void saveDesktopBotTriggerChange(botId, next)
        .then((saved) => {
          if (save === saves.latest) setTriggers(saved);
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
          if (save !== saves.latest) return;
          saves.failure =
            error instanceof BotsWriteRefusedError
              ? error.reason
              : 'storage_failed';
          // The outcome is unknown: what is shown is a guess until a read.
          saves.guessed = true;
        })
        .finally(() => {
          saves.inFlight -= 1;
          if (saves.inFlight > 0) return;
          for (const readAgain of saves.settled) readAgain();
        });
    },
    [botId, saves],
  );

  return {
    triggers,
    loadFailed,
    failure,
    retry: (): void => setReadAttempt((attempt) => attempt + 1),
    change,
  };
}
