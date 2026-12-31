import { createHash } from 'node:crypto';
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
import type { TerminalRootCreate } from '@canopy/core-runtime/node/terminal/host';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import { createApprovalCanonicalizer } from '@canopy/desktop-shared/node/approvals/canonicalize';
import {
  approvalCheckForClaudeTool,
  reportedToolFolder,
} from '@canopy/desktop-shared/node/approvals/tool-checks';
import {
  CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT,
  isClaudePlanModeBookkeepingTool,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { APP_ADVISOR_TOOL_REGISTRY } from '@canopy/execution-engine/lib/app-advisor-tools';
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
  isClaudeTerminalBotScope,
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
import { stableStringify } from '@canopy/protocol/plans';
import { DESKTOP_INTEGRATION_TOKEN_ENV_VAR } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  claudeTurnApprovalMode,
  createDaemonStoredApprovalModes,
} from './agent-turn-approval-mode';
import type { DaemonClaudeTerminalRuleSource } from './approvals';
import type { ClaudeTerminalBotHome } from './claude-terminal-bot-scope';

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

const SESSIONS_MAX = 512;

const TOOL_CALL_DEADLINE_MS = 590_000;

const CARD_ACTOR = 'Claude Code';

const SAFETY_LABELS: Readonly<Record<string, string>> = {
  'force-push': 'force-push',
  'destructive-delete': 'destructive delete',
  'disk-write': 'disk write',
  'unverifiable-command': 'unverifiable command',
};

export interface ClaudeTerminalHooksOptions {
  readonly owner: () => ClaudeTerminalOwnerPort | undefined;
  readonly rules: () => DaemonClaudeTerminalRuleSource | undefined;
  readonly approvalDefault?: (scope: {
    workspaceId: string;
    worktreeId: string;
  }) => Promise<ApprovalMode>;
  readonly chatRepository?: () =>
    | Pick<ChatStateV2Repository, 'getState' | 'transactWith'>
    | undefined;
  readonly botHome?: ClaudeTerminalBotHome;
  readonly tokenEnvVar: string;
  readonly sessionKeyEnvVar: string;
  readonly chatIdEnvVar: string;
  readonly platform: NodeJS.Platform;
  readonly writeFile?: (
    path: string,
    content: string,
    mode: number | undefined,
  ) => Promise<void>;
  readonly now?: () => number;
  readonly stopping?: AbortSignal;
  readonly presentationWaitMs?: number;
  readonly log?: (message: string, details: Record<string, unknown>) => void;
}

interface Session {
  readonly key: string;
  leaseId: string | null;
  readonly scope: CoreTerminalClaudeHookScope;
  readonly sessionKey: string;
  readonly launchId: string;
  token: string | null;
  admittedMode: ApprovalMode;
  mode: ApprovalMode;
  turnEnded: boolean;
  planMode: boolean;
  sessionRules: ApprovalRule[];
  readonly workspaceRoot: string;
  readonly botHome: string | undefined;
  readonly protectedPaths: {
    readonly fileWrite: readonly string[];
    readonly writeOnly: readonly string[];
  };
  readonly advisories: {
    readonly codeGraph: boolean;
    readonly ledger: boolean;
  };
  turnCancelled: boolean;
  codeGraphBlockedThisTurn: boolean;
  botModesGovern: boolean;
  turn: AbortController;
  readonly closed: AbortController;
  observed: Promise<void>;
  readonly decisions: Map<string, Decision>;
  canonicalizer: ReturnType<typeof createApprovalCanonicalizer> | undefined;
  readonly policy:
    | { readonly kind: 'direct' }
    | {
        readonly kind: 'indirect';
        readonly binding: ClaudeTerminalIndirectPolicyBinding;
        invalid: boolean;
      };
}

type HookOutput = Record<string, CanopyJsonValue> | null;

type AnsweredChecks = Map<number, boolean>;

interface Decision {
  readonly turn: AbortController;
  readonly call: string;
  readonly answered: AnsweredChecks;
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

function toolCallDigest(payload: CanopyJsonValue): string {
  return createHash('sha256')
    .update(
      stableStringify(
        isRecord(payload) ? [payload.tool_name, payload.tool_input] : payload,
      ),
    )
    .digest('hex');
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

function terminalScope(
  session: Pick<Session, 'scope' | 'policy'>,
): CoreTerminalClaudeHookScope {
  const { scope, policy } = session;
  if (policy.kind === 'direct') return scope;
  const { policyWorkspaceId: projectId, targetWorktreeId } = policy.binding;
  return {
    projectId,
    worktreeId: worktreeIdForSavedReference(projectId, targetWorktreeId),
    chatId: scope.chatId,
  };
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

const STEERED_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'Bash',
]);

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
      return { kind: 'tool', toolName: 'Unknown' };
  }
}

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
  launchEnvironment(
    caller: CanopyCallerDescriptor,
    create: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly kind: string;
      readonly env: Readonly<Record<string, unknown>> | undefined;
    },
  ): Readonly<Record<string, string>> | undefined;
  botLaunchRoot(
    create: TerminalRootCreate & {
      readonly projectId: string;
      readonly worktreeId: string;
    },
  ): Promise<string | undefined>;
  cancelTurn(sessionKey: string, scope: CoreTerminalClaudeHookScope): void;
  leaseEnded(leaseId: string, reason: CanopyLeaseEnd): void;
  close(): void;
}

export function createClaudeTerminalHooks(
  options: ClaudeTerminalHooksOptions,
): ClaudeTerminalHooks {
  const sessions = new Map<string, Session>();
  const retired = new Set<string>();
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

  function cancelTurn(session: Session): void {
    session.turnCancelled = true;
    session.turn.abort(new Error('The owning turn was cancelled.'));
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

  const opening = new Map<string, Promise<unknown>>();
  const chatKey = (scope: CoreTerminalClaudeHookScope): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);

  function open(
    params: CoreTerminalClaudeSessionOpenParams,
    caller: CanopyCallerDescriptor,
    leaseId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ injectedEnv: string[] }> {
    const chat = chatKey(params.scope);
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
    const isBot = isClaudeTerminalBotScope(params.scope);
    const botHome = isBot
      ? await verifiedBotHome(params.scope, params.approval.workspaceRoot)
      : undefined;
    if (isBot && botHome === undefined)
      throw hookError(
        'core.terminal.claude.unsupportedScope',
        "This Bot isn't available, so the terminal can't start.",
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
    if (releasedLeases.has(leaseId) || signal.aborted)
      throw hookError(
        'core.terminal.claude.credentialsUnavailable',
        'The desktop went away while the terminal was opening.',
      );
    for (const session of predecessors())
      drop(session, 'The terminal was relaunched.');
    const session: Session = {
      key,
      leaseId,
      scope: params.scope,
      sessionKey: params.sessionKey,
      launchId: params.launchId,
      token,
      admittedMode: params.approval.mode,
      mode: params.approval.mode,
      turnEnded: false,
      planMode: params.approval.planMode,
      sessionRules,
      workspaceRoot: params.approval.workspaceRoot,
      botHome,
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

  async function verifiedBotHome(
    scope: { readonly projectId: string },
    workspaceRoot: string,
  ): Promise<string | undefined> {
    try {
      const home = await options.botHome?.(scope.projectId);
      return home !== undefined && (await realpath(workspaceRoot)) === home
        ? home
        : undefined;
    } catch {
      return undefined;
    }
  }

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

  async function evaluate(
    session: Session,
    check: ReturnType<typeof approvalCheckForClaudeTool>['check'],
  ): Promise<
    | { readonly outcome: 'allow' }
    | { readonly outcome: 'deny'; readonly message: string }
    | {
        readonly outcome: 'prompt';
        readonly unreadable: boolean;
      }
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
    if (evaluation.outcome === 'prompt')
      return { outcome: 'prompt', unreadable: tiers.forcePrompt };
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
      session.sessionRules = [...session.sessionRules, rule];
      if (!(await saveSessionRule(session, rule)))
        log('claude_terminal_session_rule_unsaved', {
          behavior: rule.behavior,
          targetKind: rule.target.kind,
        });
      return;
    }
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
    if (
      session.botHome !== undefined &&
      (await verifiedBotHome(session.scope, session.workspaceRoot)) !==
        session.botHome
    )
      return "This Bot isn't available, so this tool call is denied.";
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

  function stale(session: Session, turn: AbortController): boolean {
    return (
      turn.signal.aborted ||
      session.turnCancelled ||
      session.closed.signal.aborted
    );
  }

  async function refreshTurnMode(
    session: Session,
    turn: AbortController,
    newPrompt = false,
  ): Promise<void> {
    const previous = session.mode;
    const { projectId, worktreeId } = tabScope(session);
    const readMode = createDaemonStoredApprovalModes({
      getRepository: () => options.chatRepository?.(),
      approvalDefault: async () => {
        const workspaceId = await policyWorkspace(session);
        return workspaceId
          ? options.approvalDefault?.({ workspaceId, worktreeId })
          : undefined;
      },
    });
    const stored = await readMode({
      workspaceId: projectId,
      worktreeId,
      chatId: session.scope.chatId,
    });
    if (stale(session, turn)) return;
    session.mode = claudeTurnApprovalMode({
      stored,
      admitted:
        newPrompt && session.mode === previous
          ? session.admittedMode
          : session.mode,
      restricted: false,
    });
  }

  async function decideToolCall(
    session: Session,
    payload: CanopyJsonValue,
    turn: AbortController = session.turn,
    answered: AnsweredChecks = new Map(),
    retry?: AbortSignal,
  ): Promise<HookOutput> {
    if (stale(session, turn))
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
    const denied = (reason: string, stopTurn?: boolean): HookOutput => {
      if (graphTool && !stale(session, turn))
        session.codeGraphBlockedThisTurn = true;
      return preToolUse('deny', { reason, ...(stopTurn && { stopTurn }) });
    };
    const call = AbortSignal.any([
      ...(retry ? [retry] : []),
      turn.signal,
      AbortSignal.timeout(TOOL_CALL_DEADLINE_MS),
      ...(options.stopping ? [options.stopping] : []),
    ]);
    const allowed = (context: string | undefined): HookOutput =>
      stale(session, turn)
        ? denied('The owning turn was cancelled.')
        : preToolUse('allow', context ? { context } : {});

    const modeRefusal = await botModeRefusal(
      session,
      toolName,
      toolInput,
      toolUseId,
      call,
    );
    if (modeRefusal !== null) return denied(modeRefusal);
    if (
      session.botHome !== undefined &&
      toolName === APP_ADVISOR_TOOL_REGISTRY.watch_command.claudeToolName
    )
      return allowed(undefined);

    let advisory: string | undefined;
    if (
      retry === undefined &&
      session.advisories.codeGraph &&
      !session.codeGraphBlockedThisTurn &&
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
      if (facts && facts.context !== null) {
        if (!facts.orientationCurrent)
          return preToolUse('deny', { reason: facts.context });
        advisory = facts.context;
      }
    }
    const bookkeeping =
      session.planMode && isClaudePlanModeBookkeepingTool(toolName)
        ? CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT
        : undefined;
    if (session.mode !== 'ask') {
      await refreshTurnMode(session, turn);
      if (stale(session, turn)) return denied('The owning turn was cancelled.');
    }
    if (session.mode === 'full-access') return allowed(advisory ?? bookkeeping);

    const approval = approvalCheckForClaudeTool(
      toolName,
      rawInput,
      session.workspaceRoot,
      {
        toolFolder: await reportedToolFolder(
          stringField(payload, 'cwd'),
          session.workspaceRoot,
        ),
      },
    );
    if (approval.failClosedReason) return denied(approval.failClosedReason);
    const requirements = [approval, ...(approval.additionalRequirements ?? [])];
    for (;;) {
      let ask:
        | {
            readonly index: number;
            readonly requirement: (typeof requirements)[number];
            readonly unreadable: boolean;
          }
        | undefined;
      for (const [index, requirement] of requirements.entries()) {
        let verdict: Awaited<ReturnType<typeof evaluate>>;
        try {
          verdict = await evaluate(session, requirement.check);
        } catch {
          return denied(APPROVAL_CHECK_FAILED_MESSAGE);
        }
        if (verdict.outcome === 'deny') return denied(verdict.message);
        if (verdict.outcome === 'allow') {
          answered.delete(index);
          continue;
        }
        const seen = answered.get(index);
        if (seen !== undefined && (seen || !verdict.unreadable)) continue;
        ask ??= { index, requirement, unreadable: verdict.unreadable };
      }
      if (ask === undefined) break;
      const { requirement } = ask;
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
      await remember(session, decision, suggested);
      if (decision.behavior === 'deny')
        return denied(userDeniedMessage(decision.message), decision.stopTurn);
      answered.set(ask.index, ask.unreadable);
    }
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
        const { hookPayload } = params;
        const toolUseId = stringField(hookPayload, 'tool_use_id');
        if (toolUseId === undefined)
          return decideToolCall(session, hookPayload);
        const call = toolCallDigest(hookPayload);
        const known = session.decisions.get(toolUseId);
        if (known && known.call !== call)
          return preToolUse('deny', {
            reason:
              'Conflicting tool input reused an approval identity; denied by default.',
          });
        const turn = known?.turn ?? session.turn;
        const answered: AnsweredChecks = known?.answered ?? new Map();
        const deadline = AbortSignal.timeout(TOOL_CALL_DEADLINE_MS);
        const again = async (saved: HookOutput): Promise<HookOutput> => {
          if (!isAllow(saved)) return saved;
          const current = await decideToolCall(
            session,
            hookPayload,
            turn,
            answered,
            deadline,
          );
          return isAllow(current) ? saved : current;
        };
        const entry: Decision = {
          turn,
          call,
          answered,
          settled: false,
          output: known
            ? known.output.then(again)
            : decideToolCall(session, hookPayload, turn, answered),
        };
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
        entry.output.then(settle, settle);
        session.decisions.set(toolUseId, entry);
        trim();
        return entry.output;
      }
      case 'Stop':
      case 'StopFailure':
        session.turnEnded = true;
        return null;
      case 'UserPromptSubmit': {
        if (session.turnEnded || session.turnCancelled) {
          if (session.turn.signal.aborted) session.turn = new AbortController();
          session.turnEnded = false;
          session.turnCancelled = false;
          if (session.mode !== session.admittedMode)
            await refreshTurnMode(session, session.turn, true);
        }
        session.codeGraphBlockedThisTurn = false;
        if (session.botHome !== undefined)
          return params.botMemoryContext !== undefined
            ? additionalContext('UserPromptSubmit', params.botMemoryContext)
            : null;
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

  const PRESENTATION_WAIT_MS: Readonly<Record<string, number>> = {
    SessionStart: 3_000,
    UserPromptSubmit: 2_500,
    Stop: 8_000,
    StopFailure: 8_000,
    SubagentStop: 8_000,
    PostCompact: 8_000,
    SessionEnd: 8_000,
  };

  async function awaitPresentation(
    presented: Promise<boolean>,
    params: CoreTerminalClaudeHookParams,
  ): Promise<void> {
    const { hookEventName } = params;
    const toolName = stringField(params.hookPayload, 'tool_name');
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
          if (params.approvalMode !== undefined) {
            session.admittedMode = params.approvalMode;
            session.mode = params.approvalMode;
          }
          if (params.planMode !== undefined) session.planMode = params.planMode;
          if (params.sessionRules !== undefined) {
            try {
              session.sessionRules = params.sessionRules.map(
                fromPortableApprovalRule,
              );
            } catch {
              session.sessionRules = session.sessionRules.filter(
                (rule) => rule.behavior === 'deny',
              );
            }
          }
          if (params.turnCancelled) cancelTurn(session);
          return Promise.resolve({ applied: true });
        },
        'core.terminal.claude.session.close': async (params, context) => {
          await opening.get(chatKey(params.scope))?.catch(() => undefined);
          const session = sessionFor(
            context.caller,
            params.sessionKey,
            params.scope,
          );
          if (!session) return { applied: false };
          drop(session, 'The terminal session closed.');
          return { applied: true };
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
        !sameScope(terminalScope(session), {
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
      session.token = null;
      return { [options.tokenEnvVar]: token };
    },
    async botLaunchRoot(create) {
      const sessionKey = create.env?.[options.sessionKeyEnvVar];
      const chatId = create.env?.[options.chatIdEnvVar];
      if (
        create.kind !== 'managed' ||
        create.cwdRelativePath !== '' ||
        !isDesktopPeerCaller(create.caller) ||
        typeof sessionKey !== 'string' ||
        typeof chatId !== 'string'
      )
        return undefined;
      const { projectId, worktreeId } = create;
      const session = sessions.get(sessionKey);
      if (
        session?.botHome === undefined ||
        session.token === null ||
        !sameScope(session.scope, { projectId, worktreeId, chatId })
      )
        return undefined;
      const home = await verifiedBotHome(session.scope, session.workspaceRoot);
      return home === session.botHome ? home : undefined;
    },
    cancelTurn(sessionKey, scope) {
      const session = sessions.get(sessionKey);
      if (session && sameScope(session.scope, scope)) cancelTurn(session);
    },
    leaseEnded(leaseId, reason) {
      if (reason === 'released') keepRecent(releasedLeases, leaseId, 1_024);
      for (const session of Array.from(sessions.values())) {
        if (session.leaseId !== leaseId) continue;
        if (reason === 'released') drop(session, 'The desktop went away.');
        else {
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
