import type { JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  BOT_SIGN_IN_COPY,
  BotSignInNotices,
  botSignInSite,
} from '@canopy/ui-app/bots';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { usePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import { useGitHubStore } from '@/stores/githubStore';

export function DesktopBotSignInNotices({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const primary = worktreeId === BOT_PRIMARY_SCOPE_ID;
  const bot = usePrimaryPresentationBot(
    primary && botIdForProjectId(projectId) !== null ? projectId : null,
  );
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  if (bot === null || bots?.botSignIns === undefined) return null;
  const botName = bot.name;
  return (
    <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition shrink-0 px-4 pt-3 empty:hidden">
      <BotSignInNotices
        bots={bots}
        botId={bot.botId}
        botName={botName}
        onMarkedDone={(notice): void => {
          useGitHubStore
            .getState()
            .addToast(
              BOT_SIGN_IN_COPY.markedDoneMessage(botName),
              'success',
              undefined,
              {
                title: BOT_SIGN_IN_COPY.markedDoneTitle(
                  botSignInSite(notice.origin),
                ),
              },
            );
        }}
      />
    </div>
  );
}
