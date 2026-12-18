'use client';

/**
 * A custom Bot's Triggers tab in web Remote Control's read-only Bot settings
 * (CAN-10466): the shared `BotTriggersPanel`, read-only, over the paired
 * computer's stored triggers. It reads when it opens, when the window gets
 * focus again and on Retry; nothing is kept between openings. The webhook
 * says only whether its URL is set.
 */
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { BotTriggersRead } from '@canopy/app-core';
import { botTriggerSettingsFromRemote } from '@canopy/protocol/remote-control/bot-triggers-read';
import { BOT_TRIGGERS_COPY, BotTriggersPanel } from '@canopy/ui-app/bots';
import { Notice, Stack } from '@canopy/ui-shared/components';

/** `undefined` while the first read is pending. */
function useWebBotTriggers(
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
}

export function WebBotTriggersTab({
  read,
  botId,
  botName,
  hasPinnedProjects,
  repositories,
  slack,
}: WebBotTriggersTabProps): JSX.Element {
  const { reply, retry } = useWebBotTriggers(read, botId);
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
  return (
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
      testIdPrefix="bot-settings"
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
