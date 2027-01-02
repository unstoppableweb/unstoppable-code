import { memo, useCallback, useMemo, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { ConnectedDecisionChatPrompt } from '@canopy/ui-app/bots/decisions';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';

export function isInDecisionPrompt(
  element: Element | null | undefined,
): boolean {
  return (
    element?.closest(
      '[data-testid="decision-chat-dock"], [data-testid="decisions-answer-snooze-menu"]',
    ) != null
  );
}

export interface BotDecisionChatPromptProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  focusComposer: () => void;
  makeRoom: boolean;
}

export const BotDecisionChatPrompt = memo(function BotDecisionChatPrompt({
  projectId,
  worktreeId,
  chatId,
  focusComposer,
  makeRoom,
}: BotDecisionChatPromptProps): JSX.Element | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const decisionsEnabled = useIsPageAvailable('decisions');
  const client = useOptionalCanopyClient();
  const bots =
    botsEnabled && decisionsEnabled && client?.capabilities.bots === true
      ? client.bots
      : undefined;
  const displayName = useProjectsStore((state) => {
    const project = state.projects.find(({ id }) => id === projectId);
    return project === undefined || project.type === 'cowork'
      ? undefined
      : project.worktrees.find(({ uuid }) => uuid === worktreeId)?.displayName;
  });
  const chat = useMemo(
    () => ({
      projectId,
      worktreeId,
      chatId,
      names: displayName === undefined ? [] : [displayName],
    }),
    [chatId, displayName, projectId, worktreeId],
  );
  const open = useCallback((decisionId: string): void => {
    void openAgentArtifactNavigation({ kind: 'bot_decision', decisionId });
  }, []);
  return (
    <ConnectedDecisionChatPrompt
      bots={bots}
      chat={chat}
      onOpen={open}
      focusComposer={focusComposer}
      makeRoom={makeRoom}
    />
  );
});
