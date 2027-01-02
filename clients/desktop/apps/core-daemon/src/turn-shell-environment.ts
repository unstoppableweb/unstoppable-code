import {
  askableShellVariables,
  OWNER_SHELL_VARIABLES_OUTDATED,
  pickShellVariables,
  TURN_SHELL_VARIABLES,
  type AgentHostRequestBroker,
} from '@canopy/core-runtime/node/agent/host-requests';
import { CLAUDE_WORKER_NETWORK_ENV } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import type { ClaudeWorkerNetworkEnvironment } from '@canopy/core-runtime/node/agent/claude-worker-runner';
import {
  appChatSurfaceOf,
  runsBotAgentInWorker,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type {
  WorkerAgentTurnScope,
  WorkerAgentTurnShellVariables,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonHomeMcpNames } from './agent-claude-home-mcp';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import type {
  DaemonTurnCapabilities,
  DaemonTurnCapabilityParams,
} from './agent-turn-capabilities';
import {
  claudeProjectEnvironment,
  placeOfVariable,
  sourceShellWouldReplace,
  turnSourceUnread,
  type DaemonTurnEnvironmentReader,
} from './agent-turn-environment';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { daemonTurnPrompt } from './chat-turn-prompt-facts';
import { isCoworkRoot } from './chat-turn-instructions';
import type {
  createDaemonOwnScheduleReader,
  createDaemonTurnStartedByReader,
} from './chat-turn-starter';
import { appendLoopbackNoProxy } from './loopback-no-proxy';
import type { NoAppAnswerer } from './no-app-answers';

export const TURN_SHELL_LIMIT_MS = 10_000;

const NOT_SENT = "This message wasn't sent, because";
export const TURN_RESUME_LOST =
  "This turn wasn't resumed, because the message it continues is no longer in this chat. Send your message again.";
export const TURN_SHELL_UNANSWERED = `${NOT_SENT} the app didn't pass on your shell's settings, such as your AWS profile. Send it again.`;
export const TURN_SHELL_NO_APP = `${NOT_SENT} the app isn't open, so your shell's settings, such as your AWS profile, couldn't be read. Open it, then send your message again.`;
export const TURN_SHELL_OUTDATED = `${NOT_SENT} this version of the app can't pass on your shell's settings. Update the app, then send it again.`;

export const TURN_SHELL_SERVICE_UNCHECKED = `${NOT_SENT} the background service couldn't check which shell settings it may use. Send it again.`;
export const TURN_SHELL_SERVICE_UNUSABLE = `${NOT_SENT} a value in the background service's environment can't be passed on. It is too long or has a character that isn't allowed. Fix it, restart the service, then send your message again.`;

export const turnShellUnusable = (names: readonly string[]): string =>
  `${NOT_SENT} your shell's ${names.join(', ')} can't be passed on. A value is too long or has a character that isn't allowed. Fix it, restart the app, then send your message again.`;

export const turnChatUnread = (appName: string): string =>
  `${NOT_SENT} ${appName} couldn't read this chat. Send it again.`;

export type DaemonTurnShellAnswer =
  | WorkerAgentTurnShellVariables
  | 'no_app'
  | 'outdated'
  | 'failed'
  | 'service_unchecked'
  | 'service_unusable';

export interface DaemonTurnShellTurn {
  readonly turnRunId: string;
  readonly scheduled: boolean;
}

export type DaemonTurnShellAsk = (
  scope: WorkerAgentTurnScope,
  mcpServerNames: readonly string[],
  signal: AbortSignal,
  turn?: DaemonTurnShellTurn,
) => Promise<DaemonTurnShellAnswer>;

export async function raiseDaemonTurnShellVariables(
  broker: Pick<AgentHostRequestBroker, 'ownerSubscribed' | 'raise'>,
  { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
  mcpServerNames: readonly string[],
  signal: AbortSignal,
): Promise<DaemonTurnShellAnswer> {
  if (!broker.ownerSubscribed()) return 'no_app';
  try {
    const result = await broker.raise(
      {
        kind: 'owner.turn.shellVariables',
        projectId,
        worktreeId,
        chatId,
        ...(mcpServerNames.length > 0 && {
          mcpServerNames: [...mcpServerNames],
        }),
      },
      signal,
      { deadlineMs: TURN_SHELL_LIMIT_MS },
    );
    if (result.status === 'turn.shellVariables') return result.shellVariables;
    return result.status === 'failure' &&
      result.message === OWNER_SHELL_VARIABLES_OUTDATED
      ? 'outdated'
      : 'failed';
  } catch {
    return broker.ownerSubscribed() ? 'failed' : 'no_app';
  }
}

export async function readServiceTurnShell(
  noApp: Pick<NoAppAnswerer, 'shell'>,
  mcpVariableNames: readonly string[],
  signal: AbortSignal,
): Promise<DaemonTurnShellAnswer> {
  const answer = await noApp.shell({ mcpVariableNames }, signal);
  if (answer.kind === 'settings') return answer.settings;
  if (answer.kind === 'absent')
    return { variables: {}, forMcpServers: {}, unusable: [] };
  switch (answer.code) {
    case 'shell_only_in_app':
      return 'no_app';
    case 'shell_unusable':
      return 'service_unusable';
    default:
      return 'service_unchecked';
  }
}

export function createHelperNetworkEnvironment(
  ask: DaemonTurnShellAsk,
): ClaudeWorkerNetworkEnvironment {
  return async ({ projectId, worktreeId, chatId }, signal) => {
    const answer = await ask(
      { workspaceId: projectId, worktreeId, chatId },
      [],
      signal,
    );
    if (answer === 'outdated') return {};
    if (
      typeof answer === 'string' ||
      answer.unusable.some((name) => CLAUDE_WORKER_NETWORK_ENV.includes(name))
    )
      throw new Error("The app didn't pass on its network settings.");
    return answer.variables;
  };
}

const REFUSALS = {
  no_app: TURN_SHELL_NO_APP,
  outdated: TURN_SHELL_OUTDATED,
  failed: TURN_SHELL_UNANSWERED,
  service_unchecked: TURN_SHELL_SERVICE_UNCHECKED,
  service_unusable: TURN_SHELL_SERVICE_UNUSABLE,
} as const;

type GivenShellVariables = Pick<
  WorkerAgentTurnShellVariables,
  'variables' | 'forMcpServers'
> & {
  readonly forOwnServers?: Readonly<Record<string, string>>;
};

export interface DaemonTurnShell {
  prepare(
    params: DaemonTurnCapabilityParams,
    signal: AbortSignal,
  ): Promise<void>;
  of(turnRunId: string): GivenShellVariables | undefined;
  forget(turnRunId: string): void;
}

export interface DaemonTurnShellOptions {
  readonly ask: DaemonTurnShellAsk;
  readonly startedBy: ReturnType<typeof createDaemonTurnStartedByReader>;
  readonly ownSchedule?: ReturnType<typeof createDaemonOwnScheduleReader>;
  readonly appName: string;
  readonly brandEnvPrefixes: readonly string[];
  readonly windows: boolean;
  readonly readOwn: DaemonTurnEnvironmentReader;
  readonly mcpServerNames?: DaemonHomeMcpNames;
  readonly limitMs?: number;
}

function hasShellInApp({
  scope,
  providerId,
  launch,
}: DaemonTurnCapabilityParams): boolean {
  if (providerId !== 'claude') return false;
  const surface = appChatSurfaceOf(scope);
  return isBotProjectId(scope.workspaceId)
    ? surface === 'app_advisor' &&
        runsBotAgentInWorker({
          executionHarness: providerId,
          model: launch?.model.selectedModelId,
        })
    : surface === null;
}

export function createDaemonTurnShell(
  options: DaemonTurnShellOptions,
): DaemonTurnShell {
  const { windows, limitMs = TURN_SHELL_LIMIT_MS } = options;
  const held = new Map<string, GivenShellVariables | undefined>();

  const answered = async (
    scope: WorkerAgentTurnScope,
    names: readonly string[],
    signal: AbortSignal,
    turn: DaemonTurnShellTurn,
  ): Promise<DaemonTurnShellAnswer> => {
    const late = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<'failed'>((resolve) => {
      timer = setTimeout(() => {
        late.abort();
        resolve('failed');
      }, limitMs);
    });
    try {
      return await Promise.race([
        options
          .ask(scope, names, AbortSignal.any([signal, late.signal]), turn)
          .catch(() => 'failed' as const),
        limit,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const refuseUnlessOwnWins = async (
    params: DaemonTurnCapabilityParams,
    { given, unusable }: Readonly<Record<'given' | 'unusable', string[]>>,
    signal: AbortSignal,
  ): Promise<void> => {
    if (given.length === 0 && unusable.length === 0) return;
    const own = await options.readOwn(params, signal);
    const replaced = sourceShellWouldReplace(given, own.unread ?? [], windows);
    if (replaced !== undefined)
      throw new AgentTurnNotStartedError(turnSourceUnread(replaced));
    const taken = new Set(
      Object.keys(claudeProjectEnvironment(own, windows)).map((name) =>
        placeOfVariable(name, windows),
      ),
    );
    const left = unusable.filter(
      (name) => !taken.has(placeOfVariable(name, windows)),
    );
    if (left.length > 0)
      throw new AgentTurnNotStartedError(turnShellUnusable(left));
  };

  return {
    prepare: async (params, signal) => {
      const { scope, turnRunId, launch } = params;
      const { ownSchedule } = options;
      const byOther = daemonTurnPrompt(turnRunId)?.startedByOther === true;
      if (
        !launch ||
        !hasShellInApp(params) ||
        isDaemonScopedRun(turnRunId) ||
        (byOther && !ownSchedule)
      )
        return;
      const { messageId } = launch.prompt;
      held.set(turnRunId, held.get(turnRunId));
      const by = byOther ? 'other' : await options.startedBy(scope, messageId);
      const scheduled =
        by === 'other' &&
        (await ownSchedule?.(scope, messageId).catch(() => false)) === true;
      signal.throwIfAborted();
      if (by === 'unread')
        throw new AgentTurnNotStartedError(turnChatUnread(options.appName));
      if (by === 'resume_lost')
        throw new AgentTurnNotStartedError(TURN_RESUME_LOST);
      if ((by === 'other' && !scheduled) || !held.has(turnRunId)) return;
      const startsWithoutThem =
        scheduled && !isCoworkRoot(scope.workspaceId, launch.cwdRootId);
      held.set(turnRunId, undefined);
      const named = scheduled
        ? await Promise.resolve(options.mcpServerNames?.(params, true)).catch(
            () => [],
          )
        : await options.mcpServerNames?.(params);
      const names = askableShellVariables(
        (named ?? []).filter(
          (name) => !scheduled || !TURN_SHELL_VARIABLES.includes(name),
        ),
        options.brandEnvPrefixes,
      );
      const answer = await answered(scope, names, signal, {
        turnRunId,
        scheduled,
      });
      signal.throwIfAborted();
      if (typeof answer === 'string') {
        if (startsWithoutThem) return;
        throw new AgentTurnNotStartedError(REFUSALS[answer]);
      }
      const listed = pickShellVariables(
        answer.variables,
        TURN_SHELL_VARIABLES,
        windows,
      );
      const forMcpServers = pickShellVariables(
        answer.forMcpServers,
        names,
        windows,
      ).picked;
      const usable = refuseUnlessOwnWins(
        params,
        {
          given: Object.keys({ ...listed.picked, ...forMcpServers }),
          unusable: TURN_SHELL_VARIABLES.filter(
            (name) =>
              listed.unusable.includes(name) || answer.unusable.includes(name),
          ),
        },
        signal,
      ).then(
        () => true,
        (error: unknown) => {
          if (startsWithoutThem && error instanceof AgentTurnNotStartedError)
            return false;
          throw error;
        },
      );
      if (!(await usable)) return;
      signal.throwIfAborted();
      for (const name of Object.keys(forMcpServers))
        if (name.toUpperCase() === 'NO_PROXY')
          forMcpServers[name] = appendLoopbackNoProxy(forMcpServers[name]);
      if (held.has(turnRunId))
        held.set(turnRunId, {
          variables: listed.picked,
          ...(scheduled
            ? { forMcpServers: {}, forOwnServers: forMcpServers }
            : { forMcpServers }),
        });
    },
    of: (turnRunId) => held.get(turnRunId),
    forget: (turnRunId) => void held.delete(turnRunId),
  };
}

export function withTurnShell(
  capabilities: Pick<DaemonTurnCapabilities, 'prepare' | 'forget'>,
  shell: Pick<DaemonTurnShell, 'prepare' | 'forget'>,
): Pick<DaemonTurnCapabilities, 'prepare' | 'forget'> {
  return {
    prepare: async (params, signal, picks) => {
      const asked = shell.prepare(params, signal);
      void asked.catch(() => undefined);
      await capabilities.prepare(params, signal, picks);
      await asked;
    },
    forget: (turnRunId) => {
      capabilities.forget(turnRunId);
      shell.forget(turnRunId);
    },
  };
}
