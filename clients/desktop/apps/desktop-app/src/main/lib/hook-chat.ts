import { assertAgentModelAdmission } from '../agents/agent-default-model';
import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { isCodexSpeed } from '@canopy/protocol/automations';
import {
  InitiatedWorkQueuedHookOutcomeSchema,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  OperationCancelRefusedError,
  OperationRecoveryUnavailableError,
} from '@canopy/core-runtime/node/operations/service';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  HookQueueHost,
  HookQueueEntryRef,
  HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import { isModelHarness } from '@canopy/execution-engine/model-harnesses';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import { isChatInterfaceMode } from '@canopy/desktop-shared/node/preferences/field-normalizers';
import {
  buildShareablePluginDisplay,
  getModelSource,
  getProviderForChatModel,
  getProviderForModel,
  requireProviderForModel,
  IPC_CHANNELS,
  resolveProviderModelConfig,
  type ResolvedAgentModelConfig,
  isInheritingAgentModel,
  resolveKnownModel,
  type AgentProviderType,
  type ApprovalMode,
  type ChatInterfaceMode,
  type ChatModel,
  type ModelHarness,
  type ChatTabPluginSelections,
  type ForceQueuedHookChatResponse,
  type FileReference,
  type ChatHookAction,
  type HookDescriptor,
  type HookChatTabStartedEvent,
  type QueuedHookApprovalStatus,
  type PersistedChatMessage,
  type PersistedChatTab,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  readCodexSpeedRecord,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type { ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import { resolvePipelineModelAlias } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  lessPermissiveApprovalMode,
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  surfaceForChat,
} from './approval-mode-resolution';
import { readWorkspaceApprovals } from './approvals-persistence';
import { readWorkspaceApprovalsManifest } from './workspace-approvals-manifest';
import {
  approvalCompatibleDefaultProvider,
  resolveOptionalLaneAwareDefaultSelection,
} from '../lib/default-model-lane-resolver';
import { requireSavedLocalDefaultKept } from '../lib/saved-local-default';
import {
  assertAgentRouteModel,
  formatInheritedAgentRoute,
} from '../agents/agent-default-model';
import { getEffectiveClaudeChatModePreferences } from './claude-tui-chats';
import { mergePluginSelections } from '../lib/plugin-selection-utils';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { assertWritableScope } from './read-only-scope';
import { sendToWindow } from './window-send';
import { createDaemonWorktreeChatWatch } from '../canopy-runtime/daemon-worktree-chat-watch';
import {
  isMemoryHoldActive,
  MEMORY_RELEASE_STAGGER_MS,
  subscribeMemoryHold,
} from './memory-hold';
import {
  hasActiveChatTurnsForWorktree,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import {
  loadShareablePluginCatalog,
  resolveShareablePluginRefs,
} from '../plugins/shareable-plugin-resolution';
import { resolveConfiguredPrompt } from './configured-prompt-resolution';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';

import { boundingApprovalMode } from '../approvals/live-approval-modes';
import { validateId } from './validation';
import { getHookChatClaims, getHookQueue } from './hook-initiated-work';
import {
  hookPromptDigest,
  readRecoveredChatAction,
  readWaitingHookActions,
  revalidateQueuedHookWork,
  type WaitingHookSource,
} from './hook-recovery';
import { hookShutdownSignal } from './hook-shutdown';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import { registerWaitingHookStop } from './hook-chat-stop';
import { registerWaitingHookChats } from './hook-chat-waiting';
import { registerHookChatPlaceholderReplayer } from './hook-chat-placeholders';
import {
  RecoveredHookInvalidatedError,
  admitHookChatOnDaemon,
  directStartError,
  endUnansweredStart,
  hookChatMayHaveStarted,
  isHookChatOpen,
  isHookRecordEnded,
  recoveredHookChatPlans,
  reportQueuedStartFailure,
  startHookChatOnDaemon,
  unsettledStartError,
  waitingStartError,
  withDaemonHookChatRecovery,
  type DaemonHookChatEntry,
} from './hook-chat-daemon-start';
import { buildHookChatTitle } from './hook-chat-title';
import {
  QUEUED_HOOK_CHAT_SCOPE_MISMATCH,
  deriveQueuedHookChatApprovalMode,
  narrowResumedHookChat,
  queuedHookChatTarget,
  type ResumedHookChatAuthority,
} from './hook-chat-resume-authority';

export interface HookChatLaunchIdentity {
  operationId: string;
  actionIndex: number;
}
export interface HookChatIds {
  chatId: string;
  userMessageId: string;
  queueId: string;
  hookInfoMessageId: string;
  unavailablePluginsMessageId: string;
}
export function hookChatIds(identity: HookChatLaunchIdentity): HookChatIds {
  if (!Number.isInteger(identity.actionIndex) || identity.actionIndex < 0)
    throw new Error('Invalid hook chat action index.');
  const suffix = `${identity.operationId}-${identity.actionIndex}`;
  const ids = {
    chatId: `chat-hook-${suffix}`,
    userMessageId: `msg-hook-${suffix}`,
    queueId: `queued-hook-${suffix}`,
    hookInfoMessageId: `msg-hook-${suffix}-info`,
    unavailablePluginsMessageId: `msg-hook-${suffix}-unavailable`,
  };
  validateId(ids.chatId, 'chatId');
  validateId(ids.userMessageId, 'userMessageId');
  return ids;
}
export type HookChatLaunchResult =
  | { status: 'started'; chatId: string }
  | { status: 'queued'; chatId: string; queueId: string }
  | { status: 'already_started'; chatId: string }
  | { status: 'removed'; chatId: string };

type HookChatStartOutcome =
  | 'started'
  | 'already_started'
  | 'removed'
  | 'cancelled';
const startingHookChatIds = new Set<string>();
const hookChatStartInProgressTargetKeys = new Set<string>();
const QUEUED_PROMPT_PREVIEW_MAX_LENGTH = 400;

export interface PreparedHookChatLaunch {
  sourceDigest?: string;
  uniqueSource?: boolean;
  definitionSource?: HookDescriptor['definitionSource'];
  conditionDigest?: string;
  hookSource?: WaitingHookSource & {
    readonly settings: string;
    readonly planned: boolean;
  };
  botModeOrigins?: StoredBotModeOrigins;
  identity: HookChatLaunchIdentity;
  ids: HookChatIds;
  projectId: string;
  worktreeId: string;
  prompt: string;
  executionContext?: string;
  fileReferences?: FileReference[];
  triggerName: string;
  triggeredAt: number;
  getWindow: () => BrowserWindow | null;
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: ModelHarness;
  modelConfig: ResolvedAgentModelConfig;
  retainedCodexSpeed?: CodexSpeed;
  thinkingLevel: ThinkingLevel;
  planMode: boolean;
  approvalMode?: ApprovalMode;
  interfaceMode?: ChatInterfaceMode;
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  missingPluginDisplays: string[];
  chatId: string;
  userMessageId: string;
  selectedRepoId?: string;
  autoArchive?: boolean;
}

type QueuedSetting =
  | 'Plan'
  | 'thinking level'
  | 'speed'
  | 'chat setup'
  | 'tools'
  | 'other settings';

interface QueuedHookChatEntry {
  queueId: string;
  prepared: PreparedHookChatLaunch;
  cancelled: boolean;
  startExposed: boolean;
  latestModelUpdateSequence: number;
  pendingModelUpdateCount: number;
  startCompletion?: Promise<HookChatStartOutcome>;
  operationId?: string;
  admission: Promise<void>;
  recovering: boolean;
  recoveryOrder?: number;
  revision: number;
  pendingWriteCount: number;
  writeChain: Promise<void>;
  failedSetting?: QueuedSetting;
  latestEdit: number;
  latestSettingEdit?: number;
  deferredSettingRetry?: QueuedSetting;
  failedApprovalMode?: ApprovalMode;
  savedApprovalMode: ApprovalMode | undefined;
  unconfirmedStartMode?: DaemonHookChatEntry['unconfirmedStartMode'];
  retryingForForce?: boolean;
  pendingRestriction?: { mode: ApprovalMode; failed: boolean };
  approvalHolds?: {
    count: number;
    settled: ApprovalMode | undefined;
    settlement: Promise<QueuedHookApprovalStatus | undefined>;
    settle: (status: QueuedHookApprovalStatus | undefined) => void;
  };
  statusOrder?: number;
  cancelPending: boolean;
  coreCancelPending?: boolean;
  startTransitionFailed?: boolean;
  policyHold?: boolean;
  approvalModeChosen?: boolean;
  replayOf?: DaemonHookChatEntry['replayOf'];
  recovery?: {
    operation?: HookQueueEntryRef['operation'];
    authority: ResumedHookChatAuthority;
  };
  problem?: DaemonHookChatEntry['problem'];
  claimId?: DaemonHookChatEntry['claimId'];
  unsettled?: DaemonHookChatEntry['unsettled'];
  waits?: DaemonHookChatEntry['waits'];
  splitWaiting?: boolean;
  stoppingHook?: Promise<void>;
  startRetry?: ReturnType<typeof setTimeout>;
  waitReason?: string;
  forceLocked?: true;
}

const queuedHookChats: QueuedHookChatEntry[] = [];
interface HookChatReservation {
  projectId: string;
  worktreeId: string;
  verified?: boolean;
  targetKey: string;
  chatId: string;
  operationId: string;
  recoveryOrder: number;
  abort: AbortController;
  held?: HookChatTabStartedEvent;
  entry?: QueuedHookChatEntry;
  statusOrder?: number;
  replaces?: QueuedHookChatEntry;
  authority?: ResumedHookChatAuthority;
}

const recoveringHookChats = new Map<string, HookChatReservation>();
let nextRecoveryOrder = 0;
const takenOverHookChats = new Set<string>();
const startingQueuedHookChats = new Map<string, QueuedHookChatEntry>();
const cancelledStarts = new Map<string, QueuedHookChatEntry>();

export type QueuedHookChatPayload = Omit<
  PreparedHookChatLaunch,
  | 'getWindow'
  | 'sourceDigest'
  | 'uniqueSource'
  | 'definitionSource'
  | 'conditionDigest'
  | 'hookSource'
  | 'botModeOrigins'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSavedGatewayProvider(
  model: ChatModel,
  providerType: AgentProviderType,
  executionHarness: unknown,
): boolean {
  return (
    getModelSource(model) === 'ai-gateway' &&
    isModelHarness(executionHarness) &&
    getProviderForChatModel(model, executionHarness) === providerType
  );
}

export function parseQueuedHookChatPayload(
  value: unknown,
): QueuedHookChatPayload | null {
  if (
    !isRecord(value) ||
    !isRecord(value.identity) ||
    typeof value.identity.operationId !== 'string' ||
    typeof value.identity.actionIndex !== 'number' ||
    !Number.isInteger(value.identity.actionIndex) ||
    value.identity.actionIndex < 0
  )
    return null;
  try {
    const identity = {
      operationId: value.identity.operationId,
      actionIndex: value.identity.actionIndex,
    };
    const ids = hookChatIds(identity);
    if (
      !isRecord(value.ids) ||
      Object.keys(value.ids).length !== Object.keys(ids).length ||
      Object.entries(ids).some(
        ([key, id]) => !isRecord(value.ids) || value.ids[key] !== id,
      ) ||
      value.chatId !== ids.chatId ||
      value.userMessageId !== ids.userMessageId
    )
      return null;
    validateId(value.projectId, 'projectId');
    validateId(value.worktreeId, 'worktreeId');
    if (
      typeof value.prompt !== 'string' ||
      typeof value.triggerName !== 'string' ||
      typeof value.triggeredAt !== 'number' ||
      !Number.isFinite(value.triggeredAt) ||
      typeof value.model !== 'string'
    )
      return null;
    const model = resolveKnownModel(value.model);
    const knownProvider = model && getProviderForModel(model);
    const providerType = value.providerType;
    if (
      providerType !== 'claude' &&
      providerType !== 'codex' &&
      providerType !== 'ollama' &&
      providerType !== 'cursor' &&
      providerType !== 'opencode' &&
      providerType !== 'copilot' &&
      providerType !== 'antigravity'
    )
      return null;
    if (
      (model !== undefined &&
        knownProvider !== undefined &&
        knownProvider !== providerType &&
        !isSavedGatewayProvider(model, providerType, value.executionHarness)) ||
      !isModelHarness(value.executionHarness) ||
      !isRecord(value.modelConfig) ||
      !isThinkingLevel(value.modelConfig.thinkingLevel) ||
      !isCodexSpeed(value.modelConfig.speed) ||
      typeof value.modelConfig.fastMode !== 'boolean' ||
      !isThinkingLevel(value.thinkingLevel) ||
      typeof value.planMode !== 'boolean' ||
      !Array.isArray(value.missingPluginDisplays) ||
      !value.missingPluginDisplays.every(
        (item: unknown) => typeof item === 'string',
      )
    )
      return null;
    if (
      value.retainedCodexSpeed !== undefined &&
      !isCodexSpeed(value.retainedCodexSpeed)
    )
      return null;
    if (value.approvalMode !== undefined && !isApprovalMode(value.approvalMode))
      return null;
    if (
      value.interfaceMode !== undefined &&
      !isChatInterfaceMode(value.interfaceMode)
    )
      return null;
    if (
      value.pluginSelections !== undefined &&
      !isRecord(value.pluginSelections)
    )
      return null;
    if (
      value.deferredToolsAllowed !== undefined &&
      typeof value.deferredToolsAllowed !== 'boolean'
    )
      return null;
    if (
      value.executionContext !== undefined &&
      typeof value.executionContext !== 'string'
    )
      return null;
    if (value.selectedRepoId !== undefined)
      validateId(value.selectedRepoId, 'selectedRepoId');
    if (
      value.autoArchive !== undefined &&
      typeof value.autoArchive !== 'boolean'
    )
      return null;
    let fileReferences: FileReference[] | undefined;
    if (value.fileReferences !== undefined) {
      if (!Array.isArray(value.fileReferences)) return null;
      fileReferences = [];
      const files: unknown[] = value.fileReferences;
      for (const file of files) {
        if (
          !isRecord(file) ||
          typeof file.displayPath !== 'string' ||
          typeof file.absolutePath !== 'string' ||
          (file.repoName !== undefined && typeof file.repoName !== 'string') ||
          (file.kind !== undefined && typeof file.kind !== 'string') ||
          (file.textStart !== undefined &&
            (typeof file.textStart !== 'number' ||
              !Number.isFinite(file.textStart)))
        )
          return null;
        fileReferences.push({
          displayPath: file.displayPath,
          absolutePath: file.absolutePath,
          ...(file.repoName !== undefined ? { repoName: file.repoName } : {}),
          ...(file.kind !== undefined ? { kind: file.kind } : {}),
          ...(file.textStart !== undefined
            ? { textStart: file.textStart }
            : {}),
        });
      }
    }
    return {
      identity,
      ids,
      projectId: value.projectId,
      worktreeId: value.worktreeId,
      prompt: value.prompt,
      triggerName: value.triggerName,
      triggeredAt: value.triggeredAt,
      model: value.model,
      providerType,
      executionHarness: value.executionHarness,
      modelConfig: {
        thinkingLevel: value.modelConfig.thinkingLevel,
        speed: value.modelConfig.speed,
        fastMode: value.modelConfig.fastMode,
      },
      thinkingLevel: value.thinkingLevel,
      planMode: value.planMode,
      missingPluginDisplays: value.missingPluginDisplays,
      chatId: ids.chatId,
      userMessageId: ids.userMessageId,
      ...(value.retainedCodexSpeed !== undefined
        ? { retainedCodexSpeed: value.retainedCodexSpeed }
        : {}),
      ...(value.approvalMode !== undefined
        ? { approvalMode: value.approvalMode }
        : {}),
      ...(value.interfaceMode !== undefined
        ? { interfaceMode: value.interfaceMode }
        : {}),
      ...(value.pluginSelections !== undefined
        ? {
            pluginSelections: normalizePluginSelections(value.pluginSelections),
          }
        : {}),
      ...(value.deferredToolsAllowed !== undefined
        ? { deferredToolsAllowed: value.deferredToolsAllowed }
        : {}),
      ...(fileReferences !== undefined ? { fileReferences } : {}),
      ...(value.executionContext !== undefined
        ? { executionContext: value.executionContext }
        : {}),
      ...(value.selectedRepoId !== undefined
        ? { selectedRepoId: value.selectedRepoId }
        : {}),
      ...(value.autoArchive !== undefined
        ? { autoArchive: value.autoArchive }
        : {}),
    };
  } catch {
    return null;
  }
}

function toQueuedHookChatPayload(
  prepared: PreparedHookChatLaunch,
): CanopyJsonValue {
  const payload: QueuedHookChatPayload = {
    identity: prepared.identity,
    ids: prepared.ids,
    projectId: prepared.projectId,
    worktreeId: prepared.worktreeId,
    prompt: prepared.prompt,
    triggerName: prepared.triggerName,
    triggeredAt: prepared.triggeredAt,
    model: prepared.model,
    providerType: prepared.providerType,
    executionHarness: prepared.executionHarness,
    modelConfig: prepared.modelConfig,
    retainedCodexSpeed: prepared.retainedCodexSpeed,
    thinkingLevel: prepared.thinkingLevel,
    planMode: prepared.planMode,
    approvalMode: prepared.approvalMode,
    interfaceMode: prepared.interfaceMode,
    pluginSelections: prepared.pluginSelections,
    deferredToolsAllowed: prepared.deferredToolsAllowed,
    missingPluginDisplays: prepared.missingPluginDisplays,
    fileReferences: prepared.fileReferences,
    executionContext: prepared.executionContext,
    chatId: prepared.chatId,
    userMessageId: prepared.userMessageId,
    selectedRepoId: prepared.selectedRepoId,
    autoArchive: prepared.autoArchive,
  };
  const serialized: unknown = JSON.parse(JSON.stringify(payload));
  return z.json().parse(serialized);
}

function buildQueuedPromptPreview(prompt: string): string {
  const normalizedPrompt = prompt.trim();
  return (
    normalizedPrompt.slice(0, QUEUED_PROMPT_PREVIEW_MAX_LENGTH) +
    (normalizedPrompt.length > QUEUED_PROMPT_PREVIEW_MAX_LENGTH ? '...' : '')
  );
}

async function resolveHookChatPluginSelections(
  providerType: AgentProviderType,
  plugins: ShareablePluginRef[] | undefined,
  directSelections: ChatTabPluginSelections | undefined,
): Promise<{
  selections: ChatTabPluginSelections | undefined;
  missingDisplays: string[];
}> {
  const baseSelections = directSelections
    ? mergePluginSelections(
        undefined,
        normalizePluginSelections(directSelections),
      )
    : undefined;
  if (!plugins || plugins.length === 0) {
    return {
      selections: baseSelections,
      missingDisplays: [],
    };
  }

  const catalog = await loadShareablePluginCatalog();
  const matches = resolveShareablePluginRefs(plugins, catalog, {
    providerType,
  });
  const extraSelections: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    mcpHttpAuthPreferences: [],
  };
  const missingDisplays: string[] = [];

  for (const match of matches) {
    if (match.matchState !== 'matched') {
      missingDisplays.push(buildShareablePluginDisplay(match.ref).title);
      continue;
    }
    if (match.selection.kind === 'skill') {
      extraSelections.skillRefs.push({
        sourceId: match.selection.sourceId,
        skillName: match.selection.skillName,
      });
      continue;
    }
    extraSelections.pluginRefs.push({
      marketplaceId: match.selection.marketplaceId,
      pluginName: match.selection.pluginName,
    });
  }

  return {
    selections: mergePluginSelections(baseSelections, extraSelections),
    missingDisplays,
  };
}

function buildInitialMessages(
  ids: HookChatIds,
  prompt: string,
  userMessageId: string,
  triggerName: string,
  triggeredAt: number,
  missingPluginDisplays: string[],
  fileReferences?: FileReference[],
): PersistedChatMessage[] {
  const timestamp = Date.now();
  const unavailableText =
    missingPluginDisplays.length === 1
      ? `Hook plugin unavailable and was not enabled: ${missingPluginDisplays[0]}.`
      : missingPluginDisplays.length > 1
        ? `Some hook plugins were unavailable and were not enabled: ${missingPluginDisplays.join(', ')}.`
        : undefined;
  return [
    {
      id: ids.hookInfoMessageId,
      role: 'system',
      blocks: [{ type: 'hook_info', triggerName, timestamp: triggeredAt }],
      timestamp: triggeredAt,
    },
    ...(unavailableText
      ? [
          {
            id: ids.unavailablePluginsMessageId,
            role: 'system' as const,
            blocks: [{ type: 'text' as const, text: unavailableText }],
            timestamp,
          },
        ]
      : []),
    {
      id: userMessageId,
      role: 'user',
      userMessageSource: 'hook',
      blocks: [
        ...(fileReferences?.length
          ? [{ type: 'file_references' as const, references: fileReferences }]
          : []),
        { type: 'text', text: prompt },
      ],
      timestamp,
    },
  ];
}

function buildHookChatTab(args: {
  ids: HookChatIds;
  projectId: string;
  chatId: string;
  prompt: string;
  executionContext?: string;
  fileReferences?: FileReference[];
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: ModelHarness;
  thinkingLevel: ThinkingLevel;
  modelConfig: ResolvedAgentModelConfig;
  planMode: boolean;
  approvalMode?: ApprovalMode;
  interfaceMode?: ChatInterfaceMode;
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  missingPluginDisplays: string[];
  userMessageId: string;
  triggerName: string;
  triggeredAt: number;
  selectedRepoId?: string;
  newChatStartedWatcherFiredAt?: string;
  autoArchive?: boolean;
}): PersistedChatTab {
  return {
    ...(args.executionContext === undefined
      ? {}
      : { executionContext: args.executionContext }),
    id: args.chatId,
    title: buildHookChatTitle(args.prompt),
    messages: buildInitialMessages(
      args.ids,
      args.prompt,
      args.userMessageId,
      args.triggerName,
      args.triggeredAt,
      args.missingPluginDisplays,
      args.fileReferences,
    ),
    createdAt: new Date().toISOString(),
    ...(args.newChatStartedWatcherFiredAt
      ? { newChatStartedWatcherFiredAt: args.newChatStartedWatcherFiredAt }
      : {}),
    thinkingLevel: args.thinkingLevel,
    modelConfig: args.modelConfig,
    model: args.model,
    providerType: args.providerType,
    executionHarness: args.executionHarness,
    ...(args.planMode ? { planMode: true } : {}),
    ...(args.approvalMode ? { approvalMode: args.approvalMode } : {}),
    ...(args.interfaceMode ? { interfaceMode: args.interfaceMode } : {}),
    ...(args.pluginSelections
      ? { pluginSelections: args.pluginSelections }
      : {}),
    ...newChatPluginDefaultsStamp(args.projectId),
    ...(typeof args.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: args.deferredToolsAllowed }
      : {}),
    ...(args.selectedRepoId ? { selectedRepoId: args.selectedRepoId } : {}),
    ...(args.autoArchive === true ? { autoArchive: true } : {}),
  };
}

function buildQueuedHookChatTab(
  prepared: PreparedHookChatLaunch,
): PersistedChatTab {
  return {
    ...(prepared.executionContext === undefined
      ? {}
      : { executionContext: prepared.executionContext }),
    id: prepared.chatId,
    title: buildHookChatTitle(prepared.prompt),
    messages: [],
    createdAt: new Date().toISOString(),
    thinkingLevel: prepared.thinkingLevel,
    modelConfig: prepared.modelConfig,
    model: prepared.model,
    providerType: prepared.providerType,
    executionHarness: prepared.executionHarness,
    ...(prepared.planMode ? { planMode: true } : {}),
    ...(prepared.approvalMode ? { approvalMode: prepared.approvalMode } : {}),
    ...(prepared.interfaceMode
      ? { interfaceMode: prepared.interfaceMode }
      : {}),
    ...(prepared.pluginSelections
      ? { pluginSelections: prepared.pluginSelections }
      : {}),
    ...newChatPluginDefaultsStamp(prepared.projectId),
    ...(typeof prepared.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: prepared.deferredToolsAllowed }
      : {}),
    ...(prepared.selectedRepoId
      ? { selectedRepoId: prepared.selectedRepoId }
      : {}),
  };
}

type QueuedHookChatTarget = Pick<
  PreparedHookChatLaunch,
  'projectId' | 'worktreeId' | 'chatId'
>;

function matchesHookChat(
  entry: QueuedHookChatEntry,
  target: QueuedHookChatTarget,
): boolean {
  return (
    entry.prepared.projectId === target.projectId &&
    entry.prepared.worktreeId === target.worktreeId &&
    entry.prepared.chatId === target.chatId
  );
}

function findQueuedHookChatEntry(
  target: QueuedHookChatTarget,
): QueuedHookChatEntry | undefined {
  const waiting = Array.from(recoveringHookChats.values()).flatMap(
    ({ entry }) => (entry ? [entry] : []),
  );
  return [...queuedHookChats, ...waiting].find(
    (entry) => !entry.cancelled && matchesHookChat(entry, target),
  );
}

export function hasQueuedHookChat(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): boolean {
  return findQueuedHookChatEntry(args) !== undefined;
}

function getHookChatTargetKey(prepared: PreparedHookChatLaunch): string {
  return `${prepared.projectId}/${prepared.worktreeId}`;
}

function isHookChatStartInProgressForTarget(
  prepared: PreparedHookChatLaunch,
): boolean {
  return hookChatStartInProgressTargetKeys.has(getHookChatTargetKey(prepared));
}

function hasQueuedHookChatForTarget(prepared: PreparedHookChatLaunch): boolean {
  const targetKey = getHookChatTargetKey(prepared);
  return (
    Array.from(recoveringHookChats.values()).some(
      (entry) => entry.targetKey === targetKey,
    ) ||
    queuedHookChats.some(
      (entry) =>
        entry.cancelled !== true &&
        getHookChatTargetKey(entry.prepared) === targetKey,
    )
  );
}

function resolveWorktreeProviderDefaultThinkingLevel(
  prefs: PreferencesData,
  providerType: AgentProviderType,
  fallback: ThinkingLevel,
): ThinkingLevel {
  const providerDefault = prefs.defaultWorktreeModelByProvider[providerType];
  return providerDefault?.thinkingLevel ?? fallback;
}

function readRetainedHookCodexSpeed(
  action: Pick<ChatHookAction, 'modelConfig' | 'codexFastMode'>,
): { retainedCodexSpeed?: CodexSpeed } {
  const speed = readCodexSpeedRecord(action.modelConfig, action.codexFastMode);
  return speed === undefined ? {} : { retainedCodexSpeed: speed };
}

function hookChatLimits({
  approvalMode,
  planMode,
  plugins,
  pluginSelections,
}: ChatHookAction): string {
  return stableStringify({ approvalMode, planMode, plugins, pluginSelections });
}

async function prepareHookChatLaunch(
  args: LaunchHookChatArgs,
): Promise<PreparedHookChatLaunch> {
  const triggeredAt = Date.now();
  const source = args.action.prompt.trim();
  const uniqueSource =
    args.actions.filter(
      (candidate) =>
        candidate.type === 'chat' && candidate.prompt.trim() === source,
    ).length === 1;
  const approvalSurface = surfaceForChat(args.projectId);
  const [approvalPreferences, workspaceApprovals, manifestApprovals] =
    await Promise.all([
      readApprovalPreferencesForSurface(approvalSurface),
      readWorkspaceApprovals(args.projectId),
      readWorkspaceApprovalsManifest(args.projectId),
    ]);
  const prefs = approvalPreferences.preferences;
  const rawExplicitModel = args.action.model?.trim();
  const explicitModel = rawExplicitModel
    ? resolvePipelineModelAlias(rawExplicitModel)
    : undefined;
  if (explicitModel) assertAgentRouteModel(explicitModel);
  const inheritingAgent =
    explicitModel && isInheritingAgentModel(explicitModel)
      ? explicitModel
      : undefined;
  const keepSavedLocalDefault =
    explicitModel && !inheritingAgent
      ? undefined
      : await requireSavedLocalDefaultKept('worktree', prefs);
  const worktreeDefault =
    explicitModel && !inheritingAgent
      ? undefined
      : await resolveOptionalLaneAwareDefaultSelection(
          prefs,
          'worktree',
          {
            workspaceId: args.projectId,
          },
          approvalCompatibleDefaultProvider(prefs, 'worktree'),
        );
  const defaultModel = worktreeDefault?.requireModel().model;
  if (worktreeDefault) keepSavedLocalDefault?.(defaultModel);
  const requestedModel = inheritingAgent
    ? defaultModel && formatInheritedAgentRoute(inheritingAgent, defaultModel)
    : explicitModel || defaultModel;
  if (!requestedModel) {
    throw new Error('No dispatchable model is available (billing-lane).');
  }
  const model = resolveKnownModel(requestedModel);
  if (!model) {
    throw new Error(`Unsupported hook chat model "${requestedModel}"`);
  }

  const providerType = requireProviderForModel(model);
  const executionHarness = resolveFreshPinHarness(model, {
    intent: 'hook-launch',
  });
  if (!executionHarness) {
    throw new Error(
      `No execution harness is available for hook chat model "${model}"`,
    );
  }
  await assertAgentModelAdmission(model, {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    executionHarness,
  });
  const modelConfig = resolveProviderModelConfig(
    executionHarness,
    {
      thinkingLevel:
        args.action.thinking ??
        worktreeDefault?.selection?.thinkingLevel ??
        prefs.defaultWorktreeModelByProvider[providerType]?.thinkingLevel,
      modelConfig: args.action.modelConfig,
    },
    prefs.providerModelConfigDefaults,
  );
  const thinkingLevel = modelConfig.thinkingLevel;
  const ids = hookChatIds(args.identity);
  const { chatId, userMessageId } = ids;
  const { selections: pluginSelections, missingDisplays } =
    await resolveHookChatPluginSelections(
      executionHarness,
      args.action.plugins,
      args.action.pluginSelections,
    );
  const effectivePrefs = getEffectiveClaudeChatModePreferences(prefs);
  const interfaceMode =
    providerType === 'claude' &&
    effectivePrefs.defaultChatInterfaceMode !== 'canopy'
      ? effectivePrefs.defaultChatInterfaceMode
      : undefined;
  const approvalMode = resolveApprovalMode({
    hookMode: args.action.approvalMode,
    workspaceDefault: workspaceApprovals.defaultMode,
    canopyJsonDefault: manifestApprovals.defaultMode,
    surface: approvalSurface,
    defaults: approvalPreferences.defaults,
  });
  const resolvedPrompt = await resolveConfiguredPrompt({
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    providerType,
    executionHarness,
    selectedRepoId: args.selectedRepoId,
    prompt: args.prompt,
    promptReferences: args.action.promptReferences,
    interpolateText: args.interpolateText,
  });

  return {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    sourceDigest: hookPromptDigest(source),
    definitionSource: args.definitionSource,
    conditionDigest: hookPromptDigest(
      JSON.stringify(args.action['if-command'] ?? null),
    ),
    uniqueSource,
    ...(args.hookSource && {
      hookSource: {
        ...args.hookSource,
        settings: hookChatLimits(args.action),
        planned: args.action.planMode === true,
      },
    }),
    ...(args.botModeOrigins !== undefined && {
      botModeOrigins: args.botModeOrigins,
    }),
    prompt: resolvedPrompt.prompt,
    executionContext: args.action.executionContext ?? 'personal',
    fileReferences: resolvedPrompt.fileReferences,
    triggerName: args.triggerName,
    triggeredAt,
    getWindow: args.getWindow,
    model,
    providerType,
    executionHarness,
    modelConfig,
    ...(executionHarness === 'codex'
      ? { retainedCodexSpeed: modelConfig.speed }
      : readRetainedHookCodexSpeed(args.action)),
    thinkingLevel,
    planMode: args.action.planMode === true,
    approvalMode,
    pluginSelections: resolvedPrompt.referencedPluginSelections
      ? mergePluginSelections(
          pluginSelections,
          resolvedPrompt.referencedPluginSelections,
        )
      : pluginSelections,
    missingPluginDisplays: missingDisplays,
    chatId,
    userMessageId,
    identity: args.identity,
    ids,
    ...(interfaceMode ? { interfaceMode } : {}),
    ...(args.selectedRepoId ? { selectedRepoId: args.selectedRepoId } : {}),
    ...(args.action.autoArchive === true ? { autoArchive: true } : {}),
  };
}

function startedHookChatTab(
  prepared: PreparedHookChatLaunch,
  newChatStartedAt: string,
): PersistedChatTab {
  return buildHookChatTab({
    ids: prepared.ids,
    projectId: prepared.projectId,
    chatId: prepared.chatId,
    prompt: prepared.prompt,
    executionContext: prepared.executionContext,
    fileReferences: prepared.fileReferences,
    model: prepared.model,
    providerType: prepared.providerType,
    executionHarness: prepared.executionHarness,
    modelConfig: prepared.modelConfig,
    thinkingLevel: prepared.thinkingLevel,
    planMode: prepared.planMode,
    approvalMode: prepared.approvalMode,
    ...(prepared.interfaceMode
      ? { interfaceMode: prepared.interfaceMode }
      : {}),
    pluginSelections: prepared.pluginSelections,
    deferredToolsAllowed: prepared.deferredToolsAllowed,
    missingPluginDisplays: prepared.missingPluginDisplays,
    userMessageId: prepared.userMessageId,
    triggerName: prepared.triggerName,
    triggeredAt: prepared.triggeredAt,
    newChatStartedWatcherFiredAt: newChatStartedAt,
    ...(prepared.selectedRepoId
      ? { selectedRepoId: prepared.selectedRepoId }
      : {}),
    ...(prepared.autoArchive === true ? { autoArchive: true } : {}),
  });
}

const daemonHookChatTab = (
  prepared: PreparedHookChatLaunch,
): PersistedChatTab => startedHookChatTab(prepared, new Date().toISOString());

function startPreparedHookChat(
  queuedEntry: QueuedHookChatEntry,
): Promise<HookChatStartOutcome> {
  const { prepared } = queuedEntry;
  return startHookChatOnDaemon(
    queuedEntry,
    daemonHookChatTab,
    async (mode) => {
      if (
        !queuedEntry.recovery &&
        mode === prepared.approvalMode &&
        !queuedEntry.failedSetting
      )
        return;
      queuedEntry.revision += 1;
      if (mode !== prepared.approvalMode)
        queuedEntry.unconfirmedStartMode = mode;
      await getHookQueue().saveEdit(
        savedQueuedHookChat(queuedEntry, queuedEntry.revision, mode),
      );
      prepared.approvalMode = mode;
      queuedEntry.savedApprovalMode = mode;
      queuedEntry.unconfirmedStartMode = undefined;
      queuedEntry.failedSetting = undefined;
      if (queuedEntry.recovery) queuedEntry.replayOf = { ...prepared };
    },
    queuedEntry.recovery
      ? (createdInPlan) => recheckRecoveredChat(queuedEntry, createdInPlan)
      : undefined,
    checksHookAgain(queuedEntry)
      ? (createdInPlan) => recheckHookChat(queuedEntry, createdInPlan)
      : undefined,
  );
}

const WAITING_FOR_SESSIONS = 'Waiting for active chat sessions to finish.';
const START_RETRY_REASON = "Couldn't start yet. Trying again.";
const MEMORY_WAIT_REASON = 'Starts when memory frees up. Nothing is lost.';
const MODEL_UNAVAILABLE_REASON =
  "This prompt's model isn't available now. Trying again. You can cancel it.";

function recoveryWaitReason(error: unknown): string {
  return error instanceof Error &&
    error.name === 'OperationRecoveryUnavailableError'
    ? error.message
    : START_RETRY_REASON;
}

function queuedApprovalStatus({
  prepared,
  queueId,
  failedApprovalMode,
  failedSetting,
  approvalHolds,
  statusOrder,
  waitReason,
}: QueuedHookChatEntry): QueuedHookApprovalStatus {
  const retry =
    failedApprovalMode === 'ask' ? 'Choose Ask again' : 'Choose a mode again';
  const reason =
    failedApprovalMode === undefined
      ? failedSetting
        ? `Couldn't save ${failedSetting}. Change Plan to try again.`
        : (waitReason ?? WAITING_FOR_SESSIONS)
      : failedSetting
        ? `Couldn't save the approval mode or ${failedSetting}. ${retry} to save pending changes or cancel this chat.`
        : `Couldn't save the approval mode. ${retry} or cancel this chat.`;
  return {
    queueId,
    statusOrder: statusOrder ?? 0,
    approvalMode: approvalHolds ? approvalHolds.settled : prepared.approvalMode,
    reason,
  };
}

function waitingPlaceholderEvent(
  prepared: PreparedHookChatLaunch,
  { queueId, statusOrder, reason, approvalMode }: QueuedHookApprovalStatus,
  forceLocked?: true,
): HookChatTabStartedEvent {
  return {
    projectId: prepared.projectId,
    worktreeId: prepared.worktreeId,
    chatId: prepared.chatId,
    tab: buildQueuedHookChatTab({ ...prepared, approvalMode }),
    activateTab: false,
    queuedMessage: {
      statusOrder,
      queueId,
      text: buildQueuedPromptPreview(prepared.prompt),
      reason,
      ...(forceLocked && { forceLocked }),
      hookInfo: {
        triggerName: prepared.triggerName,
        timestamp: prepared.triggeredAt,
      },
    },
  };
}

function queuedPlaceholderEvent(
  entry: QueuedHookChatEntry,
): HookChatTabStartedEvent {
  return waitingPlaceholderEvent(
    entry.prepared,
    queuedApprovalStatus(entry),
    entry.forceLocked,
  );
}

class HookQueueEntryExistsError extends Error {}

function newQueuedHookChatEntry(
  prepared: PreparedHookChatLaunch,
): QueuedHookChatEntry {
  return {
    queueId: prepared.ids.queueId,
    prepared,
    cancelled: false,
    startExposed: false,
    latestModelUpdateSequence: 0,
    pendingModelUpdateCount: 0,
    admission: Promise.resolve(),
    recovering: false,
    savedApprovalMode: prepared.approvalMode,
    revision: 1,
    latestEdit: 0,
    pendingWriteCount: 0,
    writeChain: Promise.resolve(),
    cancelPending: false,
  };
}

async function admitQueuedHookChat(entry: QueuedHookChatEntry): Promise<void> {
  const { prepared } = entry;
  if (!prepared.sourceDigest) throw new Error('Missing hook chat action.');
  const admitted = await getHookQueue().enqueue({
    chatBinding: {
      sourceDigest: prepared.sourceDigest,
      uniqueSource: prepared.uniqueSource,
      ...(prepared.definitionSource && {
        definitionSource: prepared.definitionSource,
      }),
      ...(prepared.conditionDigest && {
        conditionDigest: prepared.conditionDigest,
      }),
      promptDigest: hookPromptDigest(prepared.prompt),
      planMode: prepared.planMode,
    },
    kind: 'chat',
    queueId: entry.queueId,
    runOperationId: prepared.identity.operationId,
    actionIndex: prepared.identity.actionIndex,
    scope: {
      workspaceId: prepared.projectId,
      worktreeId: prepared.worktreeId,
      chatId: prepared.chatId,
    },
    payload: toQueuedHookChatPayload(prepared),
  });
  if (admitted.status === 'existing') throw new HookQueueEntryExistsError();
  entry.operationId = admitted.operationId;
  takenOverHookChats.add(admitted.operationId);
}

async function startSavedHookChat(
  prepared: PreparedHookChatLaunch,
): Promise<HookChatLaunchResult> {
  const { chatId } = prepared;
  const entry = newQueuedHookChatEntry(prepared);
  await admitQueuedHookChat(entry);
  startingQueuedHookChats.set(entry.queueId, entry);
  const start = startQueuedHookChat(entry);
  entry.startCompletion = start;
  try {
    return toLaunchResult(await start, chatId);
  } catch (error) {
    if (!entry.startTransitionFailed)
      throw await directStartError(entry, error);
    return { status: 'queued', chatId, queueId: entry.queueId };
  } finally {
    if (!entry.cancelled) startingQueuedHookChats.delete(entry.queueId);
  }
}

function reportQueuedHookChatFailure(
  entry: QueuedHookChatEntry,
  error: unknown,
): void {
  if (!entry.cancelled && !entry.startTransitionFailed)
    reportQueuedStartFailure(entry, error);
}

async function queuePreparedHookChat(
  prepared: PreparedHookChatLaunch,
): Promise<string> {
  const queueId = prepared.ids.queueId;
  const entry = newQueuedHookChatEntry(prepared);
  const targetKey = getHookChatTargetKey(prepared);
  if (
    Array.from(recoveringHookChats.values()).some(
      (waiting) => !waiting.held && waiting.targetKey === targetKey,
    )
  )
    entry.recovery = {
      authority: {
        planMode: prepared.planMode,
        approvalMode: prepared.approvalMode ?? 'ask',
        pluginSelections: prepared.pluginSelections,
        deferredToolsAllowed: prepared.deferredToolsAllowed,
      },
    };
  queuedHookChats.push(entry);
  entry.admission = admitQueuedHookChat(entry);
  try {
    await entry.admission;
  } catch (error) {
    removeQueuedHookChat(entry);
    scheduleDrain();
    if (error instanceof HookQueueEntryExistsError) return queueId;
    throw error;
  }
  if (entry.cancelled) {
    await finishQueue(entry, 'cancelled');
    return queueId;
  }
  const startedDelivered = sendToWindow(
    prepared.getWindow(),
    IPC_CHANNELS.chatHookTabStarted,
    queuedPlaceholderEvent(entry),
  );
  if (!startedDelivered)
    logMainProcessInfo(
      `[hook-chat] No window received hook chat ${prepared.chatId}; it is queued in the background.`,
    );
  scheduleDrain();
  return queueId;
}

function removeQueuedHookChat(entry: QueuedHookChatEntry): void {
  clearTimeout(entry.startRetry);
  const index = queuedHookChats.indexOf(entry);
  if (index >= 0) queuedHookChats.splice(index, 1);
}

function rememberRestriction(
  entry: QueuedHookChatEntry,
  mode: ApprovalMode,
): void {
  const saved = entry.prepared.approvalMode ?? 'ask';
  if (lessPermissiveApprovalMode(saved, mode) === saved) return;
  const pending = entry.pendingRestriction;
  if (!pending || lessPermissiveApprovalMode(pending.mode, mode) === mode)
    entry.pendingRestriction = { mode, failed: false };
}

function withinUnsavedLimits(
  entry: QueuedHookChatEntry,
  wanted: ApprovalMode | undefined,
): ApprovalMode | undefined {
  return [entry.pendingRestriction?.mode, entry.unconfirmedStartMode].reduce(
    (mode, limit) =>
      limit === undefined
        ? mode
        : lessPermissiveApprovalMode(mode ?? 'ask', limit),
    wanted,
  );
}

function settingsApprovalMode(
  entry: QueuedHookChatEntry,
): ApprovalMode | undefined {
  return withinUnsavedLimits(entry, entry.prepared.approvalMode);
}

function savedQueuedHookChat(
  entry: QueuedHookChatEntry,
  revision = entry.revision,
  approvalMode = settingsApprovalMode(entry),
): HookQueueSavedEntry {
  return {
    version: 1,
    kind: 'chat',
    queueId: entry.queueId,
    runOperationId: entry.prepared.identity.operationId,
    actionIndex: entry.prepared.identity.actionIndex,
    revision: entry.revision,
    savedAt: new Date().toISOString(),
    payload: toQueuedHookChatPayload({ ...entry.prepared, approvalMode }),
  };
}

function chainQueuedHookChatWrite<T>(
  entry: QueuedHookChatEntry,
  write: () => Promise<T>,
): Promise<T> {
  entry.pendingWriteCount += 1;
  const result = entry.writeChain.then(write).finally(() => {
    entry.pendingWriteCount -= 1;
    scheduleDrain();
  });
  entry.writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function updateQueuedSaveStatus(
  entry: QueuedHookChatEntry,
  failedApprovalMode: ApprovalMode | undefined,
  failedSetting: QueuedSetting | undefined,
): void {
  const refresh =
    entry.failedApprovalMode !== failedApprovalMode ||
    entry.failedSetting !== failedSetting;
  entry.failedApprovalMode = failedApprovalMode;
  entry.failedSetting = failedSetting;
  if (refresh) publishQueuedStatus(entry);
}

function publishQueuedStatus(entry: QueuedHookChatEntry): void {
  if (entry.approvalHolds) return;
  if (entry.cancelled || !entry.operationId) return;
  if (
    !queuedHookChats.includes(entry) &&
    recoveringHookChats.get(entry.queueId)?.entry !== entry
  )
    return;
  entry.statusOrder = (entry.statusOrder ?? 0) + 1;
  try {
    sendToWindow(entry.prepared.getWindow(), IPC_CHANNELS.chatHookTabStarted, {
      ...queuedPlaceholderEvent(entry),
      queuedHookStatusOnly: true,
    });
  } catch (error) {
    logMainProcessWarn(
      '[hook-chat] Could not update the queued hook chat status.',
      error,
    );
  }
}

interface ApprovalSaveOptions {
  canSave?: () => boolean;
  onNotSent?: () => void;
  acceptsWidening?: () => boolean;
  rollback?: boolean;
}

function persistQueuedHookChat(
  entry: QueuedHookChatEntry,
  change:
    | { setting: QueuedSetting; deferredRetry?: boolean }
    | ({ approvalMode: ApprovalMode } & ApprovalSaveOptions),
): Promise<void> {
  let approvalMode = 'approvalMode' in change ? change.approvalMode : undefined;
  const pendingAtRequest = entry.pendingRestriction;
  const rollback = 'rollback' in change && change.rollback;
  const canSave = 'canSave' in change ? change.canSave : undefined;
  entry.pendingWriteCount += 1;
  const edit = ++entry.latestEdit;
  const deferred = 'setting' in change && change.deferredRetry;
  if ('setting' in change) {
    entry.latestSettingEdit = edit;
    entry.deferredSettingRetry = undefined;
  }
  const retryCurrent = (): boolean =>
    entry.latestEdit === edit &&
    !entry.cancelled &&
    !entry.cancelPending &&
    !entry.coreCancelPending;
  let unsent = false;
  let expiredBeforeSend = false;
  const attempt = async (): Promise<void> => {
    if (!entry.operationId) await entry.admission;
    if (deferred && !retryCurrent()) return;
    if (canSave && !canSave()) return;
    const bound = settingsApprovalMode(entry);
    if (rollback && approvalMode)
      approvalMode = withinUnsavedLimits(entry, approvalMode);
    const revision = ++entry.revision;
    const freeRevision = (): void => {
      if (entry.revision === revision) entry.revision -= 1;
    };
    const saved = await getHookQueue().saveEdit(
      savedQueuedHookChat(entry, revision, approvalMode ?? bound),
      {
        canSave:
          approvalMode === undefined || rollback
            ? (): boolean =>
                (!deferred || retryCurrent()) &&
                settingsApprovalMode(entry) === bound
            : canSave,
        onNotSent: (expired) => {
          freeRevision();
          unsent = true;
          expiredBeforeSend = expired;
          if ('approvalMode' in change) change.onNotSent?.();
        },
        limitToSavedApprovalMode:
          approvalMode === undefined &&
          (entry.failedApprovalMode !== undefined ||
            entry.pendingRestriction !== undefined),
      },
    );
    if (saved === false) {
      freeRevision();
      if ('setting' in change) throw new Error('Queued approval mode changed.');
      return;
    }
    entry.deferredSettingRetry = undefined;
    entry.savedApprovalMode = approvalMode ?? bound;
    if (approvalMode !== undefined) {
      entry.prepared.approvalMode = approvalMode;
      if (
        'approvalMode' in change &&
        !rollback &&
        (change.acceptsWidening?.() ?? true)
      ) {
        entry.approvalModeChosen = true;
        entry.unconfirmedStartMode = undefined;
      }
      const pending = entry.pendingRestriction;
      if (pending) {
        const coversRestriction =
          lessPermissiveApprovalMode(pending.mode, approvalMode) ===
          approvalMode;
        const acceptedReplacement =
          pendingAtRequest === pending &&
          !rollback &&
          'approvalMode' in change &&
          (change.acceptsWidening?.() ?? !canSave);
        if (coversRestriction || acceptedReplacement)
          entry.pendingRestriction = undefined;
      }
    }
    updateQueuedSaveStatus(
      entry,
      approvalMode === undefined ? entry.failedApprovalMode : undefined,
      undefined,
    );
  };
  const write = entry.writeChain.then(async () => {
    try {
      await attempt();
    } catch (error) {
      if (!expiredBeforeSend || !('setting' in change) || deferred) throw error;
      if (entry.approvalHolds && entry.latestSettingEdit === edit) {
        entry.deferredSettingRetry = change.setting;
        throw error;
      }
      if (!retryCurrent() || entry.approvalHolds) throw error;
      await attempt();
    }
  });
  entry.writeChain = write
    .catch((error: unknown) => {
      const pending = entry.pendingRestriction;
      if (
        pending &&
        pending === pendingAtRequest &&
        pending.mode === approvalMode
      )
        pending.failed = true;
      let failedSetting = entry.failedSetting;
      if ('setting' in change) {
        failedSetting =
          failedSetting && failedSetting !== change.setting
            ? 'other settings'
            : change.setting;
      }
      const confirmed = entry.prepared.approvalMode ?? 'ask';
      const unsentWidening =
        unsent &&
        approvalMode !== undefined &&
        approvalMode !== confirmed &&
        lessPermissiveApprovalMode(confirmed, approvalMode) === confirmed;
      const alreadySaved =
        approvalMode !== undefined &&
        approvalMode === entry.prepared.approvalMode &&
        approvalMode === entry.savedApprovalMode &&
        entry.failedApprovalMode === undefined &&
        entry.pendingRestriction === undefined;
      updateQueuedSaveStatus(
        entry,
        unsentWidening || alreadySaved
          ? entry.failedApprovalMode
          : (approvalMode ?? entry.failedApprovalMode),
        failedSetting,
      );
      logMainProcessWarn(
        '[hook-chat] Could not save a queued hook chat edit.',
        error,
      );
    })
    .finally(() => {
      entry.pendingWriteCount -= 1;
      scheduleDrain();
    });
  return write;
}

async function persistNow(entry: QueuedHookChatEntry): Promise<void> {
  try {
    await getHookQueue().saveEdit(savedQueuedHookChat(entry));
    entry.failedSetting = undefined;
  } catch (error) {
    logMainProcessWarn(
      '[hook-chat] Could not save a queued hook chat edit.',
      error,
    );
  }
}

async function finishQueue(
  entry: QueuedHookChatEntry,
  outcome: unknown,
): Promise<boolean> {
  if (!entry.operationId) return true;
  try {
    if (
      outcome === 'started' ||
      outcome === 'already_started' ||
      outcome === 'removed'
    )
      await getHookQueue().finishStarted(entry.operationId, entry.queueId, {
        kind: 'chat',
        chatId: entry.prepared.chatId,
        result: outcome,
      });
    else if (outcome === 'cancelled')
      await getHookQueue().finishCancelled(entry.operationId, entry.queueId);
    else
      await getHookQueue().finishFailed(
        entry.operationId,
        entry.queueId,
        'core.initiatedWork.hookQueue.startFailed',
        'The queued hook chat could not start.',
      );
    return true;
  } catch (error) {
    logMainProcessWarn(
      '[hook-chat] Could not record how a queued hook chat ended.',
      error,
    );
    if (outcome === 'cancelled') throw error;
    return false;
  }
}

function showWaitingPlaceholder(
  entry: QueuedHookChatEntry,
  window: BrowserWindow | null,
): boolean {
  const show = (): boolean =>
    sendToWindow(
      window,
      IPC_CHANNELS.chatHookTabStarted,
      queuedPlaceholderEvent(entry),
    );
  if (entry.forceLocked || !hookChatMayHaveStarted(entry.queueId))
    return show();
  void isHookChatOpen(entry.prepared).then((open) => {
    if (open === false && !entry.cancelled && queuedHookChats.includes(entry))
      show();
  });
  return true;
}

function endCancelledClaim(entry: QueuedHookChatEntry): void {
  const { claimId } = entry;
  if (claimId === undefined || hookChatMayHaveStarted(entry.queueId)) return;
  entry.claimId = undefined;
  const { chatId, userMessageId } = entry.prepared;
  void Promise.resolve()
    .then(() =>
      getHookChatClaims().recordNotAccepted(
        claimId,
        { chatId, userMessageId },
        'cancelled',
      ),
    )
    .catch((error: unknown) =>
      logMainProcessWarn(
        '[hook-chat] Could not close the claim of a cancelled hook chat.',
        error,
      ),
    );
}

const WAITING_START_RETRY_MS = 30_000;

function retryWaitingStart(entry: QueuedHookChatEntry, error?: unknown): void {
  entry.waitReason = recoveryWaitReason(error);
  if (entry.recovery) entry.forceLocked = true;
  entry.statusOrder = (entry.statusOrder ?? 0) + 1;
  showWaitingPlaceholder(entry, entry.prepared.getWindow());
  clearTimeout(entry.startRetry);
  entry.startRetry = setTimeout(() => {
    entry.startTransitionFailed = false;
    scheduleDrain();
  }, WAITING_START_RETRY_MS);
  entry.startRetry.unref();
}

async function recoveredChatAuthority(
  payload: QueuedHookChatPayload,
  worktreeId: string,
  action: ChatHookAction,
  phase: 'resume' | 'start',
): Promise<ResumedHookChatAuthority> {
  const references = resolveConfiguredPrompt({
    projectId: payload.projectId,
    worktreeId,
    providerType: payload.providerType,
    executionHarness: payload.executionHarness,
    selectedRepoId: payload.selectedRepoId,
    prompt: action.prompt,
    promptReferences: action.promptReferences,
  }).then((resolved) => resolved.referencedPluginSelections);
  const [approvalMode, hookPlugins, referencedPlugins] = await Promise.all([
    deriveQueuedHookChatApprovalMode(payload.projectId, action.approvalMode),
    resolveHookChatPluginSelections(
      payload.executionHarness,
      action.plugins,
      action.pluginSelections,
    ),
    phase === 'resume' ? references.catch(() => undefined) : references,
  ]);
  return narrowResumedHookChat(payload, {
    planMode: action.planMode === true,
    approvalMode,
    pluginSelections: referencedPlugins
      ? mergePluginSelections(hookPlugins.selections, referencedPlugins)
      : hookPlugins.selections,
    deferredToolsAllowed: undefined,
  });
}

function isModelUnavailable(model: string): boolean {
  const known = resolveKnownModel(model);
  return known === undefined || getProviderForModel(known) === undefined;
}

function recoveredAccount(
  saved: Pick<QueuedHookChatPayload, 'executionContext'>,
  action: ChatHookAction,
): string | undefined {
  const account = action.executionContext ?? 'personal';
  return (saved.executionContext ?? account) === account ? account : undefined;
}

async function recheckRecoveredChat(
  entry: QueuedHookChatEntry,
  createdInPlan = true,
): Promise<void> {
  const { prepared, recovery, operationId } = entry;
  if (!recovery || !operationId) return;
  const operation =
    recovery.operation ?? (await getHookQueue().getOperation(operationId));
  if (!operation)
    throw new RecoveredHookInvalidatedError(QUEUED_HOOK_CHAT_SCOPE_MISMATCH);
  const valid = await readRecoveredChatAction(operation, prepared.prompt);
  if (entry.cancelled) return;
  if ('message' in valid)
    throw new RecoveredHookInvalidatedError(valid.message);
  const executionContext = recoveredAccount(prepared, valid.action);
  if (executionContext === undefined)
    throw new RecoveredHookInvalidatedError(QUEUED_HOOK_CHAT_SCOPE_MISMATCH);
  recovery.authority.planMode ||= valid.action.planMode === true;
  const current = await recoveredChatAuthority(
    prepared,
    prepared.worktreeId,
    valid.action,
    'start',
  );
  recovery.authority = narrowResumedHookChat(recovery.authority, current);
  Object.assign(prepared, recovery.authority, { executionContext });
  if (isModelUnavailable(prepared.model))
    throw new OperationRecoveryUnavailableError(MODEL_UNAVAILABLE_REASON);
  await assertPlanServed(prepared, createdInPlan);
  hookShutdownSignal.throwIfAborted();
}

async function assertPlanServed(
  prepared: PreparedHookChatLaunch,
  createdInPlan: boolean,
): Promise<void> {
  if (
    prepared.planMode &&
    !(await recoveredHookChatPlans(prepared, daemonHookChatTab, createdInPlan))
  )
    throw new OperationRecoveryUnavailableError(
      'This chat needs a model and interface that support Plan mode.',
    );
}

async function recheckWaitingChat(
  entry: QueuedHookChatEntry,
  source: NonNullable<PreparedHookChatLaunch['hookSource']>,
  createdInPlan: boolean,
): Promise<void> {
  const { prepared } = entry;
  const now = await readWaitingHookActions(
    prepared.projectId,
    prepared.worktreeId,
    source,
  );
  if (entry.cancelled) return;
  if ('message' in now) throw new RecoveredHookInvalidatedError(now.message);
  const matches = now.actions.filter(
    (action) =>
      hookPromptDigest(action.prompt.trim()) === prepared.sourceDigest,
  );
  const unchanged = matches.find(
    (action) => hookChatLimits(action) === source.settings,
  );
  if (unchanged) {
    if (!entry.approvalModeChosen)
      prepared.approvalMode = lessPermissiveApprovalMode(
        prepared.approvalMode ?? 'ask',
        await deriveQueuedHookChatApprovalMode(
          prepared.projectId,
          unchanged.approvalMode,
        ),
      );
    return;
  }
  const [action] = matches;
  if (!action || matches.length > 1) {
    prepared.approvalMode = 'ask';
    return;
  }
  const narrowed = await recoveredChatAuthority(
    prepared,
    prepared.worktreeId,
    action,
    'start',
  );
  if (!source.planned)
    await assertPlanServed({ ...prepared, ...narrowed }, createdInPlan);
  Object.assign(prepared, narrowed);
}

function checksHookAgain({ recovery, prepared }: QueuedHookChatEntry): boolean {
  return recovery !== undefined || prepared.hookSource !== undefined;
}

async function recheckHookChat(
  entry: QueuedHookChatEntry,
  createdInPlan = true,
): Promise<void> {
  const { hookSource } = entry.prepared;
  if (entry.recovery) await recheckRecoveredChat(entry, createdInPlan);
  else if (hookSource)
    await recheckWaitingChat(entry, hookSource, createdInPlan);
}

async function startQueuedHookChat(
  entry: QueuedHookChatEntry,
  forced = false,
  forceRequestId?: string,
): Promise<HookChatStartOutcome> {
  clearTimeout(entry.startRetry);
  if (!entry.operationId) return 'cancelled';
  const retryingSetting = entry.failedSetting;
  if (retryingSetting) await persistNow(entry);
  entry.startTransitionFailed = false;
  entry.policyHold = false;
  try {
    const marked = await getHookQueue().markStarting(
      entry.operationId,
      forceRequestId,
    );
    if (marked === 'ended') return 'cancelled';
    if (marked === 'forceExpired') {
      if (!entry.cancelled && !entry.coreCancelPending) {
        queuedHookChats.unshift(entry);
        if (retryingSetting && !entry.failedSetting) publishQueuedStatus(entry);
      }
      return 'cancelled';
    }
  } catch (error) {
    if (!entry.cancelled) {
      if (isHookRecordEnded(error)) {
        entry.unsettled = true;
        entry.problem = hookChatMayHaveStarted(entry.queueId)
          ? 'unknown'
          : 'not_started';
        throw error;
      }
      entry.startTransitionFailed = true;
      queuedHookChats.unshift(entry);
      retryWaitingStart(entry);
    }
    throw error;
  }
  let outcome: HookChatStartOutcome;
  try {
    if (checksHookAgain(entry)) {
      entry.waits = true;
      entry.policyHold = true;
      await recheckHookChat(entry);
      if (entry.cancelled) return 'cancelled';
      if (!forced && isMemoryHoldActive())
        throw new OperationRecoveryUnavailableError(MEMORY_WAIT_REASON);
      entry.waits = false;
      entry.policyHold = false;
    }
    outcome = await startPreparedHookChat(entry);
  } catch (error) {
    if (error instanceof RecoveredHookInvalidatedError) {
      entry.waits = false;
      if (hookChatMayHaveStarted(entry.queueId)) entry.problem = 'unknown';
      else if (entry.problem !== 'prompt_not_run')
        entry.problem = 'not_started';
    }
    if (entry.stoppingHook) await entry.stoppingHook.catch(() => undefined);
    if (entry.cancelled && entry.splitWaiting) return 'cancelled';
    if (entry.waits && !entry.cancelled) {
      entry.startTransitionFailed = true;
      if (entry.policyHold && entry.recoveryOrder !== undefined)
        insertRecoveredChat(entry, entry.recoveryOrder);
      else queuedHookChats.unshift(entry);
      retryWaitingStart(entry, error);
    } else if (!entry.coreCancelPending && !entry.unsettled) {
      const ended =
        error instanceof RecoveredHookInvalidatedError &&
        entry.claimId !== undefined
          ? await endUnansweredStart(entry)
          : await finishQueue(entry, error);
      if (!ended) entry.unsettled = true;
    }
    throw error;
  }
  if (entry.stoppingHook) await entry.stoppingHook.catch(() => undefined);
  if (entry.cancelled && entry.splitWaiting) return 'cancelled';
  if (!(outcome === 'cancelled' && entry.coreCancelPending))
    await finishQueue(entry, outcome);
  if (
    outcome === 'removed' ||
    (outcome === 'already_started' && entry.forceLocked)
  )
    sendToWindow(
      entry.prepared.getWindow(),
      IPC_CHANNELS.chatHookQueueRemoved,
      {
        projectId: entry.prepared.projectId,
        worktreeId: entry.prepared.worktreeId,
        chatId: entry.prepared.chatId,
        queueId: entry.queueId,
      },
    );
  return outcome;
}

function resumeQueuedHookChat(
  previous: QueuedHookChatEntry,
  recovered: QueuedHookChatEntry,
): QueuedHookChatEntry {
  const old = previous.prepared;
  const next = recovered.prepared;
  const sameChat =
    old.projectId === next.projectId &&
    old.worktreeId === next.worktreeId &&
    old.chatId === next.chatId &&
    old.userMessageId === next.userMessageId;
  removeQueuedHookChat(previous);
  return Object.assign(
    previous,
    {
      startCompletion: undefined,
      startTransitionFailed: undefined,
      policyHold: undefined,
      approvalModeChosen: undefined,
      problem: undefined,
      claimId: undefined,
      unsettled: undefined,
      waits: undefined,
      splitWaiting: undefined,
      startRetry: undefined,
      waitReason: undefined,
      forceLocked: undefined,
    },
    recovered,
    {
      prepared: {
        ...next,
        ...(sameChat &&
          old.botModeOrigins !== undefined && {
            botModeOrigins: old.botModeOrigins,
          }),
        approvalMode: lessPermissiveApprovalMode(
          recovered.prepared.approvalMode ?? 'ask',
          previous.prepared.approvalMode ?? 'ask',
        ),
      },
      revision: Math.max(previous.revision, recovered.revision),
      latestEdit: previous.latestEdit,
      latestModelUpdateSequence: previous.latestModelUpdateSequence,
      pendingModelUpdateCount: previous.pendingModelUpdateCount,
      pendingWriteCount: previous.pendingWriteCount,
      writeChain: previous.writeChain,
      cancelPending: previous.cancelPending,
    },
  );
}

function takeReplacedHookChat(
  reservation: HookChatReservation,
  ref: HookQueueEntryRef,
): QueuedHookChatEntry | undefined {
  reservation.replaces ??= queuedHookChats.find(
    (entry) =>
      !entry.cancelled &&
      entry.queueId === ref.queueId &&
      entry.operationId === ref.operationId,
  );
  if (reservation.replaces) removeQueuedHookChat(reservation.replaces);
  return reservation.replaces;
}

function insertRecoveredChat(entry: QueuedHookChatEntry, order: number): void {
  const index = queuedHookChats.findIndex(
    (candidate) =>
      candidate.recoveryOrder === undefined || candidate.recoveryOrder > order,
  );
  queuedHookChats.splice(index < 0 ? queuedHookChats.length : index, 0, entry);
}

let memoryReleaseQueueIds = new Set<string>();
let memoryReleaseNextStartAtMs = 0;
let memoryReleaseTimer: ReturnType<typeof setTimeout> | undefined;

function waitForMemoryReleaseSlot(entry: QueuedHookChatEntry): boolean {
  if (!memoryReleaseQueueIds.has(entry.queueId)) return false;
  const waitMs = memoryReleaseNextStartAtMs - Date.now();
  if (waitMs > 0) {
    memoryReleaseTimer ??= setTimeout(() => {
      memoryReleaseTimer = undefined;
      scheduleDrain();
    }, waitMs);
    memoryReleaseTimer.unref();
    return true;
  }
  memoryReleaseQueueIds.delete(entry.queueId);
  memoryReleaseNextStartAtMs = Date.now() + MEMORY_RELEASE_STAGGER_MS;
  return false;
}

function pruneMemoryReleaseQueueIds(): void {
  if (memoryReleaseQueueIds.size === 0) return;
  const queuedIds = new Set(
    queuedHookChats
      .filter((entry) => entry.cancelled !== true)
      .map((entry) => entry.queueId),
  );
  for (const queueId of memoryReleaseQueueIds) {
    if (!queuedIds.has(queueId)) memoryReleaseQueueIds.delete(queueId);
  }
}

function scheduleDrain(): void {
  while (queuedHookChats[0]?.cancelled === true) {
    queuedHookChats.shift();
  }
  if (isMemoryHoldActive()) return;
  pruneMemoryReleaseQueueIds();

  const reservations = new Map<string, number>();
  for (const {
    targetKey,
    recoveryOrder,
    held,
  } of recoveringHookChats.values()) {
    if (!held)
      reservations.set(
        targetKey,
        Math.min(reservations.get(targetKey) ?? Infinity, recoveryOrder),
      );
  }
  const blockedTargetKeys = new Set<string>();
  let nextEntry: QueuedHookChatEntry | undefined;
  let nextEntryIndex = -1;
  for (let index = 0; index < queuedHookChats.length; index += 1) {
    const entry = queuedHookChats[index];
    if (!entry || entry.cancelled === true) {
      continue;
    }

    const targetKey = getHookChatTargetKey(entry.prepared);
    if (
      entry.policyHold &&
      (entry.startTransitionFailed || entry.coreCancelPending)
    )
      continue;
    const reserved = reservations.get(targetKey);
    if (
      blockedTargetKeys.has(targetKey) ||
      (reserved !== undefined && reserved < (entry.recoveryOrder ?? Infinity))
    ) {
      continue;
    }

    if (
      hookChatStartInProgressTargetKeys.has(targetKey) ||
      entry.operationId === undefined ||
      entry.recovering ||
      entry.cancelPending ||
      entry.coreCancelPending ||
      entry.startTransitionFailed ||
      entry.pendingWriteCount > 0 ||
      entry.retryingForForce ||
      entry.pendingRestriction !== undefined ||
      entry.failedApprovalMode !== undefined ||
      entry.pendingModelUpdateCount > 0 ||
      worktreeChatsWork(entry.prepared)
    ) {
      blockedTargetKeys.add(targetKey);
      continue;
    }

    nextEntry = entry;
    nextEntryIndex = index;
    break;
  }

  if (!nextEntry || nextEntryIndex < 0) {
    return;
  }
  if (waitForMemoryReleaseSlot(nextEntry)) return;

  queuedHookChats.splice(nextEntryIndex, 1);

  hookChatStartInProgressTargetKeys.add(
    getHookChatTargetKey(nextEntry.prepared),
  );
  startingQueuedHookChats.set(nextEntry.queueId, nextEntry);
  const start = startQueuedHookChat(nextEntry);
  nextEntry.startCompletion = start;
  void start
    .catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.error('[hook-chat] Failed to start queued hook chat:', error);
      reportQueuedHookChatFailure(nextEntry, error);
    })
    .finally(() => {
      if (!nextEntry.cancelled) {
        startingQueuedHookChats.delete(nextEntry.queueId);
      }
      daemonWorktreeChats.changed(nextEntry.prepared);
      hookChatStartInProgressTargetKeys.delete(
        getHookChatTargetKey(nextEntry.prepared),
      );
      scheduleDrain();
    });
}

subscribeChatSessionActivity(() => {
  for (const entry of queuedHookChats)
    if (!entry.policyHold) entry.startTransitionFailed = false;
  scheduleDrain();
});

const daemonWorktreeChats = createDaemonWorktreeChatWatch({
  onIdle: () => scheduleDrain(),
});

function worktreeChatsWork(target: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return (
    hasActiveChatTurnsForWorktree(target.projectId, target.worktreeId) ||
    daemonWorktreeChats.working(target)
  );
}

subscribeMemoryHold(() => {
  memoryReleaseQueueIds = isMemoryHoldActive()
    ? new Set()
    : new Set(queuedHookChats.map((entry) => entry.queueId));
  memoryReleaseNextStartAtMs = 0;
  if (memoryReleaseTimer !== undefined) {
    clearTimeout(memoryReleaseTimer);
    memoryReleaseTimer = undefined;
  }
  if (!isMemoryHoldActive()) scheduleDrain();
});

function replayQueuedHookChatPlaceholders(window: BrowserWindow | null): void {
  for (const { held, entry } of recoveringHookChats.values()) {
    if (!held) continue;
    const shown = entry ? queuedPlaceholderEvent(entry) : held;
    if (!sendToWindow(window, IPC_CHANNELS.chatHookTabStarted, shown)) return;
  }
  for (const entry of queuedHookChats) {
    if (entry.cancelled || entry.operationId === undefined) continue;
    if (!showWaitingPlaceholder(entry, window)) return;
  }
}
registerHookChatPlaceholderReplayer(
  replayQueuedHookChatPlaceholders,
  hasQueuedHookChat,
);

registerWaitingHookChats({
  waiting: () =>
    [
      ...Array.from(recoveringHookChats.values()),
      ...[...queuedHookChats, ...Array.from(startingQueuedHookChats.values())]
        .filter(({ cancelled }) => !cancelled)
        .map(({ prepared }) => prepared),
    ].map(({ projectId, worktreeId }) => ({
      projectId,
      worktreeId: worktreeIdForSavedReference(projectId, worktreeId),
    })),
  tookOver: (operationId) => takenOverHookChats.has(operationId),
});

registerWaitingHookStop((target, stopMessage) => {
  const entry =
    findQueuedHookChatEntry(target) ??
    Array.from(startingQueuedHookChats.values()).find(
      ({ prepared }) =>
        prepared.projectId === target.projectId &&
        prepared.worktreeId === target.worktreeId &&
        prepared.chatId === target.chatId,
    );
  if (!entry?.splitWaiting || entry.cancelled || !entry.operationId)
    return undefined;
  const { chatId, userMessageId } = entry.prepared;
  if (entry.stoppingHook)
    return { messageId: userMessageId, done: entry.stoppingHook };
  entry.cancelPending = true;
  const stop = async (): Promise<void> => {
    if (!(await stopMessage(userMessageId)))
      throw new Error('The waiting hook could not be stopped.');
    await finishQueue(entry, 'cancelled');
    entry.cancelled = true;
    removeQueuedHookChat(entry);
    startingQueuedHookChats.delete(entry.queueId);
    if (entry.claimId)
      await getHookChatClaims()
        .recordNotAccepted(
          entry.claimId,
          { chatId, userMessageId },
          'cancelled',
        )
        .catch((error: unknown) =>
          logMainProcessWarn(
            '[hook-chat] Could not close the stopped claim.',
            error,
          ),
        );
  };
  entry.stoppingHook = stop().finally(() => {
    entry.cancelPending = false;
    entry.stoppingHook = undefined;
    scheduleDrain();
  });
  return { messageId: userMessageId, done: entry.stoppingHook };
});

export async function waitForQueuedHookChatAdmission(
  queueId: string,
): Promise<void> {
  const entry = queuedHookChats.find(
    (candidate) => candidate.queueId === queueId,
  );
  if (!entry) return;
  await entry.admission.catch(() => undefined);
}

export async function flushPendingQueuedHookChatWrites(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<void> {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) return;
  await entry.admission.catch(() => undefined);
  await entry.writeChain.catch(() => undefined);
}

export function serializeQueuedHookChatInterfaceChange<T>(
  args: { projectId: string; worktreeId: string; chatId: string },
  change: () => Promise<T>,
): Promise<T> {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) return change();
  return chainQueuedHookChatWrite(entry, async () => {
    await entry.admission.catch(() => undefined);
    return change();
  });
}

async function forceOrJoinStart(
  entry: QueuedHookChatEntry | undefined,
  force: () => Promise<ForceQueuedHookChatResponse>,
): Promise<ForceQueuedHookChatResponse> {
  const result = await force();
  if (result.forced || !entry) return result;
  const outcome = await entry.startCompletion?.catch(() => undefined);
  return {
    forced:
      outcome === 'already_started' ||
      (entry.startExposed && !queuedHookChats.includes(entry)),
  };
}

export async function withQueuedHookApprovalRetry(
  queueId: string,
  force: () => Promise<ForceQueuedHookChatResponse>,
): Promise<ForceQueuedHookChatResponse> {
  const entry =
    queuedHookChats.find((row) => row.queueId === queueId) ??
    startingQueuedHookChats.get(queueId);
  if (!entry?.failedApprovalMode) return forceOrJoinStart(entry, force);
  if (
    entry.cancelled ||
    entry.cancelPending ||
    entry.coreCancelPending ||
    entry.recovering ||
    entry.pendingWriteCount ||
    entry.retryingForForce
  )
    return { forced: false };
  const { projectId, worktreeId, chatId } = entry.prepared;
  assertWritableScope(projectId);
  const mode = boundingApprovalMode(
    projectId,
    worktreeId,
    chatId,
    lessPermissiveApprovalMode(
      settingsApprovalMode(entry) ?? 'ask',
      entry.failedApprovalMode,
    ),
  );
  entry.retryingForForce = true;
  try {
    void persistQueuedHookChat(entry, { approvalMode: mode, rollback: true });
    await entry.writeChain;
    if (entry.failedApprovalMode || entry.pendingRestriction)
      return { forced: false };
    return await forceOrJoinStart(entry, force);
  } finally {
    entry.retryingForForce = false;
    scheduleDrain();
  }
}

export async function forceQueuedHookChat(
  queueId: string,
  forceRequestId?: string,
): Promise<ForceQueuedHookChatResponse> {
  const entryIndex = queuedHookChats.findIndex(
    (entry) => entry.queueId === queueId,
  );
  if (entryIndex < 0) {
    return { forced: false };
  }

  const entry = queuedHookChats[entryIndex];
  if (
    !entry ||
    entry.cancelled === true ||
    !entry.operationId ||
    entry.pendingWriteCount > 0 ||
    entry.pendingModelUpdateCount > 0 ||
    entry.pendingRestriction !== undefined ||
    entry.failedApprovalMode !== undefined ||
    entry.forceLocked ||
    entry.recovering ||
    entry.cancelPending ||
    entry.coreCancelPending
  ) {
    return { forced: false };
  }

  const targetKey = getHookChatTargetKey(entry.prepared);
  if (
    hookChatStartInProgressTargetKeys.has(targetKey) ||
    queuedHookChats
      .slice(0, entryIndex)
      .some(
        (earlier) =>
          earlier.recovering &&
          !earlier.cancelled &&
          getHookChatTargetKey(earlier.prepared) === targetKey,
      ) ||
    Array.from(recoveringHookChats.values()).some(
      (waiting) =>
        !waiting.held &&
        waiting.targetKey === targetKey &&
        waiting.recoveryOrder < (entry.recoveryOrder ?? Infinity),
    )
  ) {
    return { forced: false };
  }

  queuedHookChats.splice(entryIndex, 1);
  hookChatStartInProgressTargetKeys.add(targetKey);
  startingQueuedHookChats.set(entry.queueId, entry);
  try {
    const start = startQueuedHookChat(entry, true, forceRequestId);
    entry.startCompletion = start;
    await start;
    return { forced: entry.startExposed };
  } catch (error) {
    reportQueuedHookChatFailure(entry, error);
    if (entry.unsettled && !isHookRecordEnded(error))
      throw unsettledStartError(error);
    throw entry.startTransitionFailed ? waitingStartError(error) : error;
  } finally {
    if (!entry.cancelled) {
      startingQueuedHookChats.delete(entry.queueId);
    }
    daemonWorktreeChats.changed(entry.prepared);
    hookChatStartInProgressTargetKeys.delete(targetKey);
    scheduleDrain();
  }
}

export function updateQueuedHookChatPlanMode(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  enabled: boolean;
}): void {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) {
    return;
  }

  entry.prepared.planMode = args.enabled;
  void persistQueuedHookChat(entry, { setting: 'Plan' });
}

function newApprovalHolds(
  settled: ApprovalMode | undefined,
): NonNullable<QueuedHookChatEntry['approvalHolds']> {
  let settle: (status: QueuedHookApprovalStatus | undefined) => void = () =>
    undefined;
  const settlement = new Promise<QueuedHookApprovalStatus | undefined>(
    (resolve) => {
      settle = resolve;
    },
  );
  return { count: 0, settled, settlement, settle };
}

export function holdQueuedHookChatForApproval(
  target: QueuedHookChatTarget & { mode: ApprovalMode },
  liveMode: ApprovalMode | undefined,
):
  | {
      readonly settlement: Promise<QueuedHookApprovalStatus | undefined>;
      readonly confirmedMode: ApprovalMode | undefined;
      readonly chatMayExist: boolean;
      release(): Promise<void>;
    }
  | 'starting'
  | undefined {
  const entry = findQueuedHookChatEntry(target);
  if (!entry) {
    for (const starting of startingQueuedHookChats.values()) {
      if (matchesHookChat(starting, target)) return 'starting';
    }
    for (const { projectId, chatId } of recoveringHookChats.values()) {
      if (projectId === target.projectId && chatId === target.chatId)
        return 'starting';
    }
    return undefined;
  }
  assertWritableScope(target.projectId);
  rememberRestriction(
    entry,
    liveMode ? lessPermissiveApprovalMode(liveMode, target.mode) : target.mode,
  );
  const holds = (entry.approvalHolds ??= newApprovalHolds(
    entry.prepared.approvalMode,
  ));
  holds.count += 1;
  entry.pendingWriteCount += 1;
  return {
    settlement: holds.settlement,
    chatMayExist: entry.startExposed || hookChatMayHaveStarted(entry.queueId),
    get confirmedMode(): ApprovalMode | undefined {
      return entry.prepared.approvalMode;
    },
    async release(): Promise<void> {
      try {
        const pending = entry.pendingRestriction;
        if (holds.count === 1 && pending !== undefined && !pending.failed) {
          await persistQueuedHookChat(entry, {
            approvalMode: pending.mode,
            canSave: () =>
              !entry.cancelled &&
              holds.count === 1 &&
              entry.pendingRestriction === pending,
          });
        }
      } finally {
        holds.count -= 1;
        if (holds.count === 0) {
          entry.approvalHolds = undefined;
          const setting = entry.deferredSettingRetry;
          if (
            setting &&
            !entry.cancelled &&
            !entry.cancelPending &&
            !entry.coreCancelPending
          )
            void persistQueuedHookChat(entry, { setting, deferredRetry: true });
          publishQueuedStatus(entry);
          holds.settle(
            entry.cancelled ? undefined : queuedApprovalStatus(entry),
          );
        }
        entry.pendingWriteCount -= 1;
        scheduleDrain();
      }
    },
  };
}

export async function updateQueuedHookChatApprovalMode(
  args: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    mode: ApprovalMode;
  },
  options?: ApprovalSaveOptions,
): Promise<void> {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) return;
  if (!options?.canSave) rememberRestriction(entry, args.mode);
  await persistQueuedHookChat(entry, { approvalMode: args.mode, ...options });
}

export function updateQueuedHookChatThinkingLevel(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  level: ThinkingLevel;
}): void {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) {
    return;
  }

  entry.prepared.thinkingLevel = args.level;
  entry.prepared.modelConfig = {
    ...entry.prepared.modelConfig,
    thinkingLevel: args.level,
  };
  void persistQueuedHookChat(entry, { setting: 'thinking level' });
}

export function updateQueuedHookChatCodexFastMode(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  enabled: boolean;
  speed?: CodexSpeed;
}): void {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) {
    return;
  }

  const speed = args.speed ?? codexSpeedFromFastMode(args.enabled);
  entry.prepared.retainedCodexSpeed = speed;
  if (entry.prepared.executionHarness !== 'codex') {
    void persistQueuedHookChat(entry, { setting: 'speed' });
    return;
  }
  entry.prepared.modelConfig = {
    ...entry.prepared.modelConfig,
    speed,
    fastMode: codexSpeedFastMode(speed),
  };
  void persistQueuedHookChat(entry, { setting: 'speed' });
}

export async function updateQueuedHookChatModel(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  model: ChatModel;
}): Promise<void> {
  const queuedEntry = findQueuedHookChatEntry(args);
  if (!queuedEntry) {
    return;
  }

  queuedEntry.pendingModelUpdateCount += 1;
  try {
    const requestSequence = queuedEntry.latestModelUpdateSequence + 1;
    queuedEntry.latestModelUpdateSequence = requestSequence;
    const nextProviderType = requireProviderForModel(args.model);
    const nextExecutionHarness = resolveFreshPinHarness(args.model, {
      intent: 'hook-queue-model-change',
    });
    if (!nextExecutionHarness) {
      throw new Error(
        `No execution harness is available for hook chat model "${args.model}"`,
      );
    }
    const harnessChanged =
      queuedEntry.prepared.executionHarness !== nextExecutionHarness;
    const prefs = await readPreferencesFile();
    const nextThinkingLevelBase = harnessChanged
      ? resolveWorktreeProviderDefaultThinkingLevel(
          prefs,
          nextExecutionHarness,
          queuedEntry.prepared.thinkingLevel,
        )
      : queuedEntry.prepared.thinkingLevel;
    const retainedSpeed = queuedEntry.prepared.retainedCodexSpeed;
    const nextModelConfig = resolveProviderModelConfig(
      nextExecutionHarness,
      {
        thinkingLevel: nextThinkingLevelBase,
        modelConfig: {
          thinkingLevel: nextThinkingLevelBase,
          ...(retainedSpeed === undefined
            ? {}
            : {
                speed: retainedSpeed,
                fastMode: codexSpeedFastMode(retainedSpeed),
              }),
        },
      },
      prefs.providerModelConfigDefaults,
    );
    const currentEntry = findQueuedHookChatEntry(args);
    if (!currentEntry) {
      return;
    }
    if (currentEntry.latestModelUpdateSequence !== requestSequence) {
      return;
    }

    currentEntry.prepared.model = args.model;
    currentEntry.prepared.providerType = nextProviderType;
    currentEntry.prepared.executionHarness = nextExecutionHarness;
    currentEntry.prepared.modelConfig = nextModelConfig;
    currentEntry.prepared.thinkingLevel = nextModelConfig.thinkingLevel;
    if (nextExecutionHarness === 'codex') {
      currentEntry.prepared.retainedCodexSpeed = nextModelConfig.speed;
    }
    void persistQueuedHookChat(currentEntry, { setting: 'chat setup' });
  } finally {
    if (queuedEntry.pendingModelUpdateCount > 0) {
      queuedEntry.pendingModelUpdateCount -= 1;
    }
    scheduleDrain();
  }
}

export function updateQueuedHookChatPluginSelections(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
}): void {
  const entry = findQueuedHookChatEntry(args);
  if (!entry) {
    return;
  }

  entry.prepared.pluginSelections = args.pluginSelections;
  if (typeof args.deferredToolsAllowed === 'boolean') {
    entry.prepared.deferredToolsAllowed = args.deferredToolsAllowed;
  }
  void persistQueuedHookChat(entry, { setting: 'tools' });
}

type LaunchHookChatArgs = {
  identity: HookChatLaunchIdentity;
  projectId: string;
  worktreeId: string;
  action: ChatHookAction;
  actions: HookDescriptor['actions'];
  definitionSource?: HookDescriptor['definitionSource'];
  prompt: string;
  interpolateText?: (text: string) => string;
  triggerName: string;
  hookSource?: WaitingHookSource;
  botModeOrigins?: StoredBotModeOrigins;
  getWindow: () => BrowserWindow | null;
  selectedRepoId?: string;
};

function toLaunchResult(
  outcome: HookChatStartOutcome,
  chatId: string,
): HookChatLaunchResult {
  return { status: outcome === 'cancelled' ? 'removed' : outcome, chatId };
}

function inFlightHookChatLaunch(
  chatId: string,
): HookChatLaunchResult | undefined {
  for (const [queueId, entry] of recoveringHookChats)
    if (entry.chatId === chatId) return { status: 'queued', chatId, queueId };
  const queued = queuedHookChats.find(
    (entry) => !entry.cancelled && entry.prepared.chatId === chatId,
  );
  if (queued)
    return { status: 'queued', chatId: chatId, queueId: queued.queueId };
  if (
    startingHookChatIds.has(chatId) ||
    Array.from(startingQueuedHookChats.values()).some(
      (entry) => entry.prepared.chatId === chatId,
    )
  )
    return { status: 'already_started', chatId: chatId };
  return undefined;
}

async function recordedQueueLaunch(
  identity: HookChatLaunchIdentity,
  ids: HookChatIds,
): Promise<HookChatLaunchResult | undefined> {
  const recorded = await getHookQueue().lookup(
    'chat',
    ids.queueId,
    identity.operationId,
    identity.actionIndex,
  );
  if (recorded.status === 'none') return undefined;
  if (recorded.status === 'waiting')
    return { status: 'queued', chatId: ids.chatId, queueId: ids.queueId };
  const outcome = InitiatedWorkQueuedHookOutcomeSchema.safeParse(
    recorded.operation.outcome,
  );
  if (
    recorded.operation.status === 'completed' &&
    outcome.success &&
    outcome.data.kind === 'chat' &&
    (outcome.data.result === 'started' ||
      outcome.data.result === 'already_started')
  )
    return { status: 'already_started', chatId: ids.chatId };
  return { status: 'removed', chatId: ids.chatId };
}

async function launchAdmittedHookChat(
  args: LaunchHookChatArgs,
): Promise<HookChatLaunchResult> {
  const ids = hookChatIds(args.identity);
  const inFlight = inFlightHookChatLaunch(ids.chatId);
  if (inFlight) return inFlight;
  const queued = await recordedQueueLaunch(args.identity, ids);
  if (queued) return queued;
  const prepared = await prepareHookChatLaunch(args);
  const recorded = await getHookChatClaims().lookup({
    runOperationId: args.identity.operationId,
    chatId: ids.chatId,
    userMessageId: ids.userMessageId,
    scope: { workspaceId: args.projectId, worktreeId: args.worktreeId },
  });
  const preparedQueued = await recordedQueueLaunch(args.identity, ids);
  if (preparedQueued) return preparedQueued;
  const preparedInFlight = inFlightHookChatLaunch(ids.chatId);
  if (preparedInFlight) return preparedInFlight;
  if (recorded?.state === 'accepted')
    return { status: 'already_started', chatId: ids.chatId };
  if (recorded?.state === 'not_accepted' || recorded?.state === 'expired')
    return { status: 'removed', chatId: ids.chatId };
  await admitHookChatOnDaemon(prepared, daemonHookChatTab);
  if (isMemoryHoldActive())
    return {
      status: 'queued',
      chatId: ids.chatId,
      queueId: await queuePreparedHookChat(prepared),
    };
  if (args.action.allowChatConcurrency === true) {
    startingHookChatIds.add(ids.chatId);
    try {
      return await startSavedHookChat(prepared);
    } finally {
      startingHookChatIds.delete(ids.chatId);
      daemonWorktreeChats.changed(prepared);
    }
  }
  await daemonWorktreeChats.refresh(prepared);
  if (
    isHookChatStartInProgressForTarget(prepared) ||
    worktreeChatsWork(prepared) ||
    hasQueuedHookChatForTarget(prepared)
  )
    return {
      status: 'queued',
      chatId: ids.chatId,
      queueId: await queuePreparedHookChat(prepared),
    };
  hookChatStartInProgressTargetKeys.add(getHookChatTargetKey(prepared));
  startingHookChatIds.add(ids.chatId);
  try {
    return await startSavedHookChat(prepared);
  } finally {
    startingHookChatIds.delete(ids.chatId);
    daemonWorktreeChats.changed(prepared);
    hookChatStartInProgressTargetKeys.delete(getHookChatTargetKey(prepared));
    scheduleDrain();
  }
}

const pendingHookChatLaunches = new Map<
  string,
  Promise<HookChatLaunchResult>
>();

export async function launchHookChat(
  args: LaunchHookChatArgs,
): Promise<HookChatLaunchResult> {
  const { chatId } = hookChatIds(args.identity);
  const pending = pendingHookChatLaunches.get(chatId);
  if (pending) {
    const inFlight = inFlightHookChatLaunch(chatId);
    if (inFlight?.status === 'already_started') return inFlight;
    const result = await pending;
    return result.status === 'started'
      ? { status: 'already_started', chatId }
      : result;
  }
  const launch = launchAdmittedHookChat(args);
  pendingHookChatLaunches.set(chatId, launch);
  try {
    return await launch;
  } finally {
    pendingHookChatLaunches.delete(chatId);
  }
}

let hookChatQueueHostRegistered = false;

export function registerHookChatQueueHost(
  getWindow: () => BrowserWindow | null,
): void {
  if (hookChatQueueHostRegistered) return;
  hookChatQueueHostRegistered = true;
  const recoveryTarget = async (
    ref: HookQueueEntryRef,
    payload: QueuedHookChatPayload,
  ): Promise<{ worktreeId: string | undefined; signal: AbortSignal }> => {
    const reservation = recoveringHookChats.get(ref.queueId);
    if (!reservation || reservation.operationId !== ref.operationId)
      throw new OperationRecoveryUnavailableError(
        'The hook reservation is unavailable.',
      );
    const signal = AbortSignal.any([
      reservation.abort.signal,
      hookShutdownSignal,
      ...(ref.recoverySignal ? [ref.recoverySignal] : []),
    ]);
    const worktreeId = await queuedHookChatTarget(
      payload,
      ref.operation.scope,
      signal,
    );
    signal.throwIfAborted();
    if (worktreeId) {
      if (reservation.verified && reservation.worktreeId !== worktreeId)
        return { worktreeId: undefined, signal };
      reservation.verified = true;
      reservation.worktreeId = worktreeId;
      reservation.targetKey = `${reservation.projectId}/${worktreeId}`;
    }
    return { worktreeId, signal };
  };
  const host: Omit<HookQueueHost, 'reconcile'> = {
    reserve(ref): void {
      const { workspaceId, worktreeId, chatId } = ref.operation.scope;
      if (!workspaceId || !worktreeId || !chatId)
        throw new Error('The queued hook chat names no worktree or chat.');
      const target = worktreeIdForSavedReference(workspaceId, worktreeId);
      takenOverHookChats.add(ref.operationId);
      const previous = recoveringHookChats.get(ref.queueId);
      if (previous && previous.operationId !== ref.operationId) return;
      previous?.abort.abort();
      const awaiting = queuedHookChats.find(
        (entry) =>
          entry.recoveryOrder !== undefined &&
          entry.queueId === ref.queueId &&
          entry.operationId === ref.operationId,
      );
      if (
        startingQueuedHookChats.has(ref.queueId) ||
        awaiting?.coreCancelPending ||
        awaiting?.startExposed
      )
        return;
      if (awaiting) removeQueuedHookChat(awaiting);
      const same =
        previous?.operationId === ref.operationId ? previous : undefined;
      recoveringHookChats.set(ref.queueId, {
        held:
          same?.held ??
          (awaiting?.forceLocked
            ? queuedPlaceholderEvent(awaiting)
            : undefined),
        entry: same?.entry,
        statusOrder: same?.statusOrder ?? awaiting?.statusOrder,
        replaces: same?.replaces ?? awaiting,
        authority: same?.authority ?? awaiting?.recovery?.authority,
        projectId: workspaceId,
        worktreeId: target,
        targetKey: `${workspaceId}/${target}`,
        chatId,
        operationId: ref.operationId,
        recoveryOrder:
          same?.recoveryOrder ?? awaiting?.recoveryOrder ?? nextRecoveryOrder++,
        abort: new AbortController(),
      });
    },
    release(ref): void {
      const reservation = recoveringHookChats.get(ref.queueId);
      if (reservation?.operationId === ref.operationId) {
        reservation.abort.abort();
        recoveringHookChats.delete(ref.queueId);
      }
      scheduleDrain();
    },
    async resume(ref, saved, released) {
      const reservation = recoveringHookChats.get(ref.queueId);
      if (!reservation)
        throw new OperationRecoveryUnavailableError(
          'The hook reservation is unavailable.',
        );
      const payload = parseQueuedHookChatPayload(saved.payload);
      if (
        !payload ||
        payload.identity.operationId !== saved.runOperationId ||
        payload.identity.actionIndex !== saved.actionIndex ||
        payload.ids.queueId !== ref.queueId
      )
        return {
          status: 'invalidated',
          message:
            "This queued hook work's saved details could not be read, so it was not run.",
        };
      const { worktreeId, signal } = await recoveryTarget(ref, payload);
      if (!worktreeId)
        return {
          status: 'invalidated',
          message: QUEUED_HOOK_CHAT_SCOPE_MISMATCH,
        };
      const operation = {
        ...ref.operation,
        scope: { ...ref.operation.scope, worktreeId },
      };
      if (reservation.entry && reservation.entry.revision < saved.revision) {
        reservation.replaces = reservation.entry;
        reservation.entry = undefined;
      }
      const waiting = reservation.entry;
      const details: QueuedHookChatPayload = waiting?.prepared ?? payload;
      const hold = (error: unknown): never => {
        signal.throwIfAborted();
        const replaced = takeReplacedHookChat(reservation, ref);
        if (!reservation.entry && !hookChatMayHaveStarted(ref.queueId)) {
          const fresh: QueuedHookChatEntry = {
            ...newQueuedHookChatEntry({ ...payload, worktreeId, getWindow }),
            operationId: ref.operationId,
            revision: saved.revision,
          };
          reservation.entry = replaced
            ? resumeQueuedHookChat(replaced, fresh)
            : fresh;
          reservation.replaces = undefined;
        }
        const { entry } = reservation;
        reservation.statusOrder =
          Math.max(reservation.statusOrder ?? -1, entry?.statusOrder ?? -1) + 1;
        if (entry)
          Object.assign(entry, {
            statusOrder: reservation.statusOrder,
            waitReason: recoveryWaitReason(error),
            forceLocked: true,
          } satisfies Partial<QueuedHookChatEntry>);
        reservation.held = entry
          ? queuedPlaceholderEvent(entry)
          : waitingPlaceholderEvent(
              { ...payload, worktreeId, getWindow },
              {
                queueId: ref.queueId,
                statusOrder: reservation.statusOrder,
                approvalMode: replaced
                  ? replaced.prepared.approvalMode
                  : payload.approvalMode,
                reason: recoveryWaitReason(error),
              },
              true,
            );
        sendToWindow(
          getWindow(),
          IPC_CHANNELS.chatHookTabStarted,
          reservation.held,
        );
        scheduleDrain();
        throw error;
      };
      const valid = await revalidateQueuedHookWork(
        operation,
        saved.actionIndex,
        'chat',
        signal,
        payload.prompt,
      ).catch(hold);
      signal.throwIfAborted();
      if (valid.status === 'invalidated') return valid;
      if (valid.action.type !== 'chat')
        return hold(
          new OperationRecoveryUnavailableError(
            "Couldn't identify the original chat action.",
          ),
        );
      const executionContext = recoveredAccount(payload, valid.action);
      if (executionContext === undefined)
        return {
          status: 'invalidated',
          message: QUEUED_HOOK_CHAT_SCOPE_MISMATCH,
        };
      const current = await recoveredChatAuthority(
        details,
        worktreeId,
        valid.action,
        'resume',
      ).catch(hold);
      signal.throwIfAborted();
      const authority = narrowResumedHookChat(
        details,
        reservation.authority
          ? narrowResumedHookChat(reservation.authority, current)
          : current,
      );
      if (isModelUnavailable(details.model))
        return hold(
          new OperationRecoveryUnavailableError(MODEL_UNAVAILABLE_REASON),
        );
      const resumed = {
        operationId: ref.operationId,
        replayOf: { ...payload, executionContext },
        recovery: { operation, authority },
        admission: Promise.resolve(),
        recovering: true,
        recoveryOrder: reservation.recoveryOrder,
        waitReason: undefined,
        forceLocked: undefined,
        ...(reservation.held &&
          hookChatMayHaveStarted(ref.queueId) && {
            forceLocked: true as const,
            waitReason: 'Waiting to check whether this chat already started.',
          }),
      } satisfies Partial<QueuedHookChatEntry>;
      const replaced = waiting
        ? undefined
        : takeReplacedHookChat(reservation, ref);
      let entry: QueuedHookChatEntry;
      if (waiting) {
        Object.assign(waiting.prepared, authority, { executionContext });
        entry = Object.assign(waiting, resumed);
      } else {
        const recovered: QueuedHookChatEntry = {
          ...newQueuedHookChatEntry({
            ...payload,
            ...authority,
            executionContext,
            worktreeId,
            getWindow,
          }),
          ...resumed,
          savedApprovalMode: payload.approvalMode,
          revision: saved.revision,
        };
        entry = replaced
          ? resumeQueuedHookChat(replaced, recovered)
          : recovered;
      }
      if (waiting || replaced || reservation.statusOrder !== undefined)
        entry.statusOrder =
          Math.max(entry.statusOrder ?? 0, reservation.statusOrder ?? 0) + 1;
      insertRecoveredChat(entry, reservation.recoveryOrder);
      recoveringHookChats.delete(ref.queueId);
      void released.then(() => {
        entry.recovering = false;
        scheduleDrain();
      });
      replayQueuedHookChatPlaceholders(getWindow());
      return { status: 'queued' };
    },
    cancelled(ref): void {
      const waiting = queuedHookChats.find(
        (entry) =>
          entry.queueId === ref.queueId &&
          entry.operationId === ref.operationId,
      );
      if (waiting) {
        waiting.cancelled = true;
        removeQueuedHookChat(waiting);
      }
      const reservation = recoveringHookChats.get(ref.queueId);
      if (reservation?.operationId === ref.operationId) {
        reservation.abort.abort();
        for (const row of [reservation.entry, reservation.replaces])
          if (row) row.cancelled = true;
        recoveringHookChats.delete(ref.queueId);
      }
      const started = cancelledStarts.get(ref.queueId);
      if (started?.operationId === ref.operationId)
        cancelledStarts.delete(ref.queueId);
      const ended =
        waiting ??
        (started?.operationId === ref.operationId ? started : undefined);
      if (ended) endCancelledClaim(ended);
      scheduleDrain();
      const { workspaceId, worktreeId, chatId } = ref.operation.scope;
      if (!workspaceId || !worktreeId || !chatId) return;
      sendToWindow(getWindow(), IPC_CHANNELS.chatHookQueueRemoved, {
        projectId: workspaceId,
        worktreeId,
        chatId,
        queueId: ref.queueId,
      });
    },
    async cancel(ref): Promise<void> {
      const reservation = recoveringHookChats.get(ref.queueId);
      if (reservation?.operationId === ref.operationId) {
        reservation.abort.abort();
        if (reservation.held) return;
        recoveringHookChats.delete(ref.queueId);
        scheduleDrain();
        return;
      }
      const waiting = queuedHookChats.find(
        (entry) =>
          entry.queueId === ref.queueId &&
          entry.operationId === ref.operationId,
      );
      if (waiting) {
        waiting.coreCancelPending = true;
        return;
      }
      const starting = startingQueuedHookChats.get(ref.queueId);
      if (starting?.startExposed)
        throw new OperationCancelRefusedError(
          'This hook chat already started; stop it from the chat.',
        );
      if (starting) {
        starting.cancelled = true;
        starting.coreCancelPending = true;
        try {
          await starting.startCompletion;
        } catch {}
        startingQueuedHookChats.delete(ref.queueId);
        cancelledStarts.set(ref.queueId, starting);
      }
    },
    forceStart(ref, requestId): Promise<{ forced: boolean }> {
      return forceQueuedHookChat(ref.queueId, requestId);
    },
    syncChatEdit(ref, update): boolean {
      if (
        recoveringHookChats.has(ref.queueId) ||
        startingQueuedHookChats.has(ref.queueId)
      ) {
        return false;
      }
      const entry = queuedHookChats.find(
        (candidate) => candidate.queueId === ref.queueId,
      );
      if (
        !entry ||
        entry.cancelled ||
        entry.recovering ||
        entry.cancelPending ||
        entry.coreCancelPending
      ) {
        return false;
      }
      if (update.revision < entry.revision) return false;
      entry.revision = update.revision;
      entry.prepared.interfaceMode = update.interfaceMode;
      return true;
    },
  };
  getHookQueue().registerHost(
    'chat',
    withDaemonHookChatRecovery(host, {
      getWindow,
      parse: parseQueuedHookChatPayload,
      recoveryTarget,
    }),
  );
}
