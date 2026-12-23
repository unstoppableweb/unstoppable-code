import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open as openFile,
  realpath,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { fromPortableApprovalRule } from '@canopy/core-runtime/node/agent/approvals';
import type {
  ClaudeTerminalCardDecision,
  ClaudeTerminalCardPresentation,
  ClaudeTerminalOwnerPort,
  ClaudeTerminalOwnerScope,
  ClaudeTerminalRuleTarget,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { CanopyLeaseEnd } from '@canopy/core-runtime/node';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { createApprovalCanonicalizer } from '@canopy/desktop-shared/node/approvals/canonicalize';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import {
  CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT,
  isClaudePlanModeBookkeepingTool,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import {
  getCanonicalCanopyToolKey,
  isCodeGraphInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import type {
  ApprovalMode,
  ApprovalRule,
  ApprovalRuleSets,
} from '@canopy/protocol/approval-policy';
import {
  APPROVAL_CHECK_FAILED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
  safetyDeniedMessage,
  savedRuleDeniedMessage,
  userDeniedMessage,
} from '@canopy/protocol/approvals';
import {
  CORE_CLAUDE_TERMINAL_GRANT,
  CORE_TERMINAL_CLAUDE_HOOK_INSTRUCTION_DEFINITIONS,
  claudeTerminalIndirectPolicyKind,
  isClaudeTerminalDaemonHookScope,
  resolveIndirectPolicyBinding,
  type CanopyCallerDescriptor,
  type ClaudeTerminalIndirectPolicyBinding,
  type CanopyJsonValue,
  type CoreTerminalClaudeHookParams,
  type CoreTerminalClaudeHookScope,
  type CoreTerminalClaudeSessionFile,
  type CoreTerminalClaudeSessionOpenParams,
} from '@canopy/protocol/canopy-core';
import { DESKTOP_INTEGRATION_TOKEN_ENV_VAR } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import type { DaemonClaudeTerminalRuleSource } from './approvals';

/*
 * Daemon-owned interactive Claude Code terminal sessions (CAN-9905). Electron
 * main keeps the loopback listener the CLI posts its hooks to, but only
 * forwards them here (`core.terminal.claude.hook`); this module decides the
 * answer. It owns, per session:
 * - the launch: the runtime folder and its staged files, and the per-launch
 *   route token, asked of main once per launch and held in memory only until
 *   the CLI's terminal starts, when it goes into that CLI's environment and
 *   nowhere else (`launchEnvironment`). It is never written or logged. No
 *   token, no launch.
 * - tool approvals: each PreToolUse is checked against the session, project
 *   and global rules with the shared policy engine. Allow and deny resolve
 *   here; only an ask goes to main, as a card to show
 *   (`claudeTerminal.approval.card`). No answer is a deny.
 * - the turn's cancel latch and Code Graph steering latch.
 * Advisory text (Code Graph steering, the Ledger hint) is read from main and
 * left out when main does not answer. Bot modes stay main's (CAN-10155): a
 * turn they govern asks main's Bot mode gate for each tool call, and a turn
 * main cannot say is ungoverned is governed.
 *
 * Each hook the daemon answered goes back to main for its presentation
 * (`claudeTerminal.hook.observed`), in order per session. A turn-boundary
 * hook is answered once main presented it, as when main answered it itself,
 * but never later than a bound inside the CLI's own hook timeout; a tool
 * call's hooks never wait for it.
 */

/**
 * The env names a launch's CLI reads: the route token (its hook stub and MCP
 * config), and its own session key and chat id, which match a terminal
 * create to the session that owns its token.
 */
export function claudeTerminalLaunchEnvNames(): {
  readonly tokenEnvVar: string;
  readonly sessionKeyEnvVar: string;
  readonly chatIdEnvVar: string;
} {
  return {
    tokenEnvVar: DESKTOP_INTEGRATION_TOKEN_ENV_VAR,
    sessionKeyEnvVar: brandEnvName('DESKTOP_INTEGRATION_SESSION_KEY'),
    chatIdEnvVar: brandEnvName('CHAT_ID'),
  };
}

export const CLAUDE_TERMINAL_HOOKS_CALLER_GRANTS = [
  CORE_CLAUDE_TERMINAL_GRANT,
] as const;

/** Sessions one daemon holds; a new one past this refuses. */
const SESSIONS_MAX = 512;

/**
 * How long one tool call may wait on main in all (Bot mode check, steering,
 * card): inside the CLI's 600-second approval hook timeout.
 */
const TOOL_CALL_DEADLINE_MS = 590_000;

/** The title actor, as Electron main's terminal shows it. */
const CARD_ACTOR = 'Claude Code';

const SAFETY_LABELS: Readonly<Record<string, string>> = {
  'force-push': 'force-push',
  'destructive-delete': 'destructive delete',
  'disk-write': 'disk write',
  'unverifiable-command': 'unverifiable command',
};

export interface ClaudeTerminalHooksOptions {
  /** The desktop owner's channel; absent until the agent host composes. */
  readonly owner: () => ClaudeTerminalOwnerPort | undefined;
  /** The daemon's approval rules; absent, every tool call is denied. */
  readonly rules: () => DaemonClaudeTerminalRuleSource | undefined;
  /**
   * The chat host's repository, where a session-scope Always answer is saved
   * on the chat tab, as Electron main saved it, so a relaunch keeps it.
   */
  readonly chatRepository?: () => ChatStateV2Repository | undefined;
  /** The env name the CLI's hook stub and MCP config read the token from. */
  readonly tokenEnvVar: string;
  /** The launch env names that carry its session key and chat id. */
  readonly sessionKeyEnvVar: string;
  readonly chatIdEnvVar: string;
  readonly platform: NodeJS.Platform;
  /** Test seam: writes a staged file. */
  readonly writeFile?: (
    path: string,
    content: string,
    mode: number | undefined,
  ) => Promise<void>;
  readonly now?: () => number;
  /** Test seam: caps every presentation wait (milliseconds). */
  readonly presentationWaitMs?: number;
  /** Where a missed hand-back is logged; never given a payload or token. */
  readonly log?: (message: string, details: Record<string, unknown>) => void;
}

interface Session {
  readonly key: string;
  leaseId: string | null;
  readonly scope: CoreTerminalClaudeHookScope;
  readonly sessionKey: string;
  /** The launch the session was opened for; a replayed open names it again. */
  readonly launchId: string;
  /** Dropped once the CLI's terminal starts with it. */
  token: string | null;
  mode: ApprovalMode;
  planMode: boolean;
  sessionRules: ApprovalRule[];
  readonly workspaceRoot: string;
  readonly protectedPaths: {
    readonly fileWrite: readonly string[];
    readonly writeOnly: readonly string[];
  };
  readonly advisories: {
    readonly codeGraph: boolean;
    readonly ledger: boolean;
  };
  turnCancelled: boolean;
  /** A Code Graph call was denied this turn: steering becomes advisory. */
  codeGraphBlockedThisTurn: boolean;
  /** Bot modes check this turn's tool calls; true until main says not. */
  botModesGovern: boolean;
  /** Aborted on close, cancel and lease release: withdraws open requests. */
  turn: AbortController;
  readonly closed: AbortController;
  observed: Promise<void>;
  /** Recent tool-use decisions, joined by a retried hook. Bounded. */
  readonly decisions: Map<string, Decision>;
  canonicalizer: ReturnType<typeof createApprovalCanonicalizer> | undefined;
  /**
   * Where the session reads and saves its approval rules: its own project,
   * or an indirect scope's binding verified at open. A binding whose target
   * went missing or was replaced stays invalid until the next launch.
   */
  readonly policy:
    | { readonly kind: 'direct' }
    | {
        readonly kind: 'indirect';
        readonly binding: ClaudeTerminalIndirectPolicyBinding;
        invalid: boolean;
      };
}

type HookOutput = Record<string, CanopyJsonValue> | null;

/** A tool use's decision, kept so a retried hook joins it. */
interface Decision {
  /** The turn it was decided in. */
  readonly turn: AbortController;
  settled: boolean;
  readonly output: Promise<HookOutput>;
}

function isAllow(output: HookOutput): boolean {
  const specific = output?.hookSpecificOutput;
  return (
    typeof specific === 'object' &&
    specific !== null &&
    !Array.isArray(specific) &&
    specific.permissionDecision === 'allow'
  );
}

function hookError(
  code:
    | 'core.terminal.claude.unsupportedScope'
    | 'core.terminal.claude.sessionNotFound'
    | 'core.terminal.claude.credentialsUnavailable',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind:
      code === 'core.terminal.claude.unsupportedScope'
        ? 'invalid_argument'
        : code === 'core.terminal.claude.sessionNotFound'
          ? 'not_found'
          : 'unavailable',
    code,
    message,
    retry: { kind: 'never' },
  });
}

/**
 * A session is the launching desktop's, by the launch's random session key:
 * main reaches it from its terminal connection as well as its Claude terminal
 * one, so the key is not tied to one client instance. A desktop's ended
 * lease drops its sessions (`leaseEnded`).
 */
function keyFor(caller: CanopyCallerDescriptor, sessionKey: string): string {
  if (!isDesktopPeerCaller(caller)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop manages terminal sessions.',
      retry: { kind: 'never' },
    });
  }
  return sessionKey;
}

function sameScope(
  a: CoreTerminalClaudeHookScope,
  b: { projectId: string; worktreeId: string; chatId?: string },
): boolean {
  return (
    a.projectId === b.projectId &&
    a.worktreeId === b.worktreeId &&
    a.chatId === b.chatId
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, name: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[name];
  return typeof field === 'string' ? field : undefined;
}

function preToolUse(
  decision: 'allow' | 'deny',
  options: {
    readonly reason?: string;
    readonly context?: string;
    readonly stopTurn?: boolean;
  } = {},
): HookOutput {
  return {
    ...(options.stopTurn
      ? {
          continue: false,
          stopReason: options.reason ?? 'Tool use denied and turn stopped.',
        }
      : {}),
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      ...(options.reason !== undefined
        ? { permissionDecisionReason: options.reason }
        : {}),
      ...(options.context !== undefined
        ? { additionalContext: options.context }
        : {}),
    },
  };
}

function additionalContext(
  hookEventName: 'UserPromptSubmit' | 'SubagentStart',
  context: string,
): HookOutput {
  return { hookSpecificOutput: { hookEventName, additionalContext: context } };
}

function isCodeGraphTool(toolName: string): boolean {
  const key = getCanonicalCanopyToolKey(toolName);
  return key !== null && isCodeGraphInjectedToolKey(key);
}

/** Read tools Code Graph steering applies to, besides its own tools. */
const STEERED_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'Bash',
]);

/**
 * Writes one staged file inside the runtime folder, never through a link at
 * the file itself (`O_NOFOLLOW` where the platform has it).
 */
async function writeStagedFile(
  path: string,
  content: string,
  mode: number | undefined,
): Promise<void> {
  const handle = await openFile(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    mode ?? 0o644,
  );
  try {
    await handle.writeFile(content, 'utf8');
    if (mode !== undefined && process.platform !== 'win32')
      await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/** A card's portable details: no host paths beside the display ones. */
function cardDetails(
  details: ReturnType<typeof approvalCheckForClaudeTool>['details'],
): ClaudeTerminalCardPresentation['details'] {
  switch (details.kind) {
    case 'command':
      return {
        kind: 'command',
        command: details.command,
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'file-write':
      return {
        kind: 'file-write',
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : details.path !== undefined
            ? { displayPath: details.path }
            : {}),
        ...(details.change !== undefined && { change: details.change }),
        ...(details.itemId !== undefined && { itemId: details.itemId }),
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'tool':
      return {
        kind: 'tool',
        toolName: details.toolName,
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : details.path !== undefined
            ? { displayPath: details.path }
            : {}),
        ...(details.inputSummary !== undefined && {
          inputSummary: details.inputSummary,
        }),
        ...(details.reason !== undefined && { reason: details.reason }),
        ...(details.presentation !== undefined && {
          presentation: details.presentation,
        }),
        ...(details.facts !== undefined && { facts: details.facts }),
      };
    case 'mcp':
      return {
        kind: 'mcp',
        server: details.server,
        tool: details.tool,
        ...(details.paramsDisplay !== undefined && {
          paramsDisplay: details.paramsDisplay,
        }),
        ...(details.connector !== undefined && {
          connector: details.connector,
        }),
        ...(details.account !== undefined && { account: details.account }),
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    case 'network':
      return {
        kind: 'network',
        host: details.host,
        ...(details.reason !== undefined && { reason: details.reason }),
      };
    default:
      // A Claude tool maps to none of the browser or secret cards.
      return { kind: 'tool', toolName: 'Unknown' };
  }
}

/** The card's suggested rule, as the desktop keeps rule targets. */
function cardTarget(
  target: ReturnType<typeof approvalCheckForClaudeTool>['suggestedTarget'],
): ClaudeTerminalRuleTarget | undefined {
  switch (target.kind) {
    case 'command':
      return { kind: 'command', pattern: target.pattern };
    case 'file-write':
      return { kind: 'file-write', path: target.path };
    case 'mcp':
      return target.tool === undefined
        ? { kind: 'mcp', server: target.server }
        : { kind: 'mcp', server: target.server, tool: target.tool };
    case 'network':
      return { kind: 'network', host: target.host };
    case 'tool':
      return { kind: 'tool', toolName: target.toolName };
    default:
      return undefined;
  }
}

/**
 * The rule a card's Always answer saves. Main only returns the click: a
 * path target is saved only when it is the suggestion this daemon made, so
 * no answer can widen a file rule; the other kinds name no host path.
 */
function ruleTargetOf(
  decision: ClaudeTerminalCardDecision,
  suggested: ClaudeTerminalRuleTarget | undefined,
): ApprovalRule['target'] | undefined {
  const target = decision.target;
  if (target === undefined) return undefined;
  if (target.kind === 'file-write')
    return suggested?.kind === 'file-write' && suggested.path === target.path
      ? { kind: 'file-write', path: target.path }
      : undefined;
  return target;
}

export interface ClaudeTerminalHooks {
  readonly module: RuntimeModule;
  /**
   * The env a managed `claude-code` terminal create adds for a session this
   * daemon opened: the route token, given once. Undefined for any other
   * create. Throws for a create that names an open session it does not fit,
   * or one whose token was already given, so it never starts without it.
   */
  launchEnvironment(
    caller: CanopyCallerDescriptor,
    create: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly kind: string;
      readonly env: Readonly<Record<string, unknown>> | undefined;
    },
  ): Readonly<Record<string, string>> | undefined;
  leaseEnded(leaseId: string, reason: CanopyLeaseEnd): void;
  /** Withdraws every open request and forgets every session and token. */
  close(): void;
}

export function createClaudeTerminalHooks(
  options: ClaudeTerminalHooksOptions,
): ClaudeTerminalHooks {
  const sessions = new Map<string, Session>();
  /**
   * Session keys of sessions that ended: a terminal create that still names
   * one is refused, never started without its token. Bounded.
   */
  const retired = new Set<string>();
  /** Leases released while an open was in flight: the open installs nothing. */
  const releasedLeases = new Set<string>();
  const keepRecent = <T>(set: Set<T>, value: T, max: number): void => {
    set.delete(value);
    set.add(value);
    for (const oldest of set) {
      if (set.size <= max) break;
      set.delete(oldest);
    }
  };
  const now = options.now ?? Date.now;
  const write = options.writeFile ?? writeStagedFile;
  const log =
    options.log ??
    ((message: string, details: Record<string, unknown>): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, ...details })}\n`,
      );
    });

  function drop(session: Session, reason: string): void {
    keepRecent(retired, session.sessionKey, 4_096);
    session.token = null;
    session.closed.abort(new Error(reason));
    session.turn.abort(new Error(reason));
    if (sessions.get(session.key) === session) sessions.delete(session.key);
  }

  function ownerScope(session: Session): ClaudeTerminalOwnerScope {
    return {
      sessionKey: session.sessionKey,
      projectId: session.scope.projectId,
      worktreeId: session.scope.worktreeId,
      chatId: session.scope.chatId,
    };
  }

  async function stageFiles(
    runtimeDir: string,
    files: readonly CoreTerminalClaudeSessionFile[],
    token: string,
  ): Promise<void> {
    if (!isAbsolute(runtimeDir))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'The runtime folder must be an absolute path.',
        retry: { kind: 'never' },
      });
    // Main, the trusted peer, chooses this path under its data root (an
    // aliased parent such as macOS /var is fine); the folder itself must not
    // be a link, and every file stays inside its real path.
    const root = resolve(runtimeDir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await lstat(root)).isSymbolicLink())
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'The runtime folder must not be a link.',
        retry: { kind: 'never' },
      });
    const realRoot = await realpath(root);
    if (options.platform !== 'win32') await chmod(root, 0o700);
    for (const file of files) {
      // The token reaches the CLI by its environment only.
      if (file.content.includes(token))
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'A staged file must not carry the route token.',
          retry: { kind: 'never' },
        });
      const target = resolve(join(root, ...file.path.split('/')));
      const inside = relative(root, target);
      if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..')
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'A staged file must stay inside the runtime folder.',
          retry: { kind: 'never' },
        });
      // Never through a link: each folder below the runtime folder is made
      // one level at a time and must not be a link, and neither may the file.
      const outside = (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'A staged file must stay inside the runtime folder.',
          retry: { kind: 'never' },
        });
      let folder = root;
      for (const part of file.path.split('/').slice(0, -1)) {
        folder = join(folder, part);
        const found = await lstat(folder).catch(() => undefined);
        if (found === undefined) await mkdir(folder, { mode: 0o700 });
        else if (!found.isDirectory() || found.isSymbolicLink())
          throw outside();
      }
      if ((await lstat(target).catch(() => undefined))?.isSymbolicLink())
        throw outside();
      // Right before the write: the file's real folder is still the runtime
      // folder or one below it (the file itself is opened without following).
      const realParent = await realpath(join(target, '..'));
      const realInside = relative(realRoot, realParent);
      if (
        realInside.startsWith(`..${sep}`) ||
        realInside === '..' ||
        isAbsolute(realInside)
      )
        throw outside();
      await write(
        target,
        file.content,
        file.mode === 'private'
          ? 0o600
          : file.mode === 'executable'
            ? 0o755
            : undefined,
      );
    }
  }

  /** Opens of one chat run one at a time. */
  const opening = new Map<string, Promise<unknown>>();

  function open(
    params: CoreTerminalClaudeSessionOpenParams,
    caller: CanopyCallerDescriptor,
    leaseId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ injectedEnv: string[] }> {
    const chat = JSON.stringify([
      params.scope.projectId,
      params.scope.worktreeId,
      params.scope.chatId,
    ]);
    const run = (opening.get(chat) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => openNow(params, caller, leaseId, signal));
    opening.set(chat, run);
    void run
      .finally(() => {
        if (opening.get(chat) === run) opening.delete(chat);
      })
      .catch(() => undefined);
    return run;
  }

  async function openNow(
    params: CoreTerminalClaudeSessionOpenParams,
    caller: CanopyCallerDescriptor,
    leaseId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ injectedEnv: string[] }> {
    const key = keyFor(caller, params.sessionKey);
    if (!isClaudeTerminalDaemonHookScope(params.scope))
      throw hookError(
        'core.terminal.claude.unsupportedScope',
        'This chat keeps its terminal hooks in the desktop app.',
      );
    if (!leaseId)
      throw hookError(
        'core.terminal.claude.sessionNotFound',
        'The terminal session has no lease.',
      );
    const owner = options.owner();
    if (!owner?.answers())
      throw hookError(
        'core.terminal.claude.credentialsUnavailable',
        "The desktop app isn't answering, so the terminal can't start.",
      );
    const policy = await bindPolicy(params.scope);
    if (policy === undefined)
      throw hookError(
        'core.terminal.claude.unsupportedScope',
        "This chat's approval settings can't be found, so the terminal can't start.",
      );
    let sessionRules: ApprovalRule[];
    try {
      sessionRules = params.approval.sessionRules.map(fromPortableApprovalRule);
    } catch {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'A session rule cannot be read.',
        retry: { kind: 'never' },
      });
    }
    // A replayed open of the same launch answers as the first did: its
    // token was redeemed once and stays with that session.
    const existing = sessions.get(key);
    if (
      existing &&
      existing.launchId === params.launchId &&
      sameScope(existing.scope, params.scope)
    ) {
      existing.leaseId ??= leaseId;
      return { injectedEnv: [options.tokenEnvVar] };
    }
    const predecessors = (): Session[] =>
      Array.from(sessions.values()).filter(
        (session) =>
          session.key === key || sameScope(session.scope, params.scope),
      );
    if (predecessors().length === 0 && sessions.size >= SESSIONS_MAX)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many terminal sessions.',
        retry: { kind: 'never' },
      });
    const token = await owner.credentials(
      {
        sessionKey: params.sessionKey,
        projectId: params.scope.projectId,
        worktreeId: params.scope.worktreeId,
        chatId: params.scope.chatId,
        launchId: params.launchId,
      },
      signal,
    );
    if (token === null || signal.aborted)
      throw hookError(
        'core.terminal.claude.credentialsUnavailable',
        "The desktop app didn't vouch for this launch, so the terminal can't start.",
      );
    await stageFiles(params.runtimeDir, params.files, token);
    // The desktop went away while this open ran: install nothing.
    if (releasedLeases.has(leaseId) || signal.aborted)
      throw hookError(
        'core.terminal.claude.credentialsUnavailable',
        'The desktop went away while the terminal was opening.',
      );
    // Only a launch main vouched for replaces the chat's earlier session and
    // its requests, by session key or by chat (an earlier close may have
    // been lost); a stale replay that failed to redeem replaced nothing.
    for (const session of predecessors())
      drop(session, 'The terminal was relaunched.');
    const session: Session = {
      key,
      leaseId,
      scope: params.scope,
      sessionKey: params.sessionKey,
      launchId: params.launchId,
      token,
      mode: params.approval.mode,
      planMode: params.approval.planMode,
      sessionRules,
      workspaceRoot: params.approval.workspaceRoot,
      protectedPaths: params.approval.protectedPaths,
      advisories: params.advisories,
      turnCancelled: false,
      codeGraphBlockedThisTurn: false,
      botModesGovern: true,
      turn: new AbortController(),
      closed: new AbortController(),
      observed: Promise.resolve(),
      decisions: new Map(),
      canonicalizer: undefined,
      policy,
    };
    sessions.set(key, session);
    return { injectedEnv: [options.tokenEnvVar] };
  }

  /** An indirect scope's verified binding; undefined when it cannot be made. */
  async function bindPolicy(
    scope: CoreTerminalClaudeHookScope,
  ): Promise<Session['policy'] | undefined> {
    if (claudeTerminalIndirectPolicyKind(scope) === undefined)
      return { kind: 'direct' };
    const facts = options.rules()?.indirectPolicy;
    if (!facts) return undefined;
    const binding = await resolveIndirectPolicyBinding(scope, facts);
    return binding && { kind: 'indirect', binding, invalid: false };
  }

  /**
   * The workspace whose rules the session reads and saves now, re-verified
   * for an indirect scope. Undefined once its target is missing or replaced.
   */
  async function policyWorkspace(
    session: Session,
  ): Promise<string | undefined> {
    const policy = session.policy;
    if (policy.kind === 'direct') return session.scope.projectId;
    if (policy.invalid) return undefined;
    const facts = options.rules()?.indirectPolicy;
    const current = facts
      ? await resolveIndirectPolicyBinding(session.scope, facts)
      : undefined;
    if (current?.bindingRevision === policy.binding.bindingRevision)
      return policy.binding.policyWorkspaceId;
    policy.invalid = true;
    log('claude_terminal_policy_binding_invalid', {
      kind: policy.binding.kind,
      reason: current === undefined ? 'missing' : 'replaced',
    });
    return undefined;
  }

  function sessionFor(
    caller: CanopyCallerDescriptor,
    sessionKey: string,
    scope: CoreTerminalClaudeHookScope,
  ): Session | undefined {
    const session = sessions.get(keyFor(caller, sessionKey));
    return session && sameScope(session.scope, scope) ? session : undefined;
  }

  function canonicalizer(
    session: Session,
  ): ReturnType<typeof createApprovalCanonicalizer> {
    session.canonicalizer ??= createApprovalCanonicalizer(
      session.workspaceRoot,
      () => Promise.resolve([...session.protectedPaths.fileWrite]),
      undefined,
      undefined,
      () => Promise.resolve([...session.protectedPaths.writeOnly]),
      {
        fileWrite: () => [...session.protectedPaths.fileWrite],
        writeOnly: () => [...session.protectedPaths.writeOnly],
      },
    );
    return session.canonicalizer;
  }

  /** One requirement's policy outcome: allow, a denial, or an ask. */
  async function evaluate(
    session: Session,
    check: ReturnType<typeof approvalCheckForClaudeTool>['check'],
  ): Promise<
    | { readonly outcome: 'allow' }
    | { readonly outcome: 'deny'; readonly message: string }
    | { readonly outcome: 'prompt' }
  > {
    const source = options.rules();
    if (!source)
      return { outcome: 'deny', message: APPROVAL_CHECK_FAILED_MESSAGE };
    const paths = canonicalizer(session);
    const [tiers, canonical, protectedFileWrite, protectedWriteOnly] =
      await Promise.all([
        policyWorkspace(session).then((workspaceId) =>
          source.read(workspaceId),
        ),
        paths.canonicalizeCheck(check),
        paths.canonicalProtectedFileWritePaths(),
        paths.canonicalProtectedFileWriteOnlyPaths(),
      ]);
    const rules: ApprovalRuleSets = {
      session: session.sessionRules,
      project: [...tiers.project],
      global: [...tiers.global],
    };
    const canonicalizationFailed =
      canonical.check.kind === 'file-write' &&
      canonical.check.resolvedPath === undefined;
    const denyOnly = canonicalizationFailed || tiers.forcePrompt;
    const evaluation = evaluateApproval(canonical.check, {
      mode: tiers.forcePrompt ? 'ask' : session.mode,
      rules: denyOnly
        ? {
            session: rules.session.filter((rule) => rule.behavior === 'deny'),
            project: rules.project.filter((rule) => rule.behavior === 'deny'),
            global: rules.global.filter((rule) => rule.behavior === 'deny'),
          }
        : rules,
      ...(canonical.workspaceRoot !== undefined && {
        workspaceRoot: canonical.workspaceRoot,
      }),
      ...(canonical.pathCaseInsensitive !== undefined && {
        pathCaseInsensitive: canonical.pathCaseInsensitive,
      }),
      protectedFileWritePaths: protectedFileWrite,
      protectedFileWriteOnlyPaths: protectedWriteOnly,
    });
    if (evaluation.outcome === 'allow') return { outcome: 'allow' };
    if (evaluation.outcome === 'prompt') return { outcome: 'prompt' };
    if (evaluation.safety)
      return {
        outcome: 'deny',
        message: safetyDeniedMessage(
          SAFETY_LABELS[evaluation.safetyReason ?? ''] ??
            'unverifiable command',
        ),
      };
    const matched = evaluation.matchedRule;
    if (matched?.origin === 'canopy-json')
      return { outcome: 'deny', message: savedRuleDeniedMessage('repository') };
    const scope = !matched
      ? undefined
      : rules.session.includes(matched)
        ? 'session'
        : rules.project.includes(matched)
          ? 'project'
          : rules.global.includes(matched)
            ? 'global'
            : undefined;
    return {
      outcome: 'deny',
      message:
        scope !== undefined
          ? savedRuleDeniedMessage(scope)
          : POLICY_DENIED_FALLBACK_MESSAGE,
    };
  }

  /**
   * The chat scope that stores the session's tab. The chat host serves a
   * standalone chat only as its cowork workspace's `home` entry, never by the
   * sentinel; a code review chat keeps its stored scope.
   */
  function tabScope(session: Session): {
    readonly projectId: string;
    readonly worktreeId: string;
  } {
    const { policy, scope } = session;
    return policy.kind === 'indirect' && policy.binding.kind === 'standalone'
      ? {
          projectId: policy.binding.policyWorkspaceId,
          worktreeId: policy.binding.targetWorktreeId,
        }
      : { projectId: scope.projectId, worktreeId: scope.worktreeId };
  }

  /**
   * Adds a session rule to the chat tab, while the tab still names this
   * session. False when there is no chat host or the tab moved on.
   */
  async function saveSessionRule(
    session: Session,
    rule: ApprovalRule,
  ): Promise<boolean> {
    const repository = options.chatRepository?.();
    if (!repository) return false;
    let saved = false;
    try {
      await repository.transactWith(
        tabScope(session),
        (current) => {
          saved = false;
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === session.scope.chatId,
          );
          if (!tab || tab.claudeTerminal?.sessionKey !== session.sessionKey)
            return [];
          saved = true;
          return [
            {
              type: 'tab.metadata_patched',
              tabId: tab.id,
              patch: {
                sessionApprovalRules: [
                  ...(tab.sessionApprovalRules ?? []),
                  rule,
                ],
              },
            },
          ];
        },
        {
          source: 'renderer-command',
          chatIds: [session.scope.chatId],
          mutationId: `claude-terminal-session-rule:${rule.id}`,
        },
      );
    } catch {
      return false;
    }
    return saved;
  }

  /** Saves a card's Always answer where the person chose. */
  async function remember(
    session: Session,
    decision: ClaudeTerminalCardDecision,
    suggested: ClaudeTerminalRuleTarget | undefined,
  ): Promise<void> {
    if (decision.scope === 'once') return;
    const target = ruleTargetOf(decision, suggested);
    if (target === undefined) return;
    const rule: ApprovalRule = {
      id: `terminal-${now()}-${Math.random().toString(36).slice(2, 10)}`,
      behavior: decision.behavior,
      target,
      createdAt: new Date(now()).toISOString(),
      origin: 'prompt',
    };
    if (decision.scope === 'session') {
      // Applied for this session whatever the save does, so a deny is never
      // lost; saved on the tab so a relaunch seeds it again.
      session.sessionRules = [...session.sessionRules, rule];
      if (!(await saveSessionRule(session, rule)))
        log('claude_terminal_session_rule_unsaved', {
          behavior: rule.behavior,
          targetKind: rule.target.kind,
        });
      return;
    }
    // A rule that fails to save still decided this call; the next asks.
    const workspaceId = await policyWorkspace(session);
    if (workspaceId === undefined) return;
    await options
      .rules()
      ?.add(decision.scope, workspaceId, rule)
      .catch(() => undefined);
  }

  async function botModeRefusal(
    session: Session,
    toolName: string,
    toolInput: CanopyJsonValue,
    toolUseId: string | undefined,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (!session.botModesGovern) return null;
    const owner = options.owner();
    if (!owner)
      return "The Bot's mode check is unavailable, so this tool call is denied.";
    return owner.botModeCheck(
      {
        ...ownerScope(session),
        toolName,
        toolInput,
        ...(toolUseId !== undefined && { toolUseId }),
      },
      signal,
    );
  }

  /**
   * The call's turn ended (cancelled, even if a new prompt began since) or
   * the session closed while this call was decided.
   */
  function stale(session: Session, turn: AbortController): boolean {
    return (
      turn.signal.aborted ||
      session.turnCancelled ||
      session.closed.signal.aborted
    );
  }

  async function decideToolCall(
    session: Session,
    payload: CanopyJsonValue,
  ): Promise<HookOutput> {
    if (session.turnCancelled)
      return preToolUse('deny', { reason: 'The owning turn was cancelled.' });
    if (!isRecord(payload))
      return preToolUse('deny', { reason: 'Malformed approval hook payload.' });
    const toolName = stringField(payload, 'tool_name');
    const rawInput = payload.tool_input;
    if (!toolName || !isRecord(rawInput))
      return preToolUse('deny', { reason: 'Invalid tool name or input.' });
    const toolInput = payload.tool_input ?? null;
    const toolUseId = stringField(payload, 'tool_use_id');
    const graphTool = isCodeGraphTool(toolName);
    const turn = session.turn;
    const denied = (reason: string, stopTurn?: boolean): HookOutput => {
      if (graphTool && !stale(session, turn))
        session.codeGraphBlockedThisTurn = true;
      return preToolUse('deny', { reason, ...(stopTurn && { stopTurn }) });
    };
    // Every request this call makes of main shares one deadline inside the
    // CLI's approval hook timeout, so no card is still open after the CLI
    // stopped waiting.
    const call = AbortSignal.any([
      turn.signal,
      AbortSignal.timeout(TOOL_CALL_DEADLINE_MS),
    ]);
    const allowed = (context: string | undefined): HookOutput =>
      stale(session, turn)
        ? denied('The owning turn was cancelled.')
        : preToolUse('allow', context ? { context } : {});

    // Bot modes, before any approval mode (CAN-10155), main's gate.
    const modeRefusal = await botModeRefusal(
      session,
      toolName,
      toolInput,
      toolUseId,
      call,
    );
    if (modeRefusal !== null) return denied(modeRefusal);

    // Code Graph steering: advisory text main supplies, decided here.
    let advisory: string | undefined;
    if (
      session.advisories.codeGraph &&
      (graphTool || STEERED_TOOLS.has(toolName))
    ) {
      const facts = await options.owner()?.codeGraphContext(
        {
          ...ownerScope(session),
          hookEventName: 'PreToolUse',
          toolName,
          toolInput,
        },
        call,
      );
      const steering =
        facts && facts.context !== null && !facts.orientationCurrent
          ? facts.context
          : undefined;
      if (steering !== undefined) {
        if (!session.codeGraphBlockedThisTurn)
          return preToolUse('deny', { reason: steering, context: steering });
        advisory = steering;
      }
    }
    const bookkeeping =
      session.planMode && isClaudePlanModeBookkeepingTool(toolName)
        ? CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT
        : undefined;
    if (session.mode === 'full-access') return allowed(advisory ?? bookkeeping);

    const approval = approvalCheckForClaudeTool(
      toolName,
      rawInput,
      session.workspaceRoot,
    );
    if (approval.failClosedReason) return denied(approval.failClosedReason);
    const requirements = [approval, ...(approval.additionalRequirements ?? [])];
    let carded = false;
    for (const requirement of requirements) {
      let verdict: Awaited<ReturnType<typeof evaluate>>;
      try {
        verdict = await evaluate(session, requirement.check);
      } catch {
        return denied(APPROVAL_CHECK_FAILED_MESSAGE);
      }
      if (verdict.outcome === 'deny') return denied(verdict.message);
      if (verdict.outcome === 'allow') continue;
      // A real ask: main shows the card and returns the click, nothing more.
      const suggested = cardTarget(requirement.suggestedTarget);
      const owner = options.owner();
      const decision = owner
        ? await owner.approvalCard(
            session.sessionKey,
            {
              presentation: {
                surface: 'chat',
                provider: 'claude',
                title: `${CARD_ACTOR} wants to use ${requirement.titleTool ?? toolName}`,
                details: cardDetails(requirement.details),
                ...(toolUseId !== undefined && { toolUseId }),
                projectId: session.scope.projectId,
                worktreeId: session.scope.worktreeId,
                chatId: session.scope.chatId,
              },
              ...(suggested !== undefined && { suggestedTarget: suggested }),
            },
            call,
          )
        : null;
      if (stale(session, turn)) return denied('The owning turn was cancelled.');
      if (decision === null) return denied(APPROVAL_CHECK_FAILED_MESSAGE);
      if (decision.behavior === 'deny') {
        await remember(session, decision, suggested);
        return denied(userDeniedMessage(decision.message), decision.stopTurn);
      }
      await remember(session, decision, suggested);
      carded = true;
    }
    // A deny rule saved while a card was open still wins over the click, for
    // every requirement of the call, not only the one the card asked about.
    if (carded)
      for (const requirement of requirements) {
        let recheck: Awaited<ReturnType<typeof evaluate>>;
        try {
          recheck = await evaluate(session, requirement.check);
        } catch {
          return denied(APPROVAL_CHECK_FAILED_MESSAGE);
        }
        if (recheck.outcome === 'deny') return denied(recheck.message);
      }
    // The mode may have been lowered while a card was open.
    const afterCard = await botModeRefusal(
      session,
      toolName,
      toolInput,
      toolUseId,
      call,
    );
    if (afterCard !== null) return denied(afterCard);
    return allowed(advisory ?? bookkeeping);
  }

  async function answer(
    session: Session,
    params: CoreTerminalClaudeHookParams,
  ): Promise<HookOutput> {
    const owner = options.owner();
    switch (params.hookEventName) {
      case 'PreToolUse': {
        // A retried hook for the same tool use joins its decision: one card.
        const toolUseId = stringField(params.hookPayload, 'tool_use_id');
        if (toolUseId === undefined)
          return decideToolCall(session, params.hookPayload);
        const joined = (entry: Decision): Promise<HookOutput> =>
          entry.output.then((output) =>
            // A lost reply's allow is not reused once that turn ended.
            isAllow(output) && stale(session, entry.turn)
              ? preToolUse('deny', {
                  reason: 'The owning turn was cancelled.',
                })
              : output,
          );
        const known = session.decisions.get(toolUseId);
        if (known) return joined(known);
        const entry: Decision = {
          turn: session.turn,
          settled: false,
          output: decideToolCall(session, params.hookPayload),
        };
        // Only settled decisions age out; one whose card is open stays.
        const trim = (): void => {
          for (const [id, held] of session.decisions) {
            if (session.decisions.size <= 256) break;
            if (held.settled) session.decisions.delete(id);
          }
        };
        const settle = (): void => {
          entry.settled = true;
          trim();
        };
        // Both branches handled: a failed decision is the caller's deny, never
        // an unhandled rejection here.
        entry.output.then(settle, settle);
        session.decisions.set(toolUseId, entry);
        trim();
        return entry.output;
      }
      case 'UserPromptSubmit': {
        // A new prompt starts the turn's latches over.
        session.turnCancelled = false;
        session.codeGraphBlockedThisTurn = false;
        if (session.turn.signal.aborted) session.turn = new AbortController();
        const facts = owner
          ? await owner.promptFacts(ownerScope(session), session.turn.signal)
          : { ledgerHint: null, botModesGovern: true };
        session.botModesGovern = facts.botModesGovern;
        return session.advisories.ledger && facts.ledgerHint
          ? additionalContext('UserPromptSubmit', facts.ledgerHint)
          : null;
      }
      case 'SubagentStart': {
        if (!session.advisories.codeGraph || !owner) return null;
        const facts = await owner.codeGraphContext(
          { ...ownerScope(session), hookEventName: 'SubagentStart' },
          session.turn.signal,
        );
        return facts?.context
          ? additionalContext('SubagentStart', facts.context)
          : null;
      }
      case 'PostToolUse': {
        const toolName = stringField(params.hookPayload, 'tool_name');
        const response = isRecord(params.hookPayload)
          ? params.hookPayload.tool_response
          : undefined;
        if (
          toolName !== undefined &&
          isCodeGraphTool(toolName) &&
          !(isRecord(response) && response.isError === true)
        )
          session.codeGraphBlockedThisTurn = false;
        return null;
      }
      default:
        return null;
    }
  }

  /**
   * Hands the answered hook to main, in order per session. Resolves true once
   * main presented it, false when it did not; never rejects.
   */
  function observe(
    session: Session,
    params: CoreTerminalClaudeHookParams,
    receivedAt: number,
  ): Promise<boolean> {
    const owner = options.owner();
    if (!owner) return Promise.resolve(false);
    let taken = false;
    session.observed = session.observed
      .then(() =>
        owner.observed(
          {
            ...ownerScope(session),
            hookEventName: params.hookEventName,
            hookPayload: params.hookPayload,
            ...(params.origin !== undefined && { origin: params.origin }),
            receivedAt,
          },
          session.closed.signal,
        ),
      )
      .then(
        (result) => {
          taken = result;
        },
        () => undefined,
      );
    return session.observed.then(() => taken);
  }

  /**
   * How long a hook's answer waits for main's presentation: as when main
   * answered them itself, a turn's last transcript import and plan
   * settlement finish before the CLI moves on or exits. Each bound fits
   * inside the CLI's own timeout for that hook (5 seconds for SessionStart
   * and UserPromptSubmit, which also reads the prompt's facts first; 10 for
   * the rest). A tool call's hooks never wait.
   */
  const PRESENTATION_WAIT_MS: Readonly<Record<string, number>> = {
    SessionStart: 3_000,
    UserPromptSubmit: 2_500,
    Stop: 8_000,
    StopFailure: 8_000,
    SubagentStop: 8_000,
    PostCompact: 8_000,
    SessionEnd: 8_000,
  };

  /**
   * Waits for main's presentation of a turn-boundary hook, at most its
   * bound. A dead or hung main never holds the hook: past the bound it is
   * answered anyway and the missed hand-back is logged (names only).
   */
  async function awaitPresentation(
    presented: Promise<boolean>,
    params: CoreTerminalClaudeHookParams,
  ): Promise<void> {
    const { hookEventName } = params;
    const toolName = stringField(params.hookPayload, 'tool_name');
    // A Code Graph call's result orients the next steering read: main
    // records it first (inside PostToolUse's 5-second timeout).
    const bound =
      hookEventName === 'PostToolUse' &&
      toolName !== undefined &&
      isCodeGraphTool(toolName)
        ? 3_000
        : PRESENTATION_WAIT_MS[hookEventName];
    if (bound === undefined) return;
    const waitMs = Math.min(bound, options.presentationWaitMs ?? bound);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const missed = await Promise.race([
      presented.then((taken) => !taken),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (missed)
      log('claude_terminal_hand_back_missed', {
        hookEventName,
        waitedMs: waitMs,
      });
  }

  const module = defineRuntimeModule({
    name: 'core.terminal.claude.hooks',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_TERMINAL_CLAUDE_HOOK_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.terminal.claude.session.open': (params, context) =>
          open(params, context.caller, context.lease?.leaseId, context.signal),
        'core.terminal.claude.session.update': (params, context) => {
          const session = sessionFor(
            context.caller,
            params.sessionKey,
            params.scope,
          );
          if (!session) return Promise.resolve({ applied: false });
          if (params.approvalMode !== undefined)
            session.mode = params.approvalMode;
          if (params.planMode !== undefined) session.planMode = params.planMode;
          if (params.sessionRules !== undefined) {
            try {
              session.sessionRules = params.sessionRules.map(
                fromPortableApprovalRule,
              );
            } catch {
              // An unreadable rule list keeps no allow and every deny it can.
              session.sessionRules = session.sessionRules.filter(
                (rule) => rule.behavior === 'deny',
              );
            }
          }
          if (params.turnCancelled) {
            session.turnCancelled = true;
            session.turn.abort(new Error('The owning turn was cancelled.'));
          }
          return Promise.resolve({ applied: true });
        },
        'core.terminal.claude.session.close': (params, context) => {
          const session = sessionFor(
            context.caller,
            params.sessionKey,
            params.scope,
          );
          if (!session) return Promise.resolve({ applied: false });
          drop(session, 'The terminal session closed.');
          return Promise.resolve({ applied: true });
        },
        'core.terminal.claude.hook': async (params, context) => {
          const receivedAt = now();
          const session = sessionFor(
            context.caller,
            params.sessionKey,
            params.scope,
          );
          if (session && session.leaseId === null && context.lease)
            session.leaseId = context.lease.leaseId;
          if (!session)
            return {
              output:
                params.hookEventName === 'PreToolUse'
                  ? preToolUse('deny', {
                      reason: 'Approval session is unavailable.',
                    })
                  : null,
            };
          let output: HookOutput;
          try {
            output = await answer(session, params);
          } catch {
            output =
              params.hookEventName === 'PreToolUse'
                ? preToolUse('deny', { reason: APPROVAL_CHECK_FAILED_MESSAGE })
                : null;
          }
          await awaitPresentation(observe(session, params, receivedAt), params);
          return { output };
        },
      },
      streams: {},
    },
  });

  return {
    module,
    launchEnvironment(caller, create) {
      if (create.kind !== 'managed' || !isDesktopPeerCaller(caller))
        return undefined;
      const sessionKey = create.env?.[options.sessionKeyEnvVar];
      const chatId = create.env?.[options.chatIdEnvVar];
      if (typeof sessionKey !== 'string') return undefined;
      const session = sessions.get(sessionKey);
      if (!session) {
        // A launch whose session ended, or that this daemon never opened (a
        // restart), never starts without its token. Main's own launches
        // (Bot, App Advisor) carry theirs in the env and pass through.
        if (
          retired.has(sessionKey) ||
          typeof create.env?.[options.tokenEnvVar] !== 'string'
        )
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.terminal.claude.credentialsUnavailable',
            message: 'This terminal launch has no route token to start with.',
            retry: { kind: 'never' },
          });
        return undefined;
      }
      if (
        !sameScope(session.scope, {
          projectId: create.projectId,
          worktreeId: create.worktreeId,
          ...(typeof chatId === 'string' && { chatId }),
        }) ||
        session.token === null
      )
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.terminal.claude.credentialsUnavailable',
          message: 'This terminal launch has no route token to start with.',
          retry: { kind: 'never' },
        });
      const token = session.token;
      // Given once: a second start of the same launch has none.
      session.token = null;
      return { [options.tokenEnvVar]: token };
    },
    leaseEnded(leaseId, reason) {
      if (reason === 'released') keepRecent(releasedLeases, leaseId, 1_024);
      for (const session of Array.from(sessions.values())) {
        if (session.leaseId !== leaseId) continue;
        if (reason === 'released') drop(session, 'The desktop went away.');
        else {
          // A sleeping desktop resumes the same session; its token is gone.
          session.leaseId = null;
          session.token = null;
        }
      }
    },
    close() {
      for (const session of Array.from(sessions.values()))
        drop(session, 'The background service is stopping.');
    },
  };
}
