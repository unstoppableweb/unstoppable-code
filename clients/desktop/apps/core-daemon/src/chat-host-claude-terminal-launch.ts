import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  fromPortableApprovalRule,
  toPortableApprovalRule,
} from '@canopy/core-runtime/node/agent/approvals';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  isInputLedger,
  observeInputDelivery,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_TERMINAL_CLAUDE_LAUNCH_HANDOFF_MAX_CHARS,
  CORE_TERMINAL_CLAUDE_LAUNCH_INSTRUCTION_DEFINITIONS,
  CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES,
  CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE,
  CORE_TERMINAL_CLAUDE_NO_SESSION_KEY,
  CoreApprovalStoredRuleSchema,
  CoreTerminalClaudePluginSelectionsSchema,
  type CoreApprovalStoredRule,
  type CoreClaudeTerminalScope,
  type CoreClaudeTerminalState,
  type CoreTerminalClaudeLaunchParams,
  type CoreTerminalClaudeLaunchResult,
  type CoreTerminalClaudeLaunchSeedTab,
  type CoreTerminalClaudeLaunchSettleParams,
  type CoreTerminalClaudeLaunchSettleResult,
  type CoreTerminalClaudeLostReason,
  type CoreTerminalClaudeLostStatus,
  type CoreTerminalClaudeRuntimeState,
} from '@canopy/protocol/canopy-core';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { isRetiredPlanChatScope } from '@canopy/protocol/retired-chat-scopes';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { retiredChatScopeReason } from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  assertClaudeTerminalDesktopPeer,
  createClaudeTerminalChatRecorder,
  isClaudeTerminalChatOutcome,
} from './chat-host-claude-terminal-chat';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { getModelSource, getProviderForModel } from './chat-repository-port';
import {
  planImplementationMutations,
  runningTerminalPlanId,
  terminalPlanLaunchKind,
  isUnclaimedPlanRow,
  terminalPlanSettledLedger,
  unlinkedPlanEndMutations,
} from './chat-host-terminal-plan';

type TransactBuild = Parameters<ChatStateV2Repository['transactWith']>[1];
type CanonicalChatState = Parameters<TransactBuild>[0];
type ChatCoreMutation = Awaited<ReturnType<TransactBuild>>[number];
type PersistedChatTab = CanonicalChatState['tabsFile']['tabs'][number];
type PersistedChatMessage = PersistedChatTab['messages'][number];
type PersistedChatBlock = PersistedChatMessage['blocks'][number];
type ClaudeTerminalRuntimeState = NonNullable<
  PersistedChatTab['claudeTerminal']
>;
type ChatTabMetadataPatch = Extract<
  ChatCoreMutation,
  { type: 'tab.metadata_patched' }
>['patch'];
type ChatInterfaceMode = NonNullable<PersistedChatTab['interfaceMode']>;

export const DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_MODULE =
  'core.daemon.chat-claude-terminal-launch';

export const DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_OPERATIONS = [
  'core.terminal.claude.launch',
  'core.terminal.claude.launch.settle',
] as const;

export interface DaemonChatClaudeTerminalLaunchModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly now?: () => number;
  readonly generateId?: () => string;
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
  readonly endLostTerminalTurn?: (
    scope: { readonly projectId: string; readonly worktreeId: string },
    lost: DaemonLostClaudeTerminal,
  ) => Promise<CoreTerminalClaudeLostStatus>;
  readonly admitWrite?: <T>(
    scope: { readonly projectId: string; readonly worktreeId: string },
    run: () => Promise<T>,
  ) => Promise<T>;
}

export interface DaemonInterruptedClaudeTurn extends CoreClaudeTerminalScope {
  readonly sessionKey: string;
}

export interface DaemonClaudeTerminalInterruptChats {
  cancelPlan(
    turn: DaemonInterruptedClaudeTurn & { readonly planUserMessageId?: string },
  ): Promise<void>;
  saveState(
    turn: DaemonInterruptedClaudeTurn,
    state: CoreClaudeTerminalState,
  ): Promise<void>;
}

const MAX_SESSION_SCOPES = 512;

export interface DaemonLostClaudeTerminal {
  readonly chatId: string;
  readonly sessionKey: string;
  readonly turnStartedBefore: number;
  readonly reason: CoreTerminalClaudeLostReason;
  readonly userMessageId?: string;
  readonly onTerminalEnded?: () => void;
}

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

function blockToHandoffText(block: PersistedChatBlock): string | null {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'thinking':
      return `[thinking]\n${block.text}`;
    case 'file_references': {
      const displayPaths = block.references
        .map((reference) => reference.displayPath)
        .filter((value): value is string => Boolean(value));
      return displayPaths.length > 0
        ? `[file references]\n${displayPaths.join('\n')}`
        : null;
    }
    case 'tool_use':
      return `[tool use: ${block.toolName}]\n${block.input}`;
    case 'tool_result':
      return `[tool result: ${block.toolName}${
        block.isError ? ' error' : ''
      }]\n${block.output}`;
    case 'compaction_info':
      return `[context compacted]\n${block.summary ?? block.reason ?? ''}`;
    default:
      return null;
  }
}

function messageToHandoffText(message: PersistedChatMessage): string | null {
  const body = message.blocks
    .map(blockToHandoffText)
    .filter((part): part is string => Boolean(part?.trim()))
    .join('\n\n')
    .trim();
  if (!body) return null;
  return `${message.role.toUpperCase()}:\n${body}`;
}

function buildHandoffTranscriptText(tab: PersistedChatTab): string | undefined {
  const acceptedRemotely = (id: string): boolean =>
    tab.lastAcceptedUserMessageId === id ||
    (tab.turnEnds?.[id] !== undefined &&
      tab.unacceptedTurnEnds?.[id] === undefined);
  const messages = (Array.isArray(tab.messages) ? tab.messages : []).filter(
    (message) =>
      message.role !== 'user' ||
      message.remoteInput !== true ||
      acceptedRemotely(message.id),
  );
  const transcriptText = messages
    .map(messageToHandoffText)
    .filter((part): part is string => Boolean(part))
    .join('\n\n---\n\n')
    .trim();
  if (!transcriptText) return undefined;
  return transcriptText.length > CORE_TERMINAL_CLAUDE_LAUNCH_HANDOFF_MAX_CHARS
    ? transcriptText.slice(-CORE_TERMINAL_CLAUDE_LAUNCH_HANDOFF_MAX_CHARS)
    : transcriptText;
}

function scopeReadOnly(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.scopeReadOnly',
    message: 'This chat is read-only.',
    retry: { kind: 'never' },
  });
}

function needsHostAuthorization(row: InputRow): boolean {
  const { payload } = row;
  return (
    row.id.startsWith('watcher-') ||
    payload.watcherDeliveryId !== undefined ||
    payload.consolidatedWatcherUserMessageIds !== undefined ||
    payload.watcherPartSnapshots !== undefined ||
    payload.hiddenContext?.kind === 'canopy-watcher-event' ||
    payload.agentSendSetup !== undefined ||
    payload.agentSent !== undefined ||
    payload.agentSenderProvenance !== undefined ||
    payload.hiddenContext?.kind === 'agent-sender-context'
  );
}

function nativeAutomationAttempt(
  row: InputRow,
  target: Pick<CoreTerminalClaudeLaunchParams, 'scope' | 'chatId'>,
): InputRow['attempts'][number] | undefined {
  const { payload } = row;
  if (
    needsHostAuthorization(row) ||
    payload.projectId !== target.scope.workspaceId ||
    payload.worktreeId !== target.scope.worktreeId ||
    payload.chatId !== target.chatId ||
    payload.userMessageId !== row.id ||
    payload.nativeAutomationRunInputId !== row.id ||
    (row.state !== 'sending' && row.state !== 'pending') ||
    row.attempts.some(
      (attempt) =>
        attempt.generation === 'managed-terminal' &&
        attempt.withdrawnAt !== undefined,
    )
  )
    return undefined;
  return row.attempts.find(
    (attempt) =>
      attempt.id === row.currentAttemptId &&
      attempt.generation === 'managed-terminal' &&
      attempt.provider === 'claude' &&
      attempt.pickedUpAt === undefined &&
      attempt.completedAt === undefined &&
      attempt.uncertainAt === undefined,
  );
}

function launchInputKind(
  tab: PersistedChatTab,
  params: CoreTerminalClaudeLaunchParams,
): 'ordinary' | 'withdrawn' | 'requires-host' {
  const { initialPromptIdempotencyKey: key, initialPromptTurnId: turn } =
    params;
  if (key === undefined && turn === undefined) return 'ordinary';
  if (key?.startsWith('watcher-') || turn?.startsWith('watcher-'))
    return 'requires-host';
  if (!isInputLedger(tab.inputDelivery)) return 'ordinary';

  for (const row of tab.inputDelivery.rows) {
    if (row.id !== key && row.id !== turn) continue;
    const plan = terminalPlanLaunchKind(row);
    if (plan) return plan;
    const managed = row.attempts.filter(
      (attempt) => attempt.generation === 'managed-terminal',
    );
    if (managed.some((attempt) => attempt.withdrawnAt !== undefined))
      return 'withdrawn';
    if (
      managed.length > 0 ||
      row.payload.nativeAutomationRunInputId !== undefined ||
      needsHostAuthorization(row)
    )
      return 'requires-host';
  }
  return 'ordinary';
}

function planRowMutations(
  tab: PersistedChatTab,
  runtime: CanonicalChatState['runtimeByChatId'][string] | undefined,
  matched: boolean,
  userMessageId: string,
  phase: 'started' | 'completed' | 'failed' | 'cancelled',
  at: number,
): ChatCoreMutation[] {
  const inputDelivery =
    matched || phase !== 'started'
      ? terminalPlanSettledLedger(tab, userMessageId, phase, at)
      : undefined;
  if (!inputDelivery) return [];
  return [
    { type: 'tab.metadata_patched', tabId: tab.id, patch: { inputDelivery } },
    ...(!matched && phase !== 'started'
      ? unlinkedPlanEndMutations(tab, runtime, userMessageId, phase, at)
      : []),
  ];
}

function planPhaseMutations(
  tab: PersistedChatTab,
  runtime: CanonicalChatState['runtimeByChatId'][string] | undefined,
  userMessageId: string,
  phase: 'started' | 'completed' | 'failed' | 'cancelled',
  at: number,
): { readonly matched: boolean; readonly mutations: ChatCoreMutation[] } {
  const plan = planImplementationMutations(
    tab,
    runtime,
    userMessageId,
    phase,
    at,
  );
  return {
    matched: plan.matched,
    mutations: [
      ...plan.mutations,
      ...planRowMutations(tab, runtime, plan.matched, userMessageId, phase, at),
    ],
  };
}

function toPersistedSeedTab(
  seed: CoreTerminalClaudeLaunchSeedTab,
): PersistedChatTab {
  const messages: PersistedChatMessage[] = seed.messages.map((message) => ({
    id: message.id,
    role: message.role,
    timestamp: message.timestamp,
    blocks: message.blocks.map((block): PersistedChatBlock => {
      if (block.type === 'text') return { type: 'text', text: block.text };
      if (block.type === 'thinking')
        return { type: 'thinking', text: block.text };
      return {
        type: 'compaction_info',
        timestamp: message.timestamp,
        provider: seed.providerType ?? 'claude',
        interfaceMode: seed.interfaceMode ?? 'canopy',
        ...(block.summary !== undefined ? { summary: block.summary } : {}),
        ...(block.reason !== undefined ? { reason: block.reason } : {}),
      };
    }),
  }));
  return {
    id: seed.id,
    title: seed.title,
    createdAt: seed.createdAt,
    messages,
    ...(seed.model !== undefined ? { model: seed.model } : {}),
    ...(seed.providerType !== undefined
      ? { providerType: seed.providerType }
      : {}),
    ...(seed.thinkingLevel !== undefined
      ? { thinkingLevel: seed.thinkingLevel }
      : {}),
    ...(seed.interfaceMode !== undefined
      ? { interfaceMode: seed.interfaceMode }
      : {}),
    ...(seed.planMode !== undefined ? { planMode: seed.planMode } : {}),
    ...(seed.approvalMode !== undefined
      ? { approvalMode: seed.approvalMode }
      : {}),
    ...(seed.sessionApprovalRules !== undefined
      ? {
          sessionApprovalRules: seed.sessionApprovalRules.map((rule) =>
            fromPortableApprovalRule(rule),
          ),
        }
      : {}),
    ...(seed.deferredToolsAllowed !== undefined
      ? { deferredToolsAllowed: seed.deferredToolsAllowed }
      : {}),
    ...(seed.pluginSelections !== undefined
      ? { pluginSelections: seed.pluginSelections }
      : {}),
    ...(seed.sdkSessionId !== undefined
      ? { sdkSessionId: seed.sdkSessionId }
      : {}),
  };
}

function toPortableRuntimeState(
  state: ClaudeTerminalRuntimeState,
): CoreTerminalClaudeRuntimeState {
  return {
    turnState: state.turnState,
    ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
    ...(state.sessionKey !== undefined ? { sessionKey: state.sessionKey } : {}),
    ...(state.sdkSessionId !== undefined
      ? { sdkSessionId: state.sdkSessionId }
      : {}),
    ...(state.readyForInput !== undefined
      ? { readyForInput: state.readyForInput }
      : {}),
    ...(state.firstOutputAt !== undefined
      ? { firstOutputAt: state.firstOutputAt }
      : {}),
    ...(state.startedAt !== undefined ? { startedAt: state.startedAt } : {}),
    ...(state.lastHookAt !== undefined ? { lastHookAt: state.lastHookAt } : {}),
    ...(state.lastSyncAt !== undefined ? { lastSyncAt: state.lastSyncAt } : {}),
    ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
  };
}

function portableSessionRulesOf(
  tab: PersistedChatTab,
): CoreApprovalStoredRule[] {
  const refuse = (message: string): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      message,
      retry: { kind: 'never' },
    });
  const deny: CoreApprovalStoredRule[] = [];
  const allow: CoreApprovalStoredRule[] = [];
  for (const rule of tab.sessionApprovalRules ?? []) {
    let portable: CoreApprovalStoredRule | undefined;
    try {
      const candidate = toPortableApprovalRule(rule);
      if (CoreApprovalStoredRuleSchema.safeParse(candidate).success)
        portable = candidate;
    } catch {
      portable = undefined;
    }
    if (rule.behavior === 'deny') {
      if (!portable)
        throw refuse(
          'A session deny rule cannot be represented portably for Claude terminal launch.',
        );
      deny.push(portable);
    } else if (portable) {
      allow.push(portable);
    }
  }
  if (deny.length > CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES)
    throw refuse('This chat has too many session deny rules to launch.');
  return [...deny, ...allow].slice(
    0,
    CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES,
  );
}

function assertDaemonChatOwnership(
  ownership: readonly StorageOwnershipRow[],
): void {
  const namespace = !evaluateStorageWrite(
    'chat_storage_v2',
    'daemon',
    ownership,
  ).allowed
    ? 'chat_storage_v2'
    : !evaluateStorageWrite('chat_storage_manifests', 'daemon', ownership)
          .allowed
      ? 'chat_storage_manifests'
      : null;
  if (namespace) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'The daemon does not own chat storage under the current ownership rows.',
      details: { reason: 'ownership', namespace },
      retry: { kind: 'never' },
    });
  }
}

export function createDaemonChatClaudeTerminalLaunchModule(
  options: DaemonChatClaudeTerminalLaunchModuleOptions,
): RuntimeModule {
  return composeDaemonChatClaudeTerminals(options).module;
}

export function composeDaemonChatClaudeTerminals(
  options: DaemonChatClaudeTerminalLaunchModuleOptions,
): {
  readonly module: RuntimeModule;
  readonly interrupts: DaemonClaudeTerminalInterruptChats;
} {
  const now = options.now ?? Date.now;
  const generateId = options.generateId ?? randomUUID;
  const chatRecorder = createClaudeTerminalChatRecorder(now);
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));

  const sessionScopes = new Map<
    string,
    { readonly projectId: string; readonly worktreeId: string }
  >();
  const noteScope = (
    sessionKey: string,
    scope: { readonly projectId: string; readonly worktreeId: string },
  ): void => {
    sessionScopes.delete(sessionKey);
    sessionScopes.set(sessionKey, scope);
    const oldest = sessionScopes.keys().next().value;
    if (sessionScopes.size > MAX_SESSION_SCOPES && oldest !== undefined)
      sessionScopes.delete(oldest);
  };

  const admitRequest = async (
    scopeInput: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
    sessionKey: string,
    context: CanopyHandlerContext,
    launches = false,
  ): Promise<{
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly repository: ChatStateV2Repository;
  }> => {
    assertDaemonChatOwnership(options.ownership);
    if (
      context.caller.interfaceKind !== 'desktop' ||
      !isDesktopPeerCaller(context.caller)
    ) {
      throw denied('Only this computer can launch a Claude Code terminal.');
    }
    const scope = {
      projectId: scopeInput.workspaceId,
      worktreeId: scopeInput.worktreeId,
    };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (!isValidId(chatId)) {
      throw canopyInvalidArgumentError('Invalid chat identifier.');
    }
    if (!isValidId(sessionKey)) {
      throw canopyInvalidArgumentError('Invalid session key identifier.');
    }
    const retired = isRetiredPlanChatScope(scope.projectId)
      ? 'This legacy plan chat can no longer launch a terminal.'
      : launches
        ? retiredChatScopeReason(scope.projectId, scope.worktreeId)
        : null;
    if (retired !== null) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.terminal.claude.retiredScope',
        message: retired,
        retry: { kind: 'never' },
      });
    }
    if (scope.projectId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
      throw scopeReadOnly();
    }
    try {
      await confine(scopeInput);
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    const repository = options.getRepository();
    if (!repository) {
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    }
    if (sessionKey !== CORE_TERMINAL_CLAUDE_NO_SESSION_KEY)
      noteScope(sessionKey, scope);
    return { scope, repository };
  };

  const writeInterrupted = async (
    { sessionKey, projectId, worktreeId, chatId }: DaemonInterruptedClaudeTurn,
    write: (
      repository: ChatStateV2Repository,
      scope: { readonly projectId: string; readonly worktreeId: string },
      seen: CanonicalChatState,
    ) => Promise<void>,
  ): Promise<void> => {
    const known = sessionScopes.get(sessionKey);
    if (!known && projectId === STANDALONE_CHAT_PROJECT_ID)
      throw new Error('No launch said where this chat is stored.');
    const scope = known ?? { projectId, worktreeId };
    const run = async (): Promise<void> => {
      const repository = options.getRepository();
      if (!repository)
        throw daemonChatExecutionUncomposed('The chat host is not composed.');
      const seen = await repository.getState(
        scope,
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      );
      if (seen.tabsFile.tabs.some(({ id }) => id === chatId))
        await write(repository, scope, seen);
    };
    await (options.admitWrite ? options.admitWrite(scope, run) : run());
  };
  const interrupts: DaemonClaudeTerminalInterruptChats = {
    cancelPlan: (turn) =>
      writeInterrupted(turn, async (repository, scope, seen) => {
        const { chatId, sessionKey, planUserMessageId } = turn;
        const planIn = (state: CanonicalChatState): string | undefined => {
          if (planUserMessageId !== undefined) return planUserMessageId;
          const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
          return tab?.claudeTerminal?.sessionKey === sessionKey
            ? runningTerminalPlanId(tab, state.runtimeByChatId[chatId])
            : undefined;
        };
        if (planIn(seen) === undefined) return;
        await repository.transactWith(
          scope,
          (current): ChatCoreMutation[] => {
            const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
            const planId = planIn(current);
            return tab && planId !== undefined
              ? planPhaseMutations(
                  tab,
                  current.runtimeByChatId[chatId],
                  planId,
                  'cancelled',
                  now(),
                ).mutations
              : [];
          },
          { source: 'renderer-command', chatIds: [chatId] },
        );
      }),
    saveState: (turn, state) => {
      const sequence = chatRecorder.nextSequence(turn.sessionKey);
      const save = (): Promise<void> =>
        writeInterrupted(turn, async (repository, scope) => {
          await chatRecorder.record(repository, scope, turn, {
            kind: 'progress',
            sequence,
            state,
          });
        });
      return save().catch(save);
    },
  };

  const launch = async (
    params: CoreTerminalClaudeLaunchParams,
    context: CanopyHandlerContext,
  ): Promise<CoreTerminalClaudeLaunchResult> => {
    if (params.seedTab !== undefined && params.seedTab.id !== params.chatId) {
      throw canopyInvalidArgumentError('Seed tab id must match chatId.');
    }
    if (
      params.seedTab?.sdkSessionId !== undefined &&
      !isValidId(params.seedTab.sdkSessionId)
    ) {
      throw canopyInvalidArgumentError('Invalid seed sdkSessionId identifier.');
    }
    const { scope, repository } = await admitRequest(
      params.scope,
      params.chatId,
      params.sessionKey,
      context,
      true,
    );
    let outcome: CoreTerminalClaudeLaunchResult = {
      status: 'rejected',
      code: 'chat_not_found',
      message: 'Claude Code terminal chat not found.',
    };
    await repository.transactWith(
      scope,
      (current): ChatCoreMutation[] => {
        const mutations: ChatCoreMutation[] = [];
        let tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        const existingLink = tab?.trackedPlanImplementation;
        const initialPlanImplementationId =
          existingLink &&
          !existingLink.outcome &&
          params.initialPromptTurnId !== undefined &&
          existingLink.userMessageId === params.initialPromptTurnId
            ? params.initialPromptTurnId
            : undefined;

        if (!tab && params.seedTab !== undefined) {
          tab = toPersistedSeedTab(params.seedTab);
          mutations.push({ type: 'tab.created', tab });
          mutations.push({
            type: 'tab.active_changed',
            activeTabId: params.chatId,
          });
        }
        if (!tab) {
          outcome = {
            status: 'rejected',
            code: 'chat_not_found',
            message: 'Claude Code terminal chat not found.',
          };
          return [];
        }

        if (tab.readOnly === true) throw scopeReadOnly();

        if (tab.kind === 'file') {
          outcome = {
            status: 'rejected',
            code: 'unsupported_provider',
            message:
              'Claude Code terminal mode is only available for Claude chats.',
          };
          return [];
        }

        const provider =
          tab.providerType ??
          (tab.model ? getProviderForModel(tab.model) : 'claude');
        const source =
          (tab.model ? getModelSource(tab.model) : undefined) ??
          (provider === 'codex'
            ? 'codex-managed'
            : provider === 'ollama'
              ? 'ollama'
              : 'claude-managed');
        if (source !== 'claude-managed') {
          outcome = {
            status: 'rejected',
            code: 'unsupported_provider',
            message:
              'Claude Code terminal mode is only available for Claude chats.',
          };
          return [];
        }

        const inputKind = launchInputKind(tab, params);
        if (inputKind === 'withdrawn') {
          outcome = {
            status: 'rejected',
            code: 'retained_input_withdrawn',
            message:
              'The agent that sent this message can no longer reach this chat.',
          };
          return [];
        }

        if (inputKind === 'requires-host') {
          outcome = {
            status: 'rejected',
            code: 'retained_input_requires_host',
            message:
              'This stored message must be checked again before a terminal can send it.',
          };
          return [];
        }

        if (params.preflightAuthReady === false) {
          outcome = {
            status: 'rejected',
            code: 'auth_unavailable',
            message: 'Claude authentication is required.',
          };
          return [];
        }

        const messageId = params.hookPromptMessageId;
        if (messageId !== undefined) {
          const prior = tab.hookTerminalPrompt;
          const terminal = tab.claudeTerminal;
          const canPrepare = prior
            ? prior.messageId === messageId &&
              prior.handedOver === false &&
              terminal !== undefined &&
              terminal.sessionKey === prior.sessionKey &&
              terminal.terminalId === undefined
            : terminal === undefined;
          if (
            !canPrepare ||
            !params.initialPromptPresent ||
            !tab.messages.some(
              (message) =>
                message.id === messageId &&
                message.role === 'user' &&
                message.userMessageSource === 'hook',
            )
          )
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message: 'This hook prompt cannot start another terminal.',
              retry: { kind: 'never' },
            });
        }

        const requiresPointInTimeForkHandoff =
          tab.forkedFrom?.resumePointRequired === true &&
          tab.claudeForkSessionOnNextSend === true;
        const existingSdkSessionId = requiresPointInTimeForkHandoff
          ? undefined
          : tab.sdkSessionId;
        const sdkSessionId = existingSdkSessionId ?? generateId();
        const persistForkHandoffAfterSpawn =
          !existingSdkSessionId && requiresPointInTimeForkHandoff;
        const interfaceMode: Extract<
          ChatInterfaceMode,
          'auto' | 'claude-code'
        > = params.interfaceMode === 'auto' ? 'auto' : 'claude-code';
        const state: ClaudeTerminalRuntimeState = {
          turnState: 'starting',
          sessionKey: params.sessionKey,
          sdkSessionId,
          startedAt: now(),
        };

        mutations.push({
          type: 'tab.metadata_patched',
          tabId: params.chatId,
          patch: {
            claudeTerminal: state,
            ...(messageId !== undefined && {
              hookTerminalPrompt: {
                messageId,
                sessionKey: params.sessionKey,
                handedOver: false,
              },
            }),
            interfaceMode,
            ...(persistForkHandoffAfterSpawn ? {} : { sdkSessionId }),
          },
        });

        const parsedPlugins =
          tab.pluginSelections !== undefined
            ? CoreTerminalClaudePluginSelectionsSchema.safeParse(
                tab.pluginSelections,
              )
            : undefined;
        const rawThinkingLevel =
          tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel;
        const tabThinkingLevel = isThinkingLevel(rawThinkingLevel)
          ? rawThinkingLevel
          : undefined;
        const handoffTranscriptText =
          requiresPointInTimeForkHandoff || params.initialPromptPresent !== true
            ? buildHandoffTranscriptText(tab)
            : undefined;

        outcome = {
          status: 'prepared',
          sessionKey: params.sessionKey,
          sdkSessionId,
          ...(existingSdkSessionId !== undefined
            ? { existingSdkSessionId }
            : {}),
          persistForkHandoffAfterSpawn,
          interfaceMode,
          state: toPortableRuntimeState(state),
          tab: {
            ...(tab.model !== undefined ? { model: tab.model } : {}),
            ...(provider === 'claude' ||
            provider === 'codex' ||
            provider === 'cursor' ||
            provider === 'opencode' ||
            provider === 'ollama'
              ? { providerType: provider }
              : {}),
            ...(tabThinkingLevel !== undefined
              ? { thinkingLevel: tabThinkingLevel }
              : {}),
            planMode: tab.planMode === true,
            ...(tab.approvalMode !== undefined
              ? { approvalMode: tab.approvalMode }
              : {}),
            sessionApprovalRules: portableSessionRulesOf(tab),
            deferredToolsAllowed: tab.deferredToolsAllowed !== false,
            ...(parsedPlugins?.success
              ? { pluginSelections: parsedPlugins.data }
              : {}),
          },
          ...(initialPlanImplementationId !== undefined
            ? { initialPlanImplementationId }
            : {}),
          isNativeAutomationInput: false,
          hasRetainedManagedTerminalPaste: false,
          ...(handoffTranscriptText !== undefined
            ? { handoffTranscriptText }
            : {}),
        };
        return mutations;
      },
      {
        source: 'renderer-command',
        chatIds: [params.chatId],
        fullTranscript: true,
      },
    );
    return outcome;
  };

  const settle = async (
    params: CoreTerminalClaudeLaunchSettleParams,
    context: CanopyHandlerContext,
  ): Promise<CoreTerminalClaudeLaunchSettleResult> => {
    const { scope, repository } = await admitRequest(
      params.scope,
      params.chatId,
      params.sessionKey,
      context,
    );
    const { outcome } = params;
    if (outcome.kind === 'lost') {
      assertClaudeTerminalDesktopPeer(context);
      if (!options.endLostTerminalTurn)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE,
          message: 'This daemon does not end the turn a closed terminal left.',
          details: { reason: 'execution_uncomposed' },
          retry: { kind: 'never' },
        });
      const { turnStartedBefore, reason, userMessageId } = outcome;
      const lost = await options.endLostTerminalTurn(scope, {
        chatId: params.chatId,
        sessionKey: params.sessionKey,
        turnStartedBefore,
        reason,
        ...(userMessageId !== undefined && { userMessageId }),
        ...(params.sessionKey !== CORE_TERMINAL_CLAUDE_NO_SESSION_KEY && {
          onTerminalEnded: (): void => chatRecorder.end(params.sessionKey),
        }),
      });
      return { applied: lost === 'ended', superseded: lost === 'newer', lost };
    }
    if (isClaudeTerminalChatOutcome(outcome)) {
      assertClaudeTerminalDesktopPeer(context);
      return chatRecorder.record(repository, scope, params, outcome);
    }
    let result: CoreTerminalClaudeLaunchSettleResult = {
      applied: false,
      superseded: false,
    };
    await repository.transactWith(
      scope,
      (current): ChatCoreMutation[] => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === params.chatId,
        );
        if (!tab) {
          result = {
            applied: false,
            superseded: outcome.kind === 'spawned',
          };
          return [];
        }
        const currentState = tab.claudeTerminal;
        const sessionMatches = currentState?.sessionKey === params.sessionKey;
        const mutations: ChatCoreMutation[] = [];

        if (outcome.kind === 'hookPromptHandoff') {
          const prompt = tab.hookTerminalPrompt;
          if (
            !sessionMatches ||
            currentState?.turnState !== 'starting' ||
            currentState.terminalId !== undefined ||
            !prompt ||
            prompt.sessionKey !== params.sessionKey ||
            prompt.messageId !== outcome.messageId ||
            prompt.handedOver !== false
          ) {
            result = { applied: false, superseded: true };
            return [];
          }
          result = { applied: true, superseded: false };
          return [
            {
              type: 'tab.metadata_patched',
              tabId: params.chatId,
              patch: { hookTerminalPrompt: { ...prompt, handedOver: true } },
            },
          ];
        }

        if (outcome.kind === 'spawned') {
          if (!sessionMatches || !currentState) {
            result = { applied: false, superseded: true };
            return [];
          }
          const nextState: ClaudeTerminalRuntimeState = {
            ...currentState,
            terminalId: outcome.terminalId,
            ...(currentState.turnState === 'starting'
              ? {
                  turnState: 'idle' as const,
                  lastHookAt: outcome.lastHookAt,
                }
              : {}),
          };
          const patch: ChatTabMetadataPatch = {
            claudeTerminal: nextState,
          };
          if (outcome.persistForkHandoff) {
            patch.sdkSessionId = outcome.sdkSessionId;
            patch.claudeForkSessionOnNextSend = null;
            if (tab.forkedFrom !== undefined) {
              const keptFork = { ...tab.forkedFrom };
              delete keptFork.resumePointRequired;
              patch.forkedFrom = {
                ...keptFork,
                modelContext: 'fresh',
              };
            }
          }
          const nativeAutomationInputId = outcome.nativeAutomationInputId;
          if (
            nativeAutomationInputId !== undefined &&
            isInputLedger(tab.inputDelivery)
          ) {
            const row = tab.inputDelivery.rows.find(
              (candidate) => candidate.id === nativeAutomationInputId,
            );
            const attempt = row
              ? nativeAutomationAttempt(row, params)
              : undefined;
            if (attempt) {
              const updatedLedger = observeInputDelivery(
                tab.inputDelivery,
                {
                  type: 'canopy_input_delivery',
                  provider: attempt.provider,
                  generation: attempt.generation,
                  attemptId: attempt.id,
                  phase: 'picked-up',
                },
                now(),
              );
              if (updatedLedger !== tab.inputDelivery) {
                patch.inputDelivery = updatedLedger;
              }
            }
          }
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: params.chatId,
            patch,
          });
          result = {
            applied: true,
            superseded: false,
            state: toPortableRuntimeState(nextState),
          };
          return mutations;
        }

        if (outcome.kind === 'plan') {
          if (
            outcome.phase === 'started' &&
            isUnclaimedPlanRow(tab, outcome.planImplementationUserMessageId)
          ) {
            result = {
              applied: false,
              superseded: !sessionMatches,
              planMatched: false,
            };
            return [];
          }
          const plan = planPhaseMutations(
            tab,
            current.runtimeByChatId[tab.id],
            outcome.planImplementationUserMessageId,
            outcome.phase,
            now(),
          );
          result = {
            applied: plan.mutations.length > 0,
            superseded: !sessionMatches,
            planMatched: plan.matched,
          };
          return plan.mutations;
        }

        let nextState: ClaudeTerminalRuntimeState | undefined;
        if (outcome.kind === 'exited') {
          if (
            sessionMatches &&
            currentState &&
            outcome.exitState !== undefined &&
            outcome.exitState.sessionKey === params.sessionKey
          ) {
            const progress = { ...outcome.exitState };
            delete progress.sdkSessionId;
            delete progress.terminalId;
            nextState = {
              ...progress,
              turnState: 'exited',
              sessionKey: params.sessionKey,
              ...(currentState.sdkSessionId !== undefined
                ? { sdkSessionId: currentState.sdkSessionId }
                : {}),
              ...(currentState.terminalId !== undefined
                ? { terminalId: currentState.terminalId }
                : {}),
            };
            mutations.push({
              type: 'tab.metadata_patched',
              tabId: params.chatId,
              patch: { claudeTerminal: nextState },
            });
          }
        } else if (
          sessionMatches &&
          currentState &&
          outcome.preserveExistingState !== true
        ) {
          nextState = {
            ...currentState,
            turnState: 'error',
            lastError: outcome.lastError,
          };
          mutations.push({
            type: 'tab.metadata_patched',
            tabId: params.chatId,
            patch: { claudeTerminal: nextState },
          });
        }
        if (nextState !== undefined) chatRecorder.end(params.sessionKey);
        const planUserMessageId = outcome.planImplementationUserMessageId;
        if (planUserMessageId !== undefined) {
          mutations.push(
            ...planPhaseMutations(
              tab,
              current.runtimeByChatId[tab.id],
              planUserMessageId,
              outcome.kind === 'exited'
                ? (outcome.planOutcome ?? 'cancelled')
                : 'failed',
              now(),
            ).mutations,
          );
        }
        result = {
          applied: mutations.length > 0,
          superseded: !sessionMatches,
          ...(nextState !== undefined
            ? { state: toPortableRuntimeState(nextState) }
            : {}),
        };
        return mutations;
      },
      {
        source: 'renderer-command',
        chatIds: [params.chatId],
        ...(outcome.kind !== 'spawned' &&
        outcome.kind !== 'hookPromptHandoff' &&
        !(outcome.kind === 'plan' && outcome.phase === 'started') &&
        outcome.planImplementationUserMessageId !== undefined
          ? {
              mutationId: `claude-terminal-settle:${params.sessionKey}:${outcome.kind === 'plan' ? `plan-${outcome.phase}` : outcome.kind}:${outcome.planImplementationUserMessageId}`,
            }
          : {}),
      },
    );
    return result;
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.terminal.claude.launch':
          CORE_TERMINAL_CLAUDE_LAUNCH_INSTRUCTION_DEFINITIONS[
            'core.terminal.claude.launch'
          ],
        'core.terminal.claude.launch.settle':
          CORE_TERMINAL_CLAUDE_LAUNCH_INSTRUCTION_DEFINITIONS[
            'core.terminal.claude.launch.settle'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.terminal.claude.launch': launch,
        'core.terminal.claude.launch.settle': settle,
      },
      streams: {},
    },
  });
  return {
    module: options.admit ? options.admit(built) : built,
    interrupts,
  };
}
