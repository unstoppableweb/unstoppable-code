import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  CoreChatTurnLaunchIntent,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { isOllamaTurn } from './chat-turn-provider';
import type { CodexThreadHistory } from './codex-thread-history';

type Repository = Pick<ChatStateV2Repository, 'getState' | 'transactWith'>;
type Tab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type NamedPicks = Pick<CoreChatTurnLaunchIntent, 'model' | 'harness'>;

interface Chat {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
}

const runner = (value: unknown): 'claude' | 'codex' | undefined =>
  value === 'claude' || value === 'codex' ? value : undefined;

export const lacksOllamaAgent = (tab: Tab | undefined): tab is Tab =>
  tab !== undefined &&
  tab.kind !== 'file' &&
  (tab.providerType === undefined || tab.providerType === 'ollama') &&
  tab.executionHarness === undefined;

export function guessedOllamaSession(
  repository: () => Repository,
): NonNullable<CodexThreadHistory['guessedThread']> {
  const holdsGuess = (tab: Tab | undefined, threadId: string): boolean =>
    tab !== undefined &&
    tab.guessedSdkSessionId === threadId &&
    tab.sdkSessionId === threadId;
  const isGuessed = async (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    threadId: string,
  ): Promise<boolean> => {
    const { tabsFile } = await repository().getState(
      { projectId, worktreeId },
      { chatIds: [] },
    );
    return holdsGuess(
      tabsFile.tabs.find(({ id }) => id === chatId),
      threadId,
    );
  };
  return {
    mayReplace: isGuessed,
    settled: async (scope, threadId) => {
      if (!(await isGuessed(scope, threadId))) return;
      const { workspaceId: projectId, worktreeId, chatId } = scope;
      await repository().transactWith(
        { projectId, worktreeId },
        ({ tabsFile }) =>
          holdsGuess(
            tabsFile.tabs.find(({ id }) => id === chatId),
            threadId,
          )
            ? [
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: { guessedSdkSessionId: null },
                },
              ]
            : [],
        { source: 'provider', chatIds: [chatId] },
      );
    },
  };
}

export async function saveOllamaAgent(
  repository: Repository,
  { scope, chatId }: Chat,
  intent: NamedPicks | undefined,
  preferredHarness: ((model: string) => Promise<unknown>) | undefined,
): Promise<boolean> {
  const named = intent?.model.selectedModelId?.trim() || undefined;
  if (
    isBotProjectId(scope.projectId) ||
    isWorkflowAssistantProject(scope.projectId) ||
    (named !== undefined && !isOllamaTurn({ model: named }))
  )
    return false;
  const { tabsFile } = await repository.getState(scope, { chatIds: [chatId] });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!lacksOllamaAgent(tab)) return false;
  const model = named ?? tab.model?.trim();
  if (!model || !isOllamaTurn({ model })) return false;
  const executionHarness = runner(
    intent?.harness?.executionHarness ??
      (await preferredHarness?.(model).catch(() => undefined)),
  );
  if (!executionHarness) return false;
  let saved = false;
  await repository.transactWith(
    scope,
    (current) => {
      const now = current.tabsFile.tabs.find(({ id }) => id === chatId);
      saved =
        lacksOllamaAgent(now) &&
        now.providerType === tab.providerType &&
        now.model === tab.model;
      return saved && now
        ? [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: {
                executionHarness,
                ...(now.sdkSessionId !== undefined && {
                  guessedSdkSessionId: now.sdkSessionId,
                }),
              },
            },
          ]
        : [];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
  return saved;
}
