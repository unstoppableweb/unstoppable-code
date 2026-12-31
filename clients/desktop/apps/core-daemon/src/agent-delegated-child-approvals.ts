import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  DelegationApprovalDisplay,
  DelegationApprovalSession,
} from '@canopy/desktop-shared/node/delegation/native-policy';
import type {
  ApprovalCheck,
  ApprovalMode,
} from '@canopy/protocol/approval-policy';
import {
  CORE_APPROVAL_PENDING_TEXT_MAX,
  type CoreApprovalPendingPresentation,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE,
  DAEMON_CLAUDE_TURN_STARTER_UNKNOWN,
} from './agent-claude-bot-tools';
import {
  hidingSettingsValues,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import {
  chatTurnApprovalOwner,
  createDaemonChatTurnApprovalSession,
  DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
  DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN,
  shownCard,
  type DaemonChatTurnApprovalSession,
} from './agent-claude-turn-approvals';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import { type DaemonTurnStarter, mayUseChatTools } from './chat-turn-starter';
import type { DelegateCallKind, ProjectToolCall } from './project-turn-tools';
import {
  daemonChildApprovalMode,
  type DaemonChildHarness,
} from './delegated-child-policy';

export interface DaemonChildApprovalOptions {
  readonly port: DaemonChatTurnApprovalPort;
  readonly dataRoot: string;
  readonly turnRunId: string;
  readonly scope: WorkerAgentTurnScope;
  readonly harness: DaemonChildHarness;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly storedMode: () => Promise<unknown>;
  readonly runningMode: () => unknown;
  readonly starter: () => Promise<DaemonTurnStarter>;
  readonly revisionKey: () => string | null;
  readonly givenRoots?: readonly string[];
  readonly awaitingUser?: () => void;
  readonly asksInAuto?: boolean;
  readonly hide?: DaemonSecretHiding;
  readonly limit?: (
    mode: ApprovalMode,
    call: ProjectToolCall,
    kind: DelegateCallKind,
  ) => Promise<string | null>;
}

export interface DaemonChildApprovals extends DelegationApprovalSession {
  check(
    check: ApprovalCheck,
    display: DelegationApprovalDisplay,
  ): Promise<{
    readonly decision: 'allow' | 'deny';
    readonly stopTurn?: boolean;
    readonly unhidden?: string;
  }>;
  mode(): ApprovalMode;
  evaluate(check: ApprovalCheck): Promise<'allow' | 'deny' | 'prompt'>;
  policyContextKey(): string;
  dispose(): void;
}

export const DAEMON_DELEGATE_INPUT_UNHIDDEN =
  "Saved secrets couldn't be hidden in what this tool would get, so it isn't shown.";

export function delegateToolDetails(
  hide: DaemonSecretHiding | undefined,
  toolName: string,
  input: unknown,
): Extract<DelegationApprovalDisplay['details'], { kind: 'tool' }> {
  const text = JSON.stringify(input ?? null);
  const shown = hide ? hide(text)?.value : text;
  return {
    kind: 'tool',
    toolName,
    ...(typeof shown === 'string'
      ? { inputSummary: shown.slice(0, CORE_APPROVAL_PENDING_TEXT_MAX) }
      : { reason: DAEMON_DELEGATE_INPUT_UNHIDDEN }),
  };
}

const READ_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob']);

const TASK_OUTPUT = 'Read task output';

function toolCallOf(check: ApprovalCheck): ProjectToolCall {
  switch (check.kind) {
    case 'command':
      return { toolName: 'Bash', toolInput: { command: check.command } };
    case 'file-write':
      return { toolName: 'Write', toolInput: { file_path: check.path } };
    case 'mcp':
      return {
        toolName: `mcp__${check.server}__${check.tool}`,
        toolInput: {},
      };
    case 'tool':
      return { toolName: check.toolName, toolInput: {} };
    default:
      return { toolName: 'Request', toolInput: { kind: check.kind } };
  }
}

function namedPath(summary: string | undefined): string | undefined {
  if (summary === undefined) return undefined;
  let input: unknown;
  try {
    input = JSON.parse(summary);
  } catch {
    return undefined;
  }
  const file: unknown =
    Reflect.get(Object(input), 'file_path') ??
    Reflect.get(Object(input), 'path');
  return typeof file === 'string' ? file : undefined;
}

function inside(root: string, file: string): string | undefined {
  const path = relative(root, file);
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
    ? undefined
    : path || '.';
}

function shownRead(
  cwd: string,
  check: Extract<ApprovalCheck, { kind: 'tool' }>,
  display: DelegationApprovalDisplay,
  givenRoots: readonly string[],
): {
  readonly check: ApprovalCheck;
  readonly display: DelegationApprovalDisplay;
} {
  const { details } = display;
  const file = resolve(
    cwd,
    namedPath(details.kind === 'tool' ? details.inputSummary : undefined) ??
      cwd,
  );
  const shown = inside(cwd, file);
  return shown === undefined
    ? {
        check: { kind: 'tool', toolName: TASK_OUTPUT },
        display: {
          ...display,
          details: {
            kind: 'tool',
            toolName: check.toolName,
            reason: givenRoots.some((root) => inside(root, file) !== undefined)
              ? 'A file of a plugin or skill this delegate was given.'
              : 'The output of a command this delegate runs.',
          },
        },
      }
    : {
        check: { ...check, readPath: file },
        display: {
          ...display,
          details: {
            kind: 'tool',
            toolName: check.toolName,
            displayPath: shown,
          },
        },
      };
}

export interface DelegatePersonCard {
  readonly title: string;
  readonly description?: string;
  readonly details: CoreApprovalPendingPresentation['details'];
  readonly toolUseId?: string;
  readonly subagentId?: string;
  readonly signal?: AbortSignal;
  readonly onAwaitingUser?: () => void;
}

export async function askPersonForDelegate(
  {
    port,
    turnRunId,
    scope,
    harness,
    signal: turnSignal,
    starter,
    hide,
  }: Pick<
    DaemonChildApprovalOptions,
    'port' | 'turnRunId' | 'scope' | 'harness' | 'signal' | 'starter' | 'hide'
  >,
  {
    signal: ownSignal,
    onAwaitingUser,
    title,
    description,
    details,
    ...card
  }: DelegatePersonCard,
): Promise<boolean> {
  const signal = ownSignal
    ? AbortSignal.any([turnSignal, ownSignal])
    : turnSignal;
  const ordinary = async (): Promise<boolean> =>
    !signal.aborted &&
    mayUseChatTools(
      await starter().catch((): DaemonTurnStarter => 'unknown'),
    ) &&
    !signal.aborted;
  if (!(await ordinary())) return false;
  const { workspaceId: projectId, worktreeId, chatId } = scope;
  const chat = { projectId, worktreeId, chatId };
  const shown = shownCard(
    await hidingSettingsValues(port, chat, signal, hide),
    {
      title,
      ...(description !== undefined && { description }),
      details,
    },
  );
  if (!shown) return false;
  onAwaitingUser?.();
  const answer = await port
    .open(
      {
        requestId: randomUUID(),
        sessionKey: chatTurnApprovalOwner({ kind: 'chatTurn', turnRunId }),
        timeoutMs: port.promptMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
        delivery: 'wait',
        presentation: {
          surface: 'chat',
          provider: harness,
          ...card,
          ...shown,
          ...chat,
        },
      },
      signal,
    )
    .catch(() => undefined);
  return (
    answer?.state === 'allowed' && answer.by === 'client' && (await ordinary())
  );
}

export function withAskedServers(
  approval: DaemonChildApprovals,
  servers: ReadonlySet<string>,
  person: (card: DelegatePersonCard) => Promise<boolean>,
): DaemonChildApprovals {
  if (servers.size === 0) return approval;
  return {
    ...approval,
    check: async (check, display) => {
      if (check.kind !== 'mcp' || !servers.has(check.server))
        return approval.check(check, display);
      const { title, toolUseId, signal, onAwaitingUser } = display;
      const { server, tool } = check;
      const allowed =
        (await approval.evaluate(check)) !== 'deny' &&
        (await person({
          title,
          details: { kind: 'mcp', server, tool },
          ...(toolUseId !== undefined && { toolUseId }),
          ...(signal && { signal }),
          ...(onAwaitingUser && { onAwaitingUser }),
        })) &&
        (await approval.evaluate(check)) !== 'deny';
      return { decision: allowed ? 'allow' : 'deny' };
    },
  };
}

export async function openDaemonChildApprovals(
  options: DaemonChildApprovalOptions,
): Promise<DaemonChildApprovals> {
  const { port, dataRoot, scope, cwd, signal, hide } = options;
  const { workspaceId, worktreeId, chatId } = scope;
  let stored: unknown;
  const refreshMode = async (): Promise<void> => {
    stored = await options.storedMode().catch(() => undefined);
  };
  await refreshMode();
  const mode = (): ApprovalMode =>
    daemonChildApprovalMode(stored, options.runningMode());

  const open = (decides: () => ApprovalMode): DaemonChatTurnApprovalSession =>
    createDaemonChatTurnApprovalSession({
      port,
      turn: () => ({ turnRunId: options.turnRunId, signal }),
      projectId: workspaceId,
      worktreeId,
      chatId,
      workspaceRoot: cwd,
      provider: options.harness,
      policy: daemonTurnApprovalPolicy({
        dataRoot,
        workspaceId,
        cwd,
        mode: decides,
      }),
      sessionRules: [],
      ...(hide && { hide }),
    });
  const reads = open(() => (mode() === 'full-access' ? 'full-access' : 'ask'));
  const session = options.asksInAuto ? reads : open(mode);

  const refusal = async (): Promise<string | null> => {
    const starter = await options
      .starter()
      .catch((): DaemonTurnStarter => 'unknown');
    if (mayUseChatTools(starter)) return null;
    return starter === 'bot'
      ? DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE
      : DAEMON_CLAUDE_TURN_STARTER_UNKNOWN;
  };

  const limited = async (
    call: ProjectToolCall,
    kind: DelegateCallKind,
  ): Promise<string | null> =>
    options.limit
      ? options
          .limit(mode(), { cwd, ...call }, kind)
          .catch(() => DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE)
      : null;

  let seen = options.revisionKey();
  let epoch = 0;
  let asking = 0;
  const policyContextKey = (): string => {
    const now = options.revisionKey();
    if (asking === 0 && now !== seen) {
      epoch += 1;
      seen = now;
    }
    return JSON.stringify([mode(), epoch]);
  };

  return {
    mode,
    check: async (check, display) => {
      policyContextKey();
      asking += 1;
      try {
        await refreshMode();
        const call = toolCallOf(check);
        if (
          signal.aborted ||
          (await refusal()) !== null ||
          (await limited(call, 'other')) !== null
        )
          return { decision: 'deny' };
        const read = check.kind === 'tool' && READ_TOOLS.has(check.toolName);
        const shown = read
          ? shownRead(cwd, check, display, options.givenRoots ?? [])
          : { check, display };
        const outcome = await (read ? reads : session).check(shown.check, {
          ...shown.display,
          ...(options.awaitingUser && {
            onAwaitingUser: options.awaitingUser,
          }),
        });
        if (outcome.decision !== 'allow')
          return {
            decision: 'deny',
            ...(outcome.stopTurn === true && { stopTurn: true }),
            ...(outcome.message === DAEMON_CHAT_TURN_APPROVAL_UNHIDDEN && {
              unhidden: outcome.message,
            }),
          };
        await refreshMode();
        const denied = (await refusal()) ?? (await limited(call, 'other'));
        return { decision: denied === null ? 'allow' : 'deny' };
      } finally {
        asking -= 1;
        if (asking === 0) seen = options.revisionKey();
      }
    },
    evaluate: async (check) => {
      await refreshMode();
      if (signal.aborted || (await refusal()) !== null) return 'deny';
      return session.evaluate(check);
    },
    setMode: () => undefined,
    policyContextKey,
    fileWriteNarrowingInFlight: () => false,
    botModeToolRefusal: async (toolName, toolInput, toolUseId) => {
      await refreshMode();
      return (
        (await refusal()) ??
        limited({ toolName, toolInput, toolUseId }, 'web_or_canopy')
      );
    },
    dispose: () => {
      session.dispose();
      if (reads !== session) reads.dispose();
    },
  };
}
