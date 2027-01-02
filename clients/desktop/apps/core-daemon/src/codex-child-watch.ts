import type {
  CoreProviderAuthSnapshot,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkRoot } from './chat-turn-instructions';
import { noticeDaemonChatWake } from './chat-turn-wake';
import {
  codexAccountLost,
  readCodexSignedInAccount,
} from './codex-signed-in-account';
import {
  codexSubagentSettings,
  type ReadCodexSubagentPreferences,
} from './codex-subagent-settings';

type CodexChildEndReason =
  | 'account'
  | 'payer'
  | 'setting'
  | 'bot_mode'
  | 'left_running';
type CodexChildWatch = () => Promise<'account' | 'setting' | 'bot_mode' | null>;

export const DAEMON_CODEX_CHILDREN_NOTICES: Readonly<
  Record<CodexChildEndReason, string>
> = {
  account:
    'Subagents in this chat were stopped because Codex was signed out or switched to another account.',
  payer:
    'Subagents in this chat were stopped because the connection that paid for them was lost.',
  setting:
    'Subagents in this chat were stopped because Codex subagents were turned off in Settings.',
  bot_mode:
    'Subagents in this chat were stopped because this Bot may no longer work without asking.',
  left_running:
    "A subagent may still be running. Stop couldn't reach it, and other chats are using the same Codex process.",
};

export function noticeDaemonCodexChildren(
  { workspaceId, worktreeId, chatId }: WorkerAgentTurnScope,
  reason: CodexChildEndReason,
): void {
  void noticeDaemonChatWake(
    { scope: { projectId: workspaceId, worktreeId }, chatId },
    DAEMON_CODEX_CHILDREN_NOTICES[reason],
  ).catch(() => undefined);
}

export function createDaemonCodexChildWatch(ports: {
  readonly home: () => string | null;
  readonly providerAuth: () => CoreProviderAuthSnapshot;
  readonly readPreferences: ReadCodexSubagentPreferences;
  readonly botGoesOn: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
}): (
  turn: Pick<WorkerAgentTurnRunParams, 'scope' | 'launch'>,
  ownSignIn: boolean,
) => CodexChildWatch {
  const account = (): ReturnType<typeof readCodexSignedInAccount> =>
    readCodexSignedInAccount({
      home: ports.home,
      snapshot: ports.providerAuth,
    });
  return ({ scope, launch }, ownSignIn) => {
    const started = ownSignIn ? account() : undefined;
    return async () => {
      if (started && codexAccountLost(await started, await account()))
        return 'account';
      if (!launch) return null;
      if (
        isBotProjectId(scope.workspaceId) &&
        !(await ports
          .botGoesOn(scope, launch.prompt.messageId)
          .catch(() => false))
      )
        return 'bot_mode';
      const settings = await codexSubagentSettings(
        {
          executionHarness: launch.executionHarness,
          surface: launch.surface,
          delegation: null,
          workspaceId: scope.workspaceId,
          cowork: isCoworkRoot(scope.workspaceId, launch.cwdRootId),
        },
        ports.readPreferences,
      );
      return settings?.multiAgentEnabled === false ? 'setting' : null;
    };
  };
}
