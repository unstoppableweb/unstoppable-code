import {
  AgentPortError,
  type AgentActionCall,
  type AgentActionErrorCode,
  type AgentChatDetail,
  type AgentEnvironmentPort,
  type AgentModelList,
  type AgentStartChatInput,
} from '@canopy/agent-actions';
import type {
  CanopyCallerDescriptor,
  CanopyGrantName,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import path from 'node:path';
import {
  inheritedDenyRules,
  isApprovalPolicyWithin,
  isRootWithin,
  startedChatApprovalMode,
  withDeniesOf,
} from '../approvals/approval-policy-dominance';
import type {
  ApprovalPolicySource,
  EffectiveApprovalPolicy,
} from '../approvals/effective-approval-policy';
import {
  callerBoundingApprovalMode,
  callerBoundingSessionApprovalRules,
  isApprovalModeDowngrade,
  reachableApprovalMode,
} from '../approvals/live-approval-modes';
import {
  FAIL_CLOSED_APPROVAL_MODE,
  type ApprovalMode,
  type ApprovalRule,
  type ClaudeTerminalTurnState,
} from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  daemonChatScopeDecided,
  daemonServesChatScope,
  ownerDecisionScope,
} from '../canopy-runtime/daemon-chat-scope-route';
import {
  desktopChatReader,
  LOCAL_DESKTOP_AUTHORITY_ID,
} from '../canopy-runtime/desktop-runtime-identity';
import {
  getApprovalSettingsRevision,
  getChatApprovalStateRevision,
} from '../approvals/rule-revisions';
import {
  type ChatSendAdmissionCheck,
  type ChatSendAdmissionTab,
} from '../services/chat-send-admission';
import {
  claudeTerminalTurnStates,
  isTerminalDrivenChat,
} from '../lib/terminal-driven-chat';

type DesktopAgentActionCall = AgentActionCall<CanopyInjectedToolRuntime>;

export type DesktopEnvironmentRuntime = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;

export interface DesktopEnvironmentPortDeps {
  runtime(): DesktopEnvironmentRuntime;
  listModels(call: DesktopAgentActionCall): Promise<AgentModelList>;
  listWorkEntries(workspaceId: string): Promise<readonly DesktopWorkEntry[]>;
  chatApprovalPolicy(
    chat: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
  ): Promise<DesktopChatApprovalPolicy>;
  callerChatApprovalPolicy?(
    chat: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
  ): Promise<DesktopChatApprovalPolicy>;
  effectiveApprovalPolicy(
    source: ApprovalPolicySource,
    call: DesktopAgentActionCall,
  ): Promise<EffectiveApprovalPolicy | undefined>;
  newChatApprovalMode(
    worktree: { workspaceId: string; worktreeId: string },
    call: DesktopAgentActionCall,
  ): Promise<ApprovalMode>;
  liveApprovalMode(
    chat: { workspaceId: string; worktreeId: string; chatId: string },
    mode: ApprovalMode,
    use: 'bound' | 'reach',
  ): ApprovalMode;
  callerSessionApprovalRules(
    chat: { workspaceId: string; worktreeId: string; chatId: string },
    rules: readonly ApprovalRule[],
  ): readonly ApprovalRule[];
  approvalSettingsRevision(): number;
  chatApprovalStateRevision(chat: {
    workspaceId: string;
    worktreeId: string;
    chatId: string;
  }): number;
  chatExecutionRoot(chat: {
    workspaceId: string;
    worktreeId: string;
    selectedRepoId?: string;
  }): Promise<string | undefined>;
  terminalDrivenChatIds(
    scope: { workspaceId: string; worktreeId: string },
    chatIds: readonly string[],
  ): Promise<readonly string[]>;
  terminalTurnStates(): Promise<
    (chat: {
      workspaceId: string;
      worktreeId: string;
      chatId: string;
    }) => ClaudeTerminalTurnState | undefined
  >;
}

export class UnreadApprovalsError extends AgentPortError {}

function approvalsConflict(message: string, read: boolean): AgentPortError {
  return read
    ? new AgentPortError('authorization_conflict', message)
    : new UnreadApprovalsError('authorization_conflict', message);
}

function hasPathTarget(target: ApprovalRule['target']): boolean {
  return (
    target.kind === 'file-write' ||
    (target.kind === 'browser-upload' && target.path !== undefined)
  );
}

export function terminalChatRefusal(chatId: string): string {
  return `Chat ${chatId} runs in a Claude Code terminal, which agents cannot message yet.`;
}

export interface DesktopChatApprovalPolicy {
  mode: ApprovalMode;
  tabMode?: ApprovalMode;
  sessionRules: readonly ApprovalRule[];
  root?: string;
  selectedRepoId?: string;
}

interface StartContext {
  caller: DesktopChatApprovalPolicy;
  defaultMode: ApprovalMode;
  root: string | undefined;
  bound: string | undefined;
  boundPolicy: EffectiveApprovalPolicy | undefined;
  denies: readonly ApprovalRule[];
  startedPolicy: EffectiveApprovalPolicy | undefined;
}

function withMode(
  policy: EffectiveApprovalPolicy | undefined,
  mode: ApprovalMode,
): EffectiveApprovalPolicy | undefined {
  return policy && { ...policy, mode };
}

export interface DesktopAgentMessageAdmission {
  check: ChatSendAdmissionCheck;
  refusal(): AgentPortError | undefined;
}

export interface DesktopEnvironmentPort extends AgentEnvironmentPort<CanopyInjectedToolRuntime> {
  agentMessageAdmission(
    targetChat: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
    sent?: ChatSendAdmissionTab,
  ): Promise<DesktopAgentMessageAdmission>;
  agentChatStartAdmission(
    task: { workspaceId: string; worktreeId: string },
    firstMessage: boolean,
    call: DesktopAgentActionCall,
    newWorktree?: boolean,
  ): Promise<{ approvalMode: ApprovalMode; selectedRepoId?: string }>;
  agentChatStartPrecheck(
    targetWorkspaceId: string,
    call: DesktopAgentActionCall,
  ): Promise<void>;
  agentStartedChatMessageAdmission(
    target: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
  ): Promise<void>;
}

interface SendAdmissionGuard {
  targetPolicy: DesktopChatApprovalPolicy;
  settingsRevision: number;
  callerRevision: number | undefined;
  contained: () => boolean;
  refusal: () => string;
}

const APPROVAL_MODE_NAMES: Readonly<Record<ApprovalMode, string>> = {
  ask: 'Ask',
  auto: 'Auto',
  'full-access': 'Full Access',
};

function containmentRefusal(
  chatId: string,
  state:
    | { unreadable: 'caller' | 'target' }
    | { target: ApprovalMode; bound: ApprovalMode },
): string {
  if ('unreadable' in state) {
    return state.unreadable === 'caller'
      ? `This chat's tool approvals could not be read in full, so it cannot message chat ${chatId}. A rule, setting or folder they depend on could not be resolved.`
      : `Chat ${chatId}'s tool approvals could not be read in full, so this chat cannot message it. A rule, setting or folder they depend on could not be resolved.`;
  }
  if (isApprovalModeDowngrade(state.target, state.bound)) {
    return `Chat ${chatId} can run in ${APPROVAL_MODE_NAMES[state.target]}, but this chat is limited to ${APPROVAL_MODE_NAMES[state.bound]} now, so this chat cannot message it.`;
  }
  return `Chat ${chatId} holds tool approvals this chat doesn't, or lacks a deny rule this chat has, so this chat cannot message it.`;
}

function tabHoldsPolicy(
  tab: ChatSendAdmissionTab,
  policy: DesktopChatApprovalPolicy,
): boolean {
  return (
    (tab.approvalMode || undefined) === policy.tabMode &&
    (tab.selectedRepoId || undefined) === policy.selectedRepoId &&
    JSON.stringify(tab.sessionApprovalRules ?? []) ===
      JSON.stringify(policy.sessionRules)
  );
}

export interface DesktopWorkEntry {
  entryId: string;
  title: string;
  createdAt: string;
}

const READ_GRANTS: CanopyGrantName[] = [
  'core.workspace.read',
  'core.worktree.read',
  'core.chat.read',
];
const PAGE_SIZE = 100;

export function agentActionCaller(
  call: DesktopAgentActionCall,
  grants: CanopyGrantName[],
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${call.scope?.chatId ?? 'unscoped'}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants,
  };
}

const ERROR_CODES: Partial<
  Record<CanopyOperationError['payload']['kind'], AgentActionErrorCode>
> = {
  invalid_argument: 'invalid_payload',
  not_found: 'not_found',
  permission_denied: 'authorization_conflict',
  unauthenticated: 'authentication_failed',
  conflict: 'stale_ui_state',
  failed_precondition: 'invalid_target',
  capability_unavailable: 'missing_capability',
  deadline_exceeded: 'timeout',
  unavailable: 'surface_unavailable',
  resource_exhausted: 'quota_exceeded',
};

export function toAgentPortError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const code = ERROR_CODES[error.payload.kind];
  if (!code) return error;
  return new AgentPortError(
    code,
    error.payload.message,
    error.payload.retry.kind !== 'never',
  );
}

async function viaDispatcher<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toAgentPortError(error);
  }
}

function textOfBlocks(blocks: readonly unknown[]): string {
  return blocks
    .flatMap((block) =>
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('\n')
    .trim();
}

type ChatListItem = CanopyQueryResult<'core.chat.list'>['items'][number];

export function createDesktopChatMetadataLookup(
  deps: Pick<DesktopEnvironmentPortDeps, 'runtime' | 'listWorkEntries'>,
): {
  findChatInWorktree(
    this: void,
    scope: { workspaceId: string; worktreeId: string },
    chatId: string,
    call: DesktopAgentActionCall,
  ): Promise<ChatListItem | null>;
  findChat(
    this: void,
    workspaceId: string,
    chatId: string,
    call: DesktopAgentActionCall,
  ): Promise<ChatListItem | null>;
  coworkEntries(
    this: void,
    workspaceId: string,
    call: DesktopAgentActionCall,
    requireWorkspace?: boolean,
  ): Promise<readonly DesktopWorkEntry[] | null>;
  isCoworkWorkspace(
    this: void,
    workspaceId: string,
    call: DesktopAgentActionCall,
    requireWorkspace?: boolean,
  ): Promise<boolean>;
} {
  const readOptions = (
    call: DesktopAgentActionCall,
  ): { caller: CanopyCallerDescriptor } => ({
    caller: agentActionCaller(call, READ_GRANTS),
  });

  async function findChatInWorktree(
    scope: { workspaceId: string; worktreeId: string },
    chatId: string,
    call: DesktopAgentActionCall,
  ): Promise<ChatListItem | null> {
    let cursor: string | undefined;
    do {
      const page = await deps.runtime().query(
        'core.chat.list',
        {
          scope,
          pageSize: PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
        readOptions(call),
      );
      const found = page.items.find((item) => item.chatId === chatId);
      if (found) return found;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return null;
  }

  async function isCoworkWorkspace(
    workspaceId: string,
    call: DesktopAgentActionCall,
    requireWorkspace = false,
  ): Promise<boolean> {
    const workspace = await viaDispatcher(() =>
      deps
        .runtime()
        .query(
          'core.workspace.get',
          { scope: { workspaceId }, workspaceId },
          readOptions(call),
        ),
    ).catch((error: unknown) => {
      if (
        !requireWorkspace &&
        error instanceof AgentPortError &&
        error.code === 'not_found'
      ) {
        return null;
      }
      throw error;
    });
    return workspace?.kind === 'cowork';
  }

  async function coworkEntries(
    workspaceId: string,
    call: DesktopAgentActionCall,
    requireWorkspace = false,
  ): Promise<readonly DesktopWorkEntry[] | null> {
    return (await isCoworkWorkspace(workspaceId, call, requireWorkspace))
      ? deps.listWorkEntries(workspaceId)
      : null;
  }

  async function findChat(
    workspaceId: string,
    chatId: string,
    call: DesktopAgentActionCall,
  ): Promise<ChatListItem | null> {
    const runtime = deps.runtime();
    const worktreeIds: string[] = [];
    if (call.scope?.workspaceId === workspaceId) {
      worktreeIds.push(call.scope.worktreeId);
    }
    const entries = await coworkEntries(workspaceId, call);
    for (const entry of entries ?? []) {
      if (!worktreeIds.includes(entry.entryId)) worktreeIds.push(entry.entryId);
    }
    if (!entries) {
      let worktreeCursor: string | undefined;
      do {
        const page = await runtime.query(
          'core.worktree.list',
          {
            scope: { workspaceId },
            pageSize: PAGE_SIZE,
            ...(worktreeCursor ? { cursor: worktreeCursor } : {}),
          },
          readOptions(call),
        );
        for (const worktree of page.items) {
          if (!worktreeIds.includes(worktree.worktreeId)) {
            worktreeIds.push(worktree.worktreeId);
          }
        }
        worktreeCursor = page.nextCursor ?? undefined;
      } while (worktreeCursor);
    }
    for (const worktreeId of worktreeIds) {
      const found = await findChatInWorktree(
        { workspaceId, worktreeId },
        chatId,
        call,
      );
      if (found) return found;
    }
    return null;
  }

  return { findChat, findChatInWorktree, coworkEntries, isCoworkWorkspace };
}

export function createDesktopEnvironmentPort(
  deps: DesktopEnvironmentPortDeps,
): DesktopEnvironmentPort {
  const readOptions = (
    call: DesktopAgentActionCall,
  ): { caller: CanopyCallerDescriptor } => ({
    caller: agentActionCaller(call, READ_GRANTS),
  });

  const { findChat } = createDesktopChatMetadataLookup(deps);

  async function lastResponse(
    chat: ChatListItem,
    call: DesktopAgentActionCall,
  ): Promise<string | undefined> {
    if (chat.worktreeId === null || chat.state === 'archived') return undefined;
    try {
      const page = await deps.runtime().query(
        'core.chat.transcript.page',
        {
          scope: {
            workspaceId: chat.workspaceId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
          },
        },
        readOptions(call),
      );
      const text = page.messages
        .filter((message) => message.role === 'assistant')
        .map((message) => textOfBlocks(message.blocks))
        .filter(Boolean);
      return text[text.length - 1] || undefined;
    } catch {
      return undefined;
    }
  }

  async function startedChatRootBound(
    callerPolicy: DesktopChatApprovalPolicy,
    worktree: { workspaceId: string; worktreeId: string },
    placement: AgentStartChatInput['placement'],
    call: DesktopAgentActionCall,
  ): Promise<string | undefined> {
    if (placement !== 'new_worktree') return callerPolicy.root;
    const scope = call.scope;
    if (!scope || !callerPolicy.root) return undefined;
    const [callerBase, targetBase] = await Promise.all([
      deps.chatExecutionRoot({
        workspaceId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      }),
      deps.chatExecutionRoot(worktree),
    ]);
    if (
      !callerBase ||
      !targetBase ||
      !isRootWithin(callerBase, callerPolicy.root)
    ) {
      return undefined;
    }
    return path.join(targetBase, path.relative(callerBase, callerPolicy.root));
  }

  function effectivePolicyOf(
    chat: { workspaceId: string; worktreeId: string },
    policy: DesktopChatApprovalPolicy,
    call: DesktopAgentActionCall,
  ): Promise<EffectiveApprovalPolicy | undefined> {
    return deps.effectiveApprovalPolicy(
      {
        projectId: chat.workspaceId,
        worktreeId: chat.worktreeId,
        mode: policy.mode,
        sessionRules: policy.sessionRules,
        ...(policy.root ? { workspaceRoot: policy.root } : {}),
      },
      call,
    );
  }

  async function startContext(
    worktree: { workspaceId: string; worktreeId: string },
    placement: AgentStartChatInput['placement'],
    call: DesktopAgentActionCall,
  ): Promise<StartContext> {
    const defaultMode = await deps.newChatApprovalMode(
      { workspaceId: worktree.workspaceId, worktreeId: worktree.worktreeId },
      call,
    );
    const caller = await callerApprovalPolicy(call);
    const selectedRepoId = caller.selectedRepoId;
    const [root, bound] = await Promise.all([
      deps.chatExecutionRoot({
        ...worktree,
        ...(selectedRepoId ? { selectedRepoId } : {}),
      }),
      startedChatRootBound(caller, worktree, placement, call),
    ]);
    const scope = call.scope;
    const [callerPolicy, carriedPolicy] = await Promise.all([
      scope ? effectivePolicyOf(scope, caller, call) : undefined,
      placement === 'new_worktree' && bound
        ? effectivePolicyOf(worktree, { ...caller, root: bound }, call)
        : undefined,
    ]);
    const boundPolicy =
      callerPolicy &&
      (placement === 'new_worktree'
        ? carriedPolicy && withDeniesOf(carriedPolicy, callerPolicy)
        : callerPolicy);
    const denies = boundPolicy
      ? inheritedDenyRules(
          ...(callerPolicy ? [callerPolicy] : []),
          ...(carriedPolicy ? [carriedPolicy] : []),
        )
      : [];
    const startedPolicy =
      boundPolicy && root
        ? await effectivePolicyOf(
            worktree,
            { mode: caller.mode, sessionRules: denies, root },
            call,
          )
        : undefined;
    return {
      caller,
      defaultMode,
      root,
      bound,
      boundPolicy,
      denies,
      startedPolicy,
    };
  }

  function liveCallerMode(
    mode: ApprovalMode,
    call: DesktopAgentActionCall,
  ): ApprovalMode {
    return call.scope ? deps.liveApprovalMode(call.scope, mode, 'bound') : mode;
  }

  function startedChatPolicy(
    context: StartContext,
    call: DesktopAgentActionCall,
  ): DesktopChatApprovalPolicy {
    const { caller, root, bound } = context;
    const selectedRepoId = caller.selectedRepoId;
    if (!root || !bound || !caller.root || !isRootWithin(bound, root)) {
      throw approvalsConflict(
        "The new chat would run outside this chat's folder.",
        root !== undefined && bound !== undefined && caller.root !== undefined,
      );
    }
    const callerMode = liveCallerMode(caller.mode, call);
    const mode = startedChatApprovalMode(callerMode, context.defaultMode);
    if (
      !isApprovalPolicyWithin(
        withMode(context.startedPolicy, mode),
        withMode(context.boundPolicy, callerMode),
      )
    ) {
      throw approvalsConflict(
        'The new chat would run with broader tool approvals than this chat.',
        context.startedPolicy !== undefined &&
          context.boundPolicy !== undefined,
      );
    }
    return {
      mode,
      sessionRules: context.denies,
      root,
      ...(selectedRepoId ? { selectedRepoId } : {}),
    };
  }

  function assertReservedChatWithin(
    reserved: DesktopChatApprovalPolicy,
    reservedPolicy: EffectiveApprovalPolicy | undefined,
    target: { workspaceId: string; worktreeId: string; chatId: string },
    context: StartContext,
    call: DesktopAgentActionCall,
  ): void {
    const started = startedChatPolicy(context, call);
    if (
      reserved.selectedRepoId !== started.selectedRepoId ||
      !isApprovalPolicyWithin(
        withMode(
          reservedPolicy,
          deps.liveApprovalMode(target, reserved.mode, 'reach'),
        ),
        withMode(
          context.boundPolicy,
          liveCallerMode(context.caller.mode, call),
        ),
      )
    ) {
      throw approvalsConflict(
        'The new chat would run with broader tool approvals than this chat.',
        reservedPolicy !== undefined,
      );
    }
  }

  async function callerApprovalPolicy(
    call: DesktopAgentActionCall,
  ): Promise<DesktopChatApprovalPolicy> {
    const scope = call.scope;
    if (!scope) return { mode: FAIL_CLOSED_APPROVAL_MODE, sessionRules: [] };
    const policy = await (deps.callerChatApprovalPolicy?.(scope, call) ??
      deps.chatApprovalPolicy(scope, call));
    return {
      ...policy,
      sessionRules: deps.callerSessionApprovalRules(scope, policy.sessionRules),
    };
  }

  function startedChatReads(
    target: { workspaceId: string; worktreeId: string; chatId: string },
    placement: AgentStartChatInput['placement'],
    call: DesktopAgentActionCall,
  ): Promise<
    readonly [
      StartContext,
      readonly [DesktopChatApprovalPolicy, EffectiveApprovalPolicy | undefined],
    ]
  > {
    return Promise.all([
      startContext(target, placement, call),
      deps
        .chatApprovalPolicy(target, call)
        .then(
          async (policy) =>
            [policy, await effectivePolicyOf(target, policy, call)] as const,
        ),
    ]);
  }

  async function agentStartedChatMessageAdmission(
    target: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
  ): Promise<void> {
    const [sending, [reserved, reservedPolicy]] = await startedChatReads(
      target,
      'new_worktree',
      call,
    );
    assertReservedChatWithin(reserved, reservedPolicy, target, sending, call);
  }

  function callerApprovalRevision(
    call: DesktopAgentActionCall,
  ): number | undefined {
    return call.scope ? deps.chatApprovalStateRevision(call.scope) : undefined;
  }

  async function messageGuard(
    targetChat: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
  ): Promise<SendAdmissionGuard> {
    const settingsRevision = deps.approvalSettingsRevision();
    const callerRevision = callerApprovalRevision(call);
    const [callerPolicy, targetPolicy] = await Promise.all([
      callerApprovalPolicy(call),
      deps.chatApprovalPolicy(targetChat, call),
    ]);
    const scope = call.scope;
    const [callerEffective, targetEffective] = await Promise.all([
      scope ? effectivePolicyOf(scope, callerPolicy, call) : undefined,
      effectivePolicyOf(targetChat, targetPolicy, call),
    ]);
    const reach = (): ApprovalMode =>
      deps.liveApprovalMode(targetChat, targetPolicy.mode, 'reach');
    const bound = (): ApprovalMode => liveCallerMode(callerPolicy.mode, call);
    const contained = (): boolean =>
      isApprovalPolicyWithin(
        withMode(targetEffective, reach()),
        withMode(callerEffective, bound()),
      );
    const refusal = (): string =>
      containmentRefusal(
        targetChat.chatId,
        callerEffective && targetEffective
          ? { target: reach(), bound: bound() }
          : { unreadable: callerEffective ? 'target' : 'caller' },
      );
    if (!contained()) {
      throw approvalsConflict(
        refusal(),
        callerEffective !== undefined && targetEffective !== undefined,
      );
    }
    return {
      targetPolicy,
      settingsRevision,
      callerRevision,
      contained,
      refusal,
    };
  }

  function staleReads(
    tab: ChatSendAdmissionTab,
    guard: SendAdmissionGuard,
    chatId: string,
    call: DesktopAgentActionCall,
  ): string[] {
    return [
      ...(tabHoldsPolicy(tab, guard.targetPolicy)
        ? []
        : [`chat ${chatId}'s tool approvals`]),
      ...(deps.approvalSettingsRevision() === guard.settingsRevision
        ? []
        : ['the approval settings']),
      ...(callerApprovalRevision(call) === guard.callerRevision
        ? []
        : ["this chat's tool approvals"]),
    ];
  }

  async function agentMessageAdmission(
    targetChat: { workspaceId: string; worktreeId: string; chatId: string },
    call: DesktopAgentActionCall,
    sent?: ChatSendAdmissionTab,
  ): Promise<DesktopAgentMessageAdmission> {
    const [terminal, terminalTurnState] = await Promise.all([
      deps.terminalDrivenChatIds(
        {
          workspaceId: targetChat.workspaceId,
          worktreeId: targetChat.worktreeId,
        },
        [targetChat.chatId],
      ),
      deps.terminalTurnStates(),
    ]);
    const terminalRefusal = terminalChatRefusal(targetChat.chatId);
    if (terminal.includes(targetChat.chatId)) {
      throw new AgentPortError('invalid_target', terminalRefusal);
    }
    const guard = await messageGuard(targetChat, call);
    let refused: AgentPortError | undefined;
    const admission: DesktopAgentMessageAdmission = {
      check: (tab): string | undefined => {
        if (isTerminalDrivenChat(tab, terminalTurnState(targetChat))) {
          refused = new AgentPortError('invalid_target', terminalRefusal);
          return terminalRefusal;
        }
        const stale = staleReads(tab, guard, targetChat.chatId, call);
        if (stale.length === 0 && guard.contained()) return undefined;
        refused =
          stale.length === 0
            ? new AgentPortError('authorization_conflict', guard.refusal())
            : new AgentPortError(
                'stale_ui_state',
                `The message to chat ${targetChat.chatId} was not sent because ${stale.join(' and ')} changed while it was checked. Try again.`,
                true,
              );
        return refused.message;
      },
      refusal: () => refused,
    };
    if (
      sent &&
      admission.check({
        ...sent,
        approvalMode:
          sent.approvalMode === undefined ||
          sent.approvalMode === guard.targetPolicy.mode
            ? guard.targetPolicy.tabMode
            : sent.approvalMode,
        selectedRepoId:
          sent.selectedRepoId ?? guard.targetPolicy.selectedRepoId,
        sessionApprovalRules: sent.sessionApprovalRules ?? [
          ...guard.targetPolicy.sessionRules,
        ],
      }) !== undefined
    ) {
      throw (
        admission.refusal() ??
        new AgentPortError('authorization_conflict', guard.refusal())
      );
    }
    return admission;
  }

  async function agentChatStartAdmission(
    task: { workspaceId: string; worktreeId: string },
    firstMessage: boolean,
    call: DesktopAgentActionCall,
    newWorktree = false,
  ): Promise<{ approvalMode: ApprovalMode; selectedRepoId?: string }> {
    const defaultMode = await deps.newChatApprovalMode(task, call);
    const caller = await callerApprovalPolicy(call);
    const approvalMode = startedChatApprovalMode(
      liveCallerMode(caller.mode, call),
      defaultMode,
    );
    if (!firstMessage) return { approvalMode };
    const scope = call.scope;
    const carried = newWorktree && scope?.workspaceId === task.workspaceId;
    const selectedRepoId = carried ? caller.selectedRepoId : undefined;
    const [root, bound] = await Promise.all([
      deps.chatExecutionRoot({
        ...task,
        ...(selectedRepoId ? { selectedRepoId } : {}),
      }),
      carried
        ? startedChatRootBound(caller, task, 'new_worktree', call)
        : undefined,
    ]);
    const [callerEffective, carriedEffective, startedEffective] =
      await Promise.all([
        scope ? effectivePolicyOf(scope, caller, call) : undefined,
        bound
          ? effectivePolicyOf(task, { ...caller, root: bound }, call)
          : undefined,
        root
          ? effectivePolicyOf(
              task,
              { mode: approvalMode, sessionRules: [], root },
              call,
            )
          : undefined,
      ]);
    const callerBound = carried
      ? callerEffective &&
        carriedEffective &&
        withDeniesOf(carriedEffective, callerEffective)
      : callerEffective;
    if (
      !isApprovalPolicyWithin(
        startedEffective,
        withMode(callerBound, liveCallerMode(caller.mode, call)),
      )
    ) {
      throw new AgentPortError(
        'authorization_conflict',
        'The new chat would run with broader tool approvals than this chat.',
      );
    }
    return { approvalMode, ...(selectedRepoId ? { selectedRepoId } : {}) };
  }

  async function agentChatStartPrecheck(
    targetWorkspaceId: string,
    call: DesktopAgentActionCall,
  ): Promise<void> {
    const scope = call.scope;
    if (!scope) return;
    const caller = await callerApprovalPolicy(call);
    if (targetWorkspaceId !== scope.workspaceId) {
      const own = await effectivePolicyOf(scope, caller, call);
      if (
        liveCallerMode(caller.mode, call) !== 'full-access' ||
        caller.sessionRules.some((rule) => rule.behavior === 'deny') ||
        (own !== undefined && inheritedDenyRules(own).length > 0)
      )
        throw new AgentPortError(
          'authorization_conflict',
          "A first message in a new task in another project needs this chat's approvals to be Full Access with no deny rules. Create the task without initialMessage instead.",
        );
      return;
    }
    const [policy, probed] = await Promise.all([
      effectivePolicyOf(scope, caller, call),
      caller.root
        ? effectivePolicyOf(
            scope,
            { ...caller, root: path.join(caller.root, '.relative-deny-probe') },
            call,
          )
        : undefined,
    ]);
    const anchoredElsewhere = new Set(
      (probed ? inheritedDenyRules(probed) : []).map((rule) =>
        JSON.stringify(rule.target),
      ),
    );
    const relativeDeny = (policy ? inheritedDenyRules(policy) : []).some(
      (rule) =>
        hasPathTarget(rule.target) &&
        probed !== undefined &&
        !anchoredElsewhere.has(JSON.stringify(rule.target)),
    );
    if (
      caller.sessionRules.some((rule) => rule.behavior === 'deny') ||
      relativeDeny
    )
      throw new AgentPortError(
        'authorization_conflict',
        'This chat has session or relative-path deny rules that a new chat cannot start with, so it cannot start a chat with a first message. Create the task without initialMessage instead.',
      );
  }

  return {
    query: (name, params, call) =>
      viaDispatcher(() =>
        deps.runtime().query(name, params, readOptions(call)),
      ),
    getChat: async (input, call): Promise<AgentChatDetail | null> => {
      const chat = await viaDispatcher(() =>
        findChat(input.scope.workspaceId, input.chatId, call),
      ).catch((error: unknown) => {
        if (error instanceof AgentPortError && error.code === 'not_found') {
          return null;
        }
        throw error;
      });
      if (!chat) return null;
      const [response, terminalDriven] = await Promise.all([
        lastResponse(chat, call),
        chat.worktreeId === null || chat.state === 'archived'
          ? Promise.resolve(false)
          : deps
              .terminalDrivenChatIds(
                { workspaceId: chat.workspaceId, worktreeId: chat.worktreeId },
                [chat.chatId],
              )
              .then((ids) => ids.includes(chat.chatId)),
      ]);
      return {
        chatId: chat.chatId,
        workspaceId: chat.workspaceId,
        worktreeId: chat.worktreeId,
        title: chat.title,
        state: chat.state,
        modelId: chat.modelId ?? null,
        ...(response ? { lastResponse: response } : {}),
        ...(terminalDriven
          ? {
              messageable: false,
              unmessageableReason: terminalChatRefusal(chat.chatId),
            }
          : {}),
      };
    },
    unmessageableChatIds: (input) =>
      deps.terminalDrivenChatIds(input.scope, input.chatIds),
    startChat: (): Promise<never> =>
      Promise.reject(
        new AgentPortError('unsupported_action', 'chat.create was removed.'),
      ),
    postMessage: (): Promise<never> =>
      Promise.reject(
        new AgentPortError(
          'unsupported_action',
          'chat.send_message was removed.',
        ),
      ),
    listModels: (_input, call) => deps.listModels(call),
    callerDepth: () => Promise.resolve(0),
    agentMessageAdmission,
    agentChatStartAdmission,
    agentChatStartPrecheck,
    agentStartedChatMessageAdmission,
  };
}

const AGENT_ACTIONS_TURN_READER = desktopChatReader('agent-actions');

type ChatTarget = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
};

async function readDaemonRunningTurn(
  target: ChatTarget,
  runtime: () => DesktopEnvironmentRuntime,
): Promise<{ userMessageId: string; automation?: true } | undefined> {
  const { runningTurns } = await runtime().query(
    'core.chat.queue.snapshot.get',
    {
      scope: { workspaceId: target.projectId, worktreeId: target.worktreeId },
      runningTurnsOnly: true,
    },
    { caller: AGENT_ACTIONS_TURN_READER },
  );
  return runningTurns?.find(({ chatId }) => chatId === target.chatId);
}

export async function daemonRunningTurnMessageId(
  target: ChatTarget,
  runtime: () => DesktopEnvironmentRuntime = getDesktopCanopyRuntime,
): Promise<string | undefined> {
  return (await readDaemonRunningTurn(target, runtime))?.userMessageId;
}

export async function runningAutomationQueueTurn(
  target: ChatTarget,
  runtime: () => DesktopEnvironmentRuntime = getDesktopCanopyRuntime,
): Promise<boolean> {
  const { runsHostedAutomationTurn } =
    await import('../services/hosted-automation-turn');
  if (runsHostedAutomationTurn(target)) return true;
  if (
    !daemonServesChatScope(target) &&
    daemonChatScopeDecided(ownerDecisionScope(target))
  )
    return false;
  return (await readDaemonRunningTurn(target, runtime))?.automation === true;
}

export async function resolveDesktopTurnKey(
  call: DesktopAgentActionCall,
  runtime: () => DesktopEnvironmentRuntime = getDesktopCanopyRuntime,
): Promise<string | undefined> {
  const scope = call.scope;
  if (!scope) return undefined;
  const target = {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
  const queued = await readDaemonRunningTurn(target, runtime).then(
    (turn) => turn?.userMessageId,
    () => undefined,
  );
  if (queued) return `${scope.chatId}:${queued}`;
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  const terminal = getClaudeTerminalSessionService().runningTurnUserMessageId(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  return terminal ? `${scope.chatId}:${terminal}` : undefined;
}

const defaultDeps: DesktopEnvironmentPortDeps = {
  runtime: getDesktopCanopyRuntime,
  listModels: async (call): Promise<AgentModelList> => {
    const [{ buildProjectedModelCatalog }, { resolveAiCreditsScopeOwner }] =
      await Promise.all([
        import('../remote-projection/model-catalog-projection'),
        import('../agents/work-owner'),
      ]);
    const owner = call.scope
      ? await resolveAiCreditsScopeOwner(
          {
            kind: 'work',
            projectId: call.scope.workspaceId,
            worktreeId: call.scope.worktreeId,
            chatId: call.scope.chatId,
          },
          { askOnce: true },
        )
      : undefined;
    const { resolveCatalogAgentDefaultModel } =
      await import('../agents/agent-default-model');
    const models = buildProjectedModelCatalog(undefined, {
      cursor: true,
      antigravity: true,
      copilot: true,
      opencode: true,
      owner,
      agentDefaultModel: call.scope
        ? await resolveCatalogAgentDefaultModel(call.scope.workspaceId)
        : undefined,
    });
    if (call.scope && owner) {
      const { projectPersistentCreationChoices } =
        await import('../agent-messaging/creation-model');
      await projectPersistentCreationChoices(models, {
        projectId: call.scope.workspaceId,
        worktreeId: call.scope.worktreeId,
      });
    }
    return {
      models,
      defaultModelId: models.find((model) => model.isDefault)?.id ?? null,
    };
  },
  listWorkEntries: async (workspaceId) => {
    const { listWorkEntryChatSummaries } =
      await import('../lib/cowork-work-entries');
    const entries = await listWorkEntryChatSummaries(workspaceId);
    return entries.map((entry) => ({
      entryId: entry.entryId,
      title: entry.title,
      createdAt: entry.createdAt,
    }));
  },
  chatApprovalPolicy: async (chat): Promise<DesktopChatApprovalPolicy> => {
    const { resolveWorktreeChatApprovalPolicy } =
      await import('../services/chat-service');
    return resolveWorktreeChatApprovalPolicy({
      projectId: chat.workspaceId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    });
  },
  effectiveApprovalPolicy: async (
    source,
  ): Promise<EffectiveApprovalPolicy | undefined> => {
    const { effectiveApprovalPolicy } =
      await import('../approvals/effective-approval-policy');
    return effectiveApprovalPolicy(source);
  },
  newChatApprovalMode: async (worktree, call): Promise<ApprovalMode> => {
    const { resolvePersistedApprovalMode } =
      await import('../lib/approval-mode-resolution');
    const mode = await resolvePersistedApprovalMode(
      worktree.workspaceId,
      worktree.worktreeId,
    );
    if (mode !== 'full-access') return mode;
    const { botModeStartedChatMode } =
      await import('../app-advisor/bot-mode-gate');
    return botModeStartedChatMode(mode, call.host.botModeChat);
  },
  liveApprovalMode: (chat, mode, use): ApprovalMode =>
    (use === 'bound' ? callerBoundingApprovalMode : reachableApprovalMode)(
      chat.workspaceId,
      chat.worktreeId,
      chat.chatId,
      mode,
    ),
  callerSessionApprovalRules: (chat, rules): readonly ApprovalRule[] =>
    callerBoundingSessionApprovalRules(
      chat.workspaceId,
      chat.worktreeId,
      chat.chatId,
      rules,
    ),
  approvalSettingsRevision: getApprovalSettingsRevision,
  chatApprovalStateRevision: (chat): number =>
    getChatApprovalStateRevision({
      projectId: chat.workspaceId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    }),
  chatExecutionRoot: async (chat): Promise<string | undefined> => {
    const { resolveChatExecutionRoot } =
      await import('../services/chat-service');
    return resolveChatExecutionRoot(
      { projectId: chat.workspaceId, worktreeId: chat.worktreeId },
      chat.selectedRepoId,
    );
  },
  terminalDrivenChatIds: async (scope, chatIds): Promise<readonly string[]> => {
    const { listTerminalDrivenChatIds } =
      await import('../services/chat-service');
    return listTerminalDrivenChatIds(
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      chatIds,
    );
  },
  terminalTurnStates: async () => {
    const read = await claudeTerminalTurnStates();
    return (chat) =>
      read({
        projectId: chat.workspaceId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      });
  },
};

export function desktopEnvironmentPortDeps(
  overrides: Partial<DesktopEnvironmentPortDeps> = {},
): DesktopEnvironmentPortDeps {
  return { ...defaultDeps, ...overrides };
}
