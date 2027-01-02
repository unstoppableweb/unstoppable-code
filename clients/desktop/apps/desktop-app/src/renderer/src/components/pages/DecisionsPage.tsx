import { useCallback, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import type { BotDecisionChatAddress } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { DecisionsPage as SharedDecisionsPage } from '@canopy/ui-app/bots/decisions';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotWork } from '@/lib/bots/open-bot-work';
import { PageTitlebar } from '../shared/PageTitlebar';

export function DecisionsPage(): JSX.Element {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const openChat = useCallback((address: BotDecisionChatAddress): void => {
    void openAgentArtifactNavigation({
      kind: 'worktree_chat',
      projectId: address.projectId,
      worktreeId: address.worktreeId,
      chatId: address.chatId,
    }).catch(reportClientAppError);
  }, []);
  const openWorktree = useCallback(
    (target: { readonly projectId: string; readonly taskId: string }): void => {
      void openAgentArtifactNavigation({
        kind: 'worktree_chat',
        projectId: target.projectId,
        worktreeId: target.taskId,
      }).catch(reportClientAppError);
    },
    [],
  );
  const openUrl = useCallback((url: string): void => {
    void openAgentArtifactNavigation({ kind: 'external_url', url }).catch(
      reportClientAppError,
    );
  }, []);
  const workEnabled = useDesktopBotWorkEnabled();
  const openWork = useCallback(
    (target: {
      readonly botId: string;
      readonly itemId: string | null;
    }): void => openBotWork(target.botId, target.itemId, 'decision'),
    [],
  );
  return (
    <section
      className="flex h-full min-h-0 flex-col"
      data-testid="page-decisions"
    >
      <PageTitlebar />
      <div className="min-h-0 flex-1">
        <SharedDecisionsPage
          bots={bots}
          onOpenChat={openChat}
          onOpenWorktree={openWorktree}
          onOpenUrl={openUrl}
          {...(workEnabled ? { onOpenWork: openWork } : {})}
        />
      </div>
    </section>
  );
}
