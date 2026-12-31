import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { worktreeRowFor } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  PIPELINE_GRANTS,
  type CanopyInstructionDefinitionMap,
  type CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  type CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
  type PIPELINE_DEFINITION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import {
  mayUseChatTools,
  startsAsTyped,
  type DaemonTurnStarter,
} from './chat-turn-starter';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import type { DaemonAgentWorkflowHiddenReader } from './agent-workflow-visibility';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  limitedToolOperations,
  type DaemonToolTurn,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import type { DaemonFollowUpBotsReader } from './project-turn-tools';

type OperationRow = Readonly<Record<string, readonly string[]>>;

const PIPELINE_YAML_ROW: OperationRow = {
  'core.pipeline.definition.get': [PIPELINE_GRANTS.read],
};
const WATCHER_ROW: OperationRow = {
  'core.initiatedWork.watcher.list': [CORE_INITIATED_WORK_WATCHER_GRANTS.read],
  'core.initiatedWork.watcher.create': [
    CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  ],
  'core.initiatedWork.watcher.delete': [
    CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  ],
};

export const DAEMON_OWNED_TOOL_STARTER_REFUSED =
  "This tool runs only in turns a person's own chat started, and that isn't certain for this turn. Nothing was done.";

export interface DaemonOwnedToolPorts {
  readonly dispatcher: () => CanopyDispatcher;
  readonly turnStarter: DaemonTurnStarterReader;
  readonly followUpBots?: DaemonFollowUpBotsReader;
  readonly workflowHidden: DaemonAgentWorkflowHiddenReader;
}

const OWNED_TOOL_KEYS = [
  'read_pipeline_yaml',
  'watch_command',
  'schedule_wakeup',
  'watch_github_items',
  'setup_watchers',
  'search_watchers',
  'delete_watchers',
] as const;

export function daemonOwnedToolKeys({
  projectId,
  worktreeId,
}: Pick<
  DaemonTurnToolSession,
  'projectId' | 'worktreeId'
>): readonly (typeof OWNED_TOOL_KEYS)[number][] {
  return isDaemonWorktreeScope({ workspaceId: projectId, worktreeId })
    ? OWNED_TOOL_KEYS
    : [];
}

const startsUnlimited = (starter: DaemonTurnStarter): boolean =>
  mayUseChatTools(starter) || startsAsTyped(starter);

function repoIdOf({
  projectId,
  worktreeId,
  cwdRootId,
}: DaemonTurnToolSession): string | undefined {
  if (cwdRootId === projectId || cwdRootId === WORKSPACE_ROOT_REPO_ID)
    return undefined;
  return cwdRootId === COWORK_WORKSPACE_FILE_ROOT_ID &&
    worktreeRowFor(projectId, worktreeId) === undefined
    ? undefined
    : cwdRootId;
}

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

type OwnedPipelines = Pick<
  CanopyDispatcher<
    typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
    CanopyInstructionDefinitionMap
  >,
  'query' | 'instruction'
>;
type OwnedWatchers = Pick<
  CanopyDispatcher<
    typeof CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
    typeof CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS
  >,
  'query' | 'instruction'
>;

function asDesktopPeer(target: () => OwnedWatchers): () => OwnedWatchers {
  const identity = { dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL };
  return () => ({
    query: (name, params, options) =>
      target().query(name, params, {
        ...options,
        caller: { ...options.caller, ...identity },
      }),
    instruction: (name, params, options) =>
      target().instruction(name, params, {
        ...options,
        caller: { ...options.caller, ...identity },
      }),
  });
}

export interface DaemonOwnedToolTurnGate {
  repoId(): string | undefined;
  inTurn(signal?: AbortSignal): AbortSignal;
  followUpBots(): Promise<BotModeOrigins | undefined>;
  workflowHidden(definitionId: string): Promise<boolean>;
}

export interface DaemonOwnedToolAccess {
  readonly pipelines: OwnedPipelines;
  readonly watchers: OwnedWatchers;
  gate(session: DaemonTurnToolSession): DaemonOwnedToolTurnGate;
}

export function createDaemonOwnedToolAccess(
  ports: DaemonOwnedToolPorts,
): DaemonOwnedToolAccess {
  return {
    pipelines: limitedToolOperations<
      typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      CanopyInstructionDefinitionMap
    >(PIPELINE_YAML_ROW, ports.dispatcher),
    watchers: limitedToolOperations<
      typeof CORE_INITIATED_WORK_WATCHER_QUERY_DEFINITIONS,
      typeof CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS
    >(WATCHER_ROW, asDesktopPeer(ports.dispatcher)),
    gate: (session) => {
      const { projectId, worktreeId, chatId } = session;
      const running = (): DaemonToolTurn => {
        const turn = session.active() ? session.turn?.() : undefined;
        if (!turn || turn.signal.aborted)
          throw refused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
        return turn;
      };
      return {
        repoId: () => repoIdOf(session),
        inTurn: (signal) => {
          const turn = running();
          return signal ? AbortSignal.any([turn.signal, signal]) : turn.signal;
        },
        followUpBots: async () => {
          const { messageId } = running();
          const scope = { workspaceId: projectId, worktreeId, chatId };
          const messages = session.workMessages?.();
          const bots =
            messages && ports.followUpBots
              ? await ports
                  .followUpBots(scope, messages)
                  .catch((): 'unread' => 'unread')
              : startsUnlimited(await ports.turnStarter(scope, messageId))
                ? undefined
                : 'unread';
          if (running().messageId !== messageId)
            throw refused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
          if (bots === 'unread')
            throw refused(DAEMON_OWNED_TOOL_STARTER_REFUSED);
          return bots;
        },
        workflowHidden: async (definitionId) => {
          running();
          const hidden = await ports.workflowHidden(projectId, definitionId);
          running();
          return hidden;
        },
      };
    },
  };
}
