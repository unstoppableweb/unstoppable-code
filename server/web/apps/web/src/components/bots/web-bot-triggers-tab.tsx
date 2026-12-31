'use client';

import type { JSX, ReactNode } from 'react';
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
import { useWebBotRead } from './use-web-bot-read';

export interface WebBotTriggersTabProps {
  readonly read: (botId: string) => Promise<BotTriggersRead | null>;
  readonly botId: string;
  readonly botName: string;
  readonly hasPinnedProjects: boolean;
  readonly repositories: readonly string[];
  readonly slack: ReactNode | null;
  readonly deviceId: string | null;
  readonly onOpenPath: (path: string) => void;
}

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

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
  const { reply, retry } = useWebBotRead(read, botId);
  const settings = useOptionalSettingsHost();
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
