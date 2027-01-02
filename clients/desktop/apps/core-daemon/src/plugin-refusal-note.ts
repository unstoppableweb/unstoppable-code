import {
  pluginRefusalDetails,
  type PluginRef,
} from '@canopy/core-runtime/node/agent/plugin-refusal-details';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { resumedBy, type DaemonTurnStartedBy } from './chat-turn-starter';

export type WaitingSender = 'person' | 'other';

export interface RefusedOverPlugins {
  readonly scope: WorkerAgentTurnScope;
  readonly messageId?: string;
  readonly waitingSender?: WaitingSender;
  readonly plugins?: readonly string[];
  readonly picks?: readonly PluginRef[];
  readonly reasons: readonly string[];
}

export type PluginRefusalNote = (refused: RefusedOverPlugins) => void;

interface SavedSender {
  readonly savedAs?: string;
  readonly resumes?: string;
  readonly resumedSavedAs?: string;
}

const REFUSED = 'Chat message refused over its plugins';

export function createPluginRefusalNote({
  warn,
  repository,
  startedBy,
}: {
  readonly warn: (message: string, details: unknown) => void;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly startedBy: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<DaemonTurnStartedBy>;
}): PluginRefusalNote {
  const savedSender = async (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<SavedSender> => {
    const scope = { projectId, worktreeId };
    const state = await runWorkflowScopeHostWork([scope], () =>
      repository()?.getState(scope, {
        chatIds: [chatId],
        messageAnchor: { messageId },
      }),
    );
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab) return {};
    const savedAs = (id: string | undefined): string | undefined =>
      tab.messages.find((message) => message.id === id)?.userMessageSource;
    const [resumes] = resumedBy(tab, messageId);
    return {
      savedAs: savedAs(messageId),
      resumes,
      resumedSavedAs: savedAs(resumes),
    };
  };
  return ({ scope, messageId, waitingSender, ...refused }) => {
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    const note = (
      sentBy: DaemonTurnStartedBy | 'unknown',
      saved?: SavedSender,
    ): void =>
      warn(
        REFUSED,
        pluginRefusalDetails({
          projectId,
          worktreeId,
          chatId,
          messageId,
          sentBy,
          ...saved,
          ...refused,
        }),
      );
    if (messageId === undefined) {
      note('unknown');
      return;
    }
    void Promise.all([
      startedBy(scope, messageId).catch(() => 'unread' as const),
      savedSender(scope, messageId).catch(() => undefined),
    ]).then(([sentBy, saved]) =>
      note(sentBy === 'unread' ? (waitingSender ?? sentBy) : sentBy, saved),
    );
  };
}
