'use client';

/**
 * A Bot's Triggers tab in web Remote Control's read-only Bot settings
 * (CAN-10466; the default Bot's too since CAN-10646): the shared
 * `BotTriggersPanel`, read-only, over the paired computer's stored
 * triggers. It reads when it opens, when the window gets
 * focus again and on Retry; nothing is kept between openings. The webhook
 * says only whether its URL is set. Telegram (CAN-10499) shows where the
 * person's Telegram link sends messages, compared with the controlled
 * computer, and the Bot's Answer Telegram messages switch, read only.
 * Gmail (CAN-10507) shows the Bot's filter and the computer's Gmail status
 * as the computer sends them, with no Check again or Connect: both act on
 * the computer.
 */
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { BotTriggersRead } from '@canopy/app-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { botTriggerSettingsFromRemote } from '@canopy/protocol/remote-control/bot-triggers-read';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import {
  BOT_TRIGGERS_COPY,
  BotTriggersPanel,
  useBotTelegramTrigger,
  type BotTelegramTrigger,
} from '@canopy/ui-app/bots';
import { useOptionalSettingsHost } from '@canopy/ui-app/settings/host';
import { Notice, Stack } from '@canopy/ui-shared/components';

/** `undefined` while the first read is pending. */
export function useWebBotTriggers(
  read: (botId: string) => Promise<BotTriggersRead | null>,
  botId: string,
): {
  readonly reply: BotTriggersRead | null | undefined;
  readonly retry: () => void;
} {
  const [shown, setShown] = useState<{
    readonly botId: string;
    readonly reply: BotTriggersRead | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void read(botId).then((reply) => {
      if (!cancelled) setShown({ botId, reply });
    });
    return (): void => {
      cancelled = true;
    };
  }, [read, botId, attempt]);
  useEffect(() => {
    const readAgain = (): void => setAttempt((current) => current + 1);
    window.addEventListener('focus', readAgain);
    return (): void => window.removeEventListener('focus', readAgain);
  }, []);
  return {
    reply: shown?.botId === botId ? shown.reply : undefined,
    retry: (): void => {
      setShown(null);
      setAttempt((current) => current + 1);
    },
  };
}

export interface WebBotTriggersTabProps {
  readonly read: (botId: string) => Promise<BotTriggersRead | null>;
  readonly botId: string;
  readonly botName: string;
  readonly hasPinnedProjects: boolean;
  /** The pinned projects' names, or none when not every one is known. */
  readonly repositories: readonly string[];
  /** The Bot's Slack settings, the first sub-tab; null while not shown. */
  readonly slack: ReactNode | null;
  /** The controlled computer's relay device id, or null with none. */
  readonly deviceId: string | null;
  /** Opens a web path in this app (Settings → Connections). */
  readonly onOpenPath: (path: string) => void;
}

/** Settings → Connections, where Telegram is connected, moved and paused. */
const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

/** The Telegram tab for the controlled computer, read only. */
function WebTelegramTrigger({
  client,
  deviceId,
  answers,
  onOpenPath,
  render,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly deviceId: string | null;
  readonly onOpenPath: (path: string) => void;
  readonly answers: BotTelegramTrigger['answers'];
  readonly render: (telegram: BotTelegramTrigger) => JSX.Element;
}): JSX.Element {
  const telegram = useBotTelegramTrigger({
    readLinks: () => client.read('account.telegram.link.read', {}),
    deviceId,
    here: 'controlled',
    listening: null,
    answers,
    onOpenConnections: (): void => onOpenPath(CONNECTIONS_PATH),
  });
  return render(telegram);
}

export function WebBotTriggersTab({
  read,
  botId,
  botName,
  hasPinnedProjects,
  repositories,
  slack,
  deviceId,
  onOpenPath,
}: WebBotTriggersTabProps): JSX.Element {
  const { reply, retry } = useWebBotTriggers(read, botId);
  const settings = useOptionalSettingsHost();
  // Off or older there: Slack alone, as on a computer with triggers off.
  if (reply?.status === 'off' || reply?.status === 'unsupported')
    return (
      <Stack gap="section">
        {slack}
        <Notice intent="neutral" data-testid="bot-settings-triggers-off">
          {reply.status === 'off'
            ? BOT_TRIGGERS_COPY.readOnly.off
            : BOT_TRIGGERS_COPY.readOnly.unsupported}
        </Notice>
      </Stack>
    );
  const triggers =
    reply?.status === 'ok'
      ? botTriggerSettingsFromRemote(reply.triggers)
      : null;
  // An older computer doesn't say; that isn't off.
  const answers =
    reply?.status === 'ok' ? (reply.answersTelegram ?? 'unknown') : null;
  const panel = (telegram?: BotTelegramTrigger): JSX.Element => (
    <BotTriggersPanel
      botId={botId}
      botName={botName}
      triggers={triggers}
      loadFailed={reply === null || reply?.status === 'unreadable'}
      failure={null}
      onRetry={retry}
      onChange={(): void => undefined}
      hasPinnedProjects={hasPinnedProjects}
      repositories={repositories}
      readOnly={{
        webhookUrlSet:
          reply?.status === 'ok' && reply.triggers.webhook?.urlSet === true,
      }}
      slack={slack}
      {...(telegram === undefined ? {} : { telegram })}
      gmail={{
        status: reply?.status === 'ok' ? reply.gmailStatus : undefined,
      }}
      testIdPrefix="bot-settings"
    />
  );
  // CAN-10646: the default Bot answers every Telegram message no other Bot
  // takes, so it has no switch and no Telegram tab; its read has none.
  if (settings === null || botId === APP_ADVISOR_BOT_ID) return panel();
  return (
    <WebTelegramTrigger
      client={settings.client}
      deviceId={deviceId}
      answers={answers}
      onOpenPath={onOpenPath}
      render={panel}
    />
  );
}

/**
 * The Bot's pinned projects' names, as desktop names them: only when every
 * pin has one, so a partial list never reads as complete.
 */
export function botPinNames(
  bot: { readonly pins: readonly { readonly projectId: string }[] },
  projects: readonly { readonly id: string; readonly name: string }[],
): readonly string[] {
  const names = bot.pins.flatMap((pin) => {
    const name = projects.find((project) => project.id === pin.projectId)?.name;
    return name === undefined ? [] : [name];
  });
  return names.length === bot.pins.length ? names : [];
}
