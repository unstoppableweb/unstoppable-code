import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  guardCodexEvents,
  daemonSecretHiding,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  noteDaemonSecretStop,
  turnSecretToolsOf,
} from './agent-secret-turn-tools';
import { isOllamaModel } from './preference-model-facts';
import {
  DaemonAgentTurnRefusedError,
  type DaemonCodexTurnInputs,
} from './agent-host-in-process';
import type { DaemonCanopyToolServer } from './canopy-tool-server';
import { createDaemonAppToolGrants } from './canopy-turn-interface-tools';
import type { DaemonToolTurn } from './canopy-turn-tools';
import { isCoworkRoot } from './chat-turn-instructions';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
  type DaemonProjectTurnTools,
} from './project-turn-tools';

export function createDaemonCodexTurnToolRoutes(
  server: Pick<DaemonCanopyToolServer, 'ensureStarted' | 'turns'>,
  secrets?: DaemonTurnSecrets,
  limits?: {
    readonly turnStarter: DaemonTurnStarterReader;
    readonly checkProjectTool: DaemonProjectToolCheck;
    readonly heldToItsBots?: DaemonProjectTurnTools['heldToItsBots'];
  },
): NonNullable<DaemonCodexTurnInputs['tools']> {
  return async (
    {
      scope,
      cwdRootId,
      cwd,
      messageId,
      turnRunId,
      approvalMode,
      personal,
      model,
      stop,
    },
    signal,
    ui,
  ) => {
    await server.ensureStarted();
    const own: DaemonToolTurn = { cwd, messageId, signal };
    const turn = (): DaemonToolTurn | undefined =>
      signal.aborted ? undefined : own;
    const appToolGrants = createDaemonAppToolGrants({
      turn,
      mode: approvalMode,
    });
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const local = isOllamaModel(model);
    const backstop =
      secrets && (local || (personal && !isBotProjectId(scope.workspaceId)))
        ? guardCodexEvents(secrets, chat, cwd)
        : undefined;
    const offersSecretTools = backstop !== undefined && !local;
    if (offersSecretTools) {
      const supported = secrets?.app.supportsCodex?.();
      if (!supported)
        throw new DaemonAgentTurnRefusedError(
          supported === false
            ? 'Update the app to use secrets in this chat, then send your message again.'
            : 'Reconnect the app to use secrets in this chat, then send your message again.',
        );
    }
    const limit =
      limits &&
      (isCoworkRoot(scope.workspaceId, cwdRootId) ||
        (await limits.heldToItsBots?.(scope, messageId)) === true)
        ? projectTurnGate(
            limits.checkProjectTool,
            () => limits.turnStarter(scope, messageId),
            scope,
            messageId,
            approvalMode,
          )
        : undefined;
    const route = server.turns.register(signal, ui, {
      ...chat,
      ...(offersSecretTools && turnSecretToolsOf(turnRunId)),
      cwdRootId,
      provider: 'codex',
      loadsMoreTools: true,
      active: () => !signal.aborted,
      turn,
      appToolGrants,
      ...(limit && {
        limit,
        workMessages: (): string[] => [messageId],
      }),
    });
    const forget =
      offersSecretTools && stop ? noteDaemonSecretStop(chat, stop) : undefined;
    return {
      ...route,
      ...(backstop && {
        protection: {
          hide: daemonSecretHiding(secrets, chat, cwd),
          events: backstop,
        },
      }),
      close: () => {
        forget?.();
        route.close();
      },
      approved: appToolGrants.noteKey,
    };
  };
}
