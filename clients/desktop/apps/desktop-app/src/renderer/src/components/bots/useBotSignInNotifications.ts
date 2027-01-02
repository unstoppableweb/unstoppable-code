import { useEffect } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotSignInNeededNotice } from '@canopy/desktop-shared/lib/bot-sign-ins';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { BOT_SIGN_IN_COPY, botSignInSite } from '@canopy/ui-app/bots';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { addToast } from '@/stores/toastStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

export const FALLBACK_BOT_NAME = 'A Bot';
const NOTIFIED_THROUGH_KEY = 'bot-sign-ins-notified-through';

export async function botNameOf(
  bots: BotsClient | undefined,
  botId: string,
): Promise<string> {
  if (bots === undefined) return FALLBACK_BOT_NAME;
  const snapshot = await bots.list();
  if (snapshot.status !== 'ready') return FALLBACK_BOT_NAME;
  return (
    snapshot.bots.find((bot) => bot.botId === botId)?.name ?? FALLBACK_BOT_NAME
  );
}

function readNotifiedThrough(): number | null {
  try {
    const stored = window.localStorage.getItem(NOTIFIED_THROUGH_KEY);
    const at = stored === null ? Number.NaN : Number(stored);
    return Number.isFinite(at) ? at : null;
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

function writeNotifiedThrough(at: number): void {
  try {
    const current = readNotifiedThrough();
    if (current === null || at > current)
      window.localStorage.setItem(NOTIFIED_THROUGH_KEY, String(at));
  } catch (error) {
    reportClientAppError(error);
  }
}

export function notifyBotSignInNeeded(
  notice: BotSignInNeededNotice,
  botName: string,
): void {
  const site = botSignInSite(notice.origin);
  addToast(
    BOT_SIGN_IN_COPY.notificationBody(site, notice.runTitle),
    'warning',
    (): void => {
      useAppAdvisorStore.getState().openBot(notice.botId, { docked: true });
    },
    {
      category: 'Bot Login',
      blockMessageFromReplay: true,
      title: BOT_SIGN_IN_COPY.notificationTitle(botName, site),
    },
  );
}

export function useBotSignInNotifications(): void {
  const enabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  useEffect(() => {
    const route = window.api?.botSignIns;
    if (!enabled || route === undefined) return undefined;
    let active = true;
    const notified = new Set<string>();
    const notify = (notice: BotSignInNeededNotice): void => {
      if (notified.has(notice.itemId)) return;
      notified.add(notice.itemId);
      void botNameOf(bots, notice.botId)
        .catch((error: unknown): string => {
          reportClientAppError(error);
          return FALLBACK_BOT_NAME;
        })
        .then((botName) => {
          if (active) notifyBotSignInNeeded(notice, botName);
        })
        .catch(reportClientAppError);
    };
    const stop = route.onNeeded((notice) => {
      writeNotifiedThrough(Date.now());
      notify(notice);
    });
    const since = readNotifiedThrough();
    const startedAt = Date.now();
    void route
      .list({})
      .then((reply) => {
        if (!active || reply.kind !== 'ok') return;
        if (since !== null)
          for (const item of reply.items)
            if (Date.parse(item.firstAt) > since) notify(item);
        writeNotifiedThrough(startedAt);
      })
      .catch(reportClientAppError);
    return (): void => {
      active = false;
      stop();
    };
  }, [enabled, bots]);
}
