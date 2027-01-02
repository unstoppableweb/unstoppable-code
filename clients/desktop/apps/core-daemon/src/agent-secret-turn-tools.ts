import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import type { ChatSecretPresenceScope } from '@canopy/core-runtime/node/agent/secrets';
import type { CanopyToolHostFamilies } from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  AgentSecretToolError,
  agentSecretUseDenied,
  agentSecretUsePrompt,
  executeCanopySecretTool,
  SecretToolUnavailableError,
  type CanopySecretToolRuntime,
} from '@canopy/execution-engine/node/canopy-tools/secret-tools';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  WorkerAgentSecretsInputSchema,
  WorkerAgentSecretsRequestSchema,
  type CanopyJsonValue,
  type WorkerAgentSecretsAnswer,
  type WorkerAgentSecretUse,
} from '@canopy/protocol/canopy-core';
import {
  secretChatKey,
  type DaemonSecretApp,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import type { DaemonChatTurnApprovalSession } from './agent-claude-turn-approvals';
import {
  hasJoinedWithoutSecrets,
  runsWithoutSecrets,
} from './chat-turn-prompt-facts';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  type DaemonToolTurn,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';

const isScoped = (turnRunId: string | undefined): boolean =>
  turnRunId !== undefined && isDaemonScopedRun(turnRunId);

const FORM_WAIT_MS = 60 * 60_000;
const USE_WAIT_MS = 15 * 60_000;

const NO_APP =
  "The app isn't open, so secrets can't be used now. Continue without them, or try again when the app is open.";
const ONLY_IN_A_PERSONS_TURN =
  'Secrets can only be used in a turn that a person started. Continue without them.';
const SENT_WITHOUT_SECRETS =
  'This message was sent with Run now while other work was still running, so secrets are off for this turn. Continue without them.';
const NO_SECRETS_FILE =
  "A paired browser started this turn, so it can't write secrets to a file. Continue without one.";
const NOT_GUARDED =
  "The app hasn't confirmed which secrets to hide, so none can be used now. Try again in a moment.";

export function createDaemonSecretApp(
  broker: Pick<
    AgentHostRequestBroker,
    | 'ownerSubscribed'
    | 'onOwnerLost'
    | 'raise'
    | 'ownerKnowsCodexSecrets'
    | 'ownerKnowsCodexAmbient'
    | 'ownerKnowsAcpSecrets'
    | 'ownerKnowsCopilotSecrets'
  >,
): DaemonSecretApp {
  return {
    supportsCodex: () =>
      broker.ownerSubscribed() ? broker.ownerKnowsCodexSecrets() : undefined,
    supportsCodexAmbient: () =>
      broker.ownerSubscribed() ? broker.ownerKnowsCodexAmbient() : undefined,
    supportsAcp: () =>
      broker.ownerSubscribed() ? broker.ownerKnowsAcpSecrets() : undefined,
    supportsCopilot: () =>
      broker.ownerSubscribed() ? broker.ownerKnowsCopilotSecrets() : undefined,
    onLost: (listener) => broker.onOwnerLost(listener),
    call: async (scope, call, signal, deadlineMs) => {
      if (!broker.ownerSubscribed()) throw new AgentSecretToolError(NO_APP);
      if (
        'provider' in call &&
        call.provider !== undefined &&
        !(call.provider === 'copilot'
          ? broker.ownerKnowsCopilotSecrets()
          : call.provider === 'cursor' || call.provider === 'opencode'
            ? broker.ownerKnowsAcpSecrets()
            : broker.ownerKnowsCodexSecrets())
      )
        throw new AgentSecretToolError(
          'Update the app to use secrets in this chat.',
        );
      const request = WorkerAgentSecretsRequestSchema.safeParse({
        kind: 'owner.agentSecrets',
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        call,
      });
      if (!request.success) throw new SecretToolUnavailableError();
      const lost = new AbortController();
      const unsubscribe = broker.onOwnerLost(() => lost.abort());
      try {
        const result = await broker.raise(
          request.data,
          AbortSignal.any([signal, lost.signal]),
          { deadlineMs, waitsLong: true },
        );
        if (result.status === 'agentSecrets.answered') return result.answer;
        throw new SecretToolUnavailableError();
      } catch (error) {
        if (signal.aborted)
          throw new AgentSecretToolError('The call was stopped before it ran.');
        if (lost.signal.aborted)
          throw new AgentSecretToolError(
            "The app closed before it answered, so it isn't known whether this ran.",
          );
        throw error;
      } finally {
        unsubscribe();
      }
    },
  };
}

interface LiveTurnSession {
  approvals?: {
    readonly session: Pick<DaemonChatTurnApprovalSession, 'check'>;
    readonly mode: () => ApprovalMode;
    readonly agentName?: string;
  };
  stop?: () => void;
}

const liveSessions = new Map<string, LiveTurnSession>();

function note<Field extends keyof LiveTurnSession>(
  chat: ChatSecretPresenceScope,
  field: Field,
  value: NonNullable<LiveTurnSession[Field]>,
): () => void {
  const key = secretChatKey(chat);
  const live = liveSessions.get(key) ?? {};
  live[field] = value;
  liveSessions.set(key, live);
  return () => {
    if (live[field] !== value) return;
    delete live[field];
    if (!live.approvals && !live.stop && liveSessions.get(key) === live)
      liveSessions.delete(key);
  };
}

export const noteDaemonSecretApprovals = (
  chat: ChatSecretPresenceScope,
  approvals: NonNullable<LiveTurnSession['approvals']>,
): (() => void) => note(chat, 'approvals', approvals);

export const noteDaemonSecretStop = (
  chat: ChatSecretPresenceScope,
  stop: () => void,
): (() => void) => note(chat, 'stop', stop);

const SECRET_KEYS = [
  'request_secrets',
  'run_with_secrets',
  'write_secrets_file',
] as const satisfies readonly CanopyToolKey[];

type SecretKey = (typeof SECRET_KEYS)[number];

export function daemonSecretToolKeys(
  platform: NodeJS.Platform = process.platform,
): readonly SecretKey[] {
  return SECRET_KEYS.filter(
    (key) => key !== 'run_with_secrets' || platform !== 'win32',
  );
}

export const turnSecretToolsOf = (
  turnRunId: string | undefined,
): Pick<DaemonTurnToolSession, 'hidesSecrets' | 'withoutSecretsFile'> => ({
  hidesSecrets: true,
  ...(isScoped(turnRunId) && { withoutSecretsFile: true as const }),
});

const askedBy = ({
  provider,
}: Pick<DaemonTurnToolSession, 'provider'>): {
  provider?: 'codex' | 'copilot' | 'cursor' | 'opencode';
} =>
  provider === 'codex' ||
  provider === 'copilot' ||
  provider === 'cursor' ||
  provider === 'opencode'
    ? { provider }
    : {};

function turnOf(session: DaemonTurnToolSession): DaemonToolTurn {
  const turn = session.active() ? session.turn?.() : undefined;
  if (!turn || turn.signal.aborted)
    throw new AgentSecretToolError(DAEMON_TURN_TOOL_BETWEEN_TURNS);
  return turn;
}

async function approve(
  chat: ChatSecretPresenceScope,
  use: WorkerAgentSecretUse,
  options: { toolUseId?: string; signal: AbortSignal },
): Promise<{ use: WorkerAgentSecretUse; byPerson: boolean }> {
  const live = liveSessions.get(secretChatKey(chat));
  if (!live?.approvals) throw new SecretToolUnavailableError();
  let asked = false;
  const outcome = await live.approvals.session.check(
    {
      kind: 'agent-secret-use',
      tool: use.tool,
      secretNames: [...use.secretNames],
    },
    {
      ...agentSecretUsePrompt(live.approvals.agentName ?? 'Claude', use),
      details: { kind: 'agent-secret-use', ...use },
      onAwaitingUser: () => {
        asked = true;
      },
      signal: options.signal,
      ...(options.toolUseId !== undefined && { toolUseId: options.toolUseId }),
    },
  );
  if (options.signal.aborted)
    throw new AgentSecretToolError('The call was stopped before it ran.');
  if (outcome.decision !== 'allow') {
    if (outcome.stopTurn && live.stop) setImmediate(live.stop);
    throw agentSecretUseDenied(outcome.message);
  }
  const fullAccess = live.approvals.mode() === 'full-access';
  if (!asked && !fullAccess) return approve(chat, use, options);
  return { use, byPerson: asked && !fullAccess };
}

export { runsWithoutSecrets };

const jsonOf = (value: unknown): CanopyJsonValue =>
  WorkerAgentSecretsInputSchema.parse(JSON.parse(JSON.stringify(value)));

function turnSecretRuntime(
  { guard, app }: DaemonTurnSecrets,
  session: DaemonTurnToolSession,
): CanopySecretToolRuntime {
  const { projectId, worktreeId, chatId } = session;
  const chat: ChatSecretPresenceScope = { projectId, worktreeId, chatId };
  const start = (
    signal: AbortSignal | undefined,
  ): { turn: DaemonToolTurn; signal: AbortSignal } => {
    const turn = turnOf(session);
    if (runsWithoutSecrets(turn.turnRunId))
      throw new AgentSecretToolError(
        hasJoinedWithoutSecrets(turn.turnRunId)
          ? SENT_WITHOUT_SECRETS
          : ONLY_IN_A_PERSONS_TURN,
      );
    if (!guard.current()) throw new AgentSecretToolError(NOT_GUARDED);
    return {
      turn,
      signal: signal ? AbortSignal.any([turn.signal, signal]) : turn.signal,
    };
  };
  const settled = (answer: WorkerAgentSecretsAnswer): unknown => {
    if (answer.outcome === 'result') return answer.result;
    if (answer.outcome === 'refused')
      throw new AgentSecretToolError(answer.message);
    throw new SecretToolUnavailableError();
  };
  const use = async (
    tool: WorkerAgentSecretUse['tool'],
    input: unknown,
    options: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<unknown> => {
    const { turn, signal } = start(options.signal);
    const request = {
      op: 'use' as const,
      ...askedBy(session),
      tool,
      root: turn.cwd,
      input: jsonOf(input),
      ...(options.toolUseId !== undefined && { toolUseId: options.toolUseId }),
    };
    const first = await app.call(chat, request, signal, USE_WAIT_MS);
    if (first.outcome !== 'approval') return settled(first);
    const approved = await approve(chat, first.use, {
      signal,
      ...(options.toolUseId !== undefined && { toolUseId: options.toolUseId }),
    });
    turnOf(session);
    return settled(
      await app.call(chat, { ...request, approved }, signal, USE_WAIT_MS),
    );
  };
  return {
    requestSecrets: async (input, options) => {
      const { signal } = start(options.signal);
      const approvals = liveSessions.get(secretChatKey(chat))?.approvals;
      if (!approvals) throw new SecretToolUnavailableError();
      return settled(
        await app.call(
          chat,
          {
            op: 'ask',
            ...askedBy(session),
            approvalMode: approvals.mode(),
            input: jsonOf(input),
            ...(options.toolUseId !== undefined && {
              toolUseId: options.toolUseId,
            }),
          },
          signal,
          FORM_WAIT_MS,
        ),
      );
    },
    runWithSecrets: (input, options) => use('RunWithSecrets', input, options),
    writeSecretsFile: async (input, options) => {
      if (session.withoutSecretsFile || isScoped(turnOf(session).turnRunId))
        throw new AgentSecretToolError(NO_SECRETS_FILE);
      return use('WriteSecretsFile', input, options);
    },
  };
}

export function addDaemonTurnSecretTools(
  secrets: DaemonTurnSecrets,
  session: DaemonTurnToolSession,
  served: Set<CanopyToolKey>,
): CanopyToolHostFamilies {
  const keys = daemonSecretToolKeys().filter(
    (key) => key !== 'write_secrets_file' || !session.withoutSecretsFile,
  );
  for (const key of keys) served.add(key);
  const runtime = turnSecretRuntime(secrets, session);
  return {
    execute: (key, rawArgs, context) => {
      const secretKey = keys.find((each) => each === key);
      return secretKey
        ? executeCanopySecretTool(secretKey, rawArgs, runtime, context)
        : undefined;
    },
  };
}
