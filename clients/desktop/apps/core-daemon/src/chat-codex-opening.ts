import { createHash } from 'node:crypto';
import { readableSessionRules } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import {
  CoreChatTurnLaunchIntentSchema,
  type WorkerAgentTurnLaunch,
} from '@canopy/protocol/canopy-core';
import type { DaemonCodexOpenedThread } from './agent-host-in-process';
import {
  daemonTurnSurfaceOf,
  type DaemonChatTurnApprovalAuthority,
} from './agent-turn-approval-authority';
import { allRulesAllow, type DaemonApprovalRuleTiersReader } from './approvals';
import type { ChatTab } from './chat-turn-dispatch-match';
import type { DaemonClaudeTurnSetup } from './chat-turn-claude-setup';
import { isCoworkRoot } from './chat-turn-instructions';
import {
  daemonTurnRunMode,
  parentDelegation,
  type DaemonTurnLaunchClaim,
} from './chat-turn-launch-builder';
import {
  codexSubagentSettings,
  type ReadCodexSubagentPreferences,
} from './codex-subagent-settings';
import { isOllamaModel } from './preference-model-facts';
import type { DaemonSessionReuseChat } from './chat-turn-session-reuse';

export function codexOpeningDigest(
  {
    instructions,
    codex,
    delegation,
  }: Pick<WorkerAgentTurnLaunch, 'instructions' | 'codex' | 'delegation'>,
  { account, asksNothing }: DaemonCodexOpenedThread,
): string | undefined {
  if (account === null) return undefined;
  const subagents = codex?.multiAgentEnabled === true;
  return createHash('sha256')
    .update(
      JSON.stringify([
        instructions.systemPromptAppend,
        instructions.globalInstructionsBlock,
        subagents,
        subagents ? codex.maxConcurrentSubagents : null,
        delegation?.mode ?? 'off',
        account,
        asksNothing,
      ]),
    )
    .digest('hex');
}

export type DaemonCodexOpeningReader = (
  chat: DaemonSessionReuseChat,
  tab: ChatTab,
  intent: unknown,
) => Promise<string | undefined>;

export function createDaemonCodexOpeningReader(options: {
  readonly setup?: Pick<DaemonClaudeTurnSetup, 'instructions'>;
  readonly readPreferences?: ReadCodexSubagentPreferences;
  readonly approvals: Pick<DaemonChatTurnApprovalAuthority, 'parentDelegation'>;
  readonly approvalDefault?: DaemonTurnLaunchClaim['approvalDefault'];
  readonly readRules?: DaemonApprovalRuleTiersReader;
  readonly readCodexSignIn?: (workspaceId: string) => Promise<string | null>;
}): DaemonCodexOpeningReader {
  const asksNothingNow = async (
    { projectId }: DaemonSessionReuseChat,
    { sessionApprovalRules = [] }: ChatTab,
  ): Promise<boolean> => {
    const tiers = await options.readRules?.(projectId);
    const chat = readableSessionRules([...sessionApprovalRules]);
    if (!tiers || tiers.unreadable.length > 0 || !chat)
      throw new Error("The approval rules can't be read.");
    return allRulesAllow(chat, tiers);
  };
  const read: DaemonCodexOpeningReader = async (chat, tab, stored) => {
    const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored).data;
    const model = intent?.model.selectedModelId?.trim();
    const { projectId: workspaceId, worktreeId, chatId } = chat;
    const scope = { workspaceId, worktreeId, chatId };
    if (
      !intent ||
      !model ||
      tab.kind === 'file' ||
      tab.sdkSessionId === undefined ||
      daemonTurnSurfaceOf(scope) !== 'worktree'
    )
      return undefined;
    const { cwdRootId } = intent;
    const { approvalMode, planMode } = await daemonTurnRunMode(
      {
        intent,
        ...(options.approvalDefault && {
          approvalDefault: options.approvalDefault,
        }),
      },
      tab,
      {},
      scope,
    );
    const asksNothing =
      approvalMode === 'full-access' &&
      !planMode &&
      (await asksNothingNow(chat, tab));
    const composed = await options.setup?.instructions({
      harness: 'codex',
      scope,
      cwdRootId,
      model,
      planMode,
      resumed: true,
      savedGlobalInstructions: tab.globalInstructionsSnapshot ?? null,
      startedByPerson: false,
      ...(tab.selectedRepoId !== undefined && {
        selectedRepoId: tab.selectedRepoId,
      }),
    });
    if (options.setup && !composed) return undefined;
    const cowork = isCoworkRoot(workspaceId, cwdRootId);
    const delegation =
      cowork || isOllamaModel(model)
        ? null
        : await parentDelegation(
            options.approvals,
            'codex',
            scope,
            approvalMode,
            tab,
          );
    const codex = await codexSubagentSettings(
      {
        executionHarness: 'codex',
        surface: 'worktree',
        delegation,
        workspaceId,
        cowork,
      },
      options.readPreferences,
    );
    return codexOpeningDigest(
      {
        instructions: {
          systemPromptAppend: composed?.systemPromptAppend ?? null,
          globalInstructionsBlock: composed?.globalInstructionsBlock ?? null,
          globalInstructionsSnapshot: null,
        },
        codex,
        delegation,
      },
      {
        account: (await options.readCodexSignIn?.(workspaceId)) ?? null,
        asksNothing,
      },
    );
  };
  return (...asked) => read(...asked).catch(() => undefined);
}
