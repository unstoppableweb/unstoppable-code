import type { BrowserWindow } from 'electron';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import {
  requireProviderForModel,
  IPC_CHANNELS,
  normalizeThinkingForProvider,
  resolveKnownModel,
  type AgentProviderType,
  type ChatModel,
  type ChatSendMessageRequest,
  type ModelHarness,
  type ChatTabPluginSelections,
  type PersistedChatMessage,
  type PersistedChatTab,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { BUILTIN_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import { sendToWindow } from './window-send';
import { emitChatDispatchFailure } from './chat-tab-dispatch-utils';
import { requireLaneAwareDefaultSelection } from './default-model-lane-resolver';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { launchBuiltinGhChatOnDaemon } from '../canopy-runtime/daemon-builtin-gh-chat-route';
import { mainHostedTurnFor } from '../canopy-runtime/daemon-chat-provider-event-route';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { withoutBranchNaming } from '../services/chat-send-branch-naming';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { findWorkerRoot } from '../agent-runs/turn-runs';
import {
  chatTurnApprovalRevision,
  chatTurnPolicyTierRevision,
} from '../agent-runs/turn-approval-revision';
import { resolveWorktreeCwd } from './resolve-worktree';
import { storedRouteFacts } from './stored-send-settings';

const BUILTIN_GH_PLUGIN_NAME = 'builtin-gh';

export type BuiltinGhChatKind =
  | 'merge_conflict'
  | 'review_comment_triage'
  | 'ci_check_fix'
  | 'merge_queue';

interface BuiltinGhChatContext {
  repoName?: string;
  branchName?: string;
  prUrl?: string;
  prNumber?: number;
}

interface BuiltinGhChatKindConfig {
  idPrefix: string;
  skillCommand: (context: BuiltinGhChatContext) => string;
  title: (context: BuiltinGhChatContext) => string;
}

const KIND_CONFIG: Record<BuiltinGhChatKind, BuiltinGhChatKindConfig> = {
  merge_queue: {
    idPrefix: 'merge-queue',
    skillCommand: (context) => {
      if (
        !context.prUrl ||
        !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*$/.test(
          context.prUrl,
        )
      ) {
        throw new Error(
          'A valid GitHub pull request URL is required to start a merge queue chat.',
        );
      }
      return `merge-pr ${context.prUrl}`;
    },
    title: (context) =>
      context.repoName
        ? `Merge ${context.repoName} through the merge queue`
        : 'Merge through the merge queue',
  },
  merge_conflict: {
    idPrefix: 'merge-conflict',
    skillCommand: () => 'handle-merge-conflicts --push',
    title: (context) =>
      context.repoName
        ? `Resolve merge conflicts in ${context.repoName}`
        : 'Resolve merge conflicts',
  },
  review_comment_triage: {
    idPrefix: 'pr-comment-triage',
    skillCommand: () => 'handle-pr-comments',
    title: (context) =>
      context.repoName
        ? `Triage review comments in ${context.repoName}`
        : 'Triage review comments',
  },
  ci_check_fix: {
    idPrefix: 'ci-check-fix',
    skillCommand: () => 'handle-pr-checks --auto',
    title: (context) =>
      context.repoName
        ? `Fix failing CI checks in ${context.repoName}`
        : 'Fix failing CI checks',
  },
};

let generatedIdCounter = 0;

function nextGeneratedId(prefix: string, idPrefix: string): string {
  generatedIdCounter += 1;
  return `${prefix}-${idPrefix}-${Date.now()}-${generatedIdCounter}`;
}

function buildPromptText(
  providerType: AgentProviderType,
  skillCommand: string,
): string {
  const prefix = providerType === 'codex' ? '$' : '/';
  return `${prefix}${BUILTIN_GH_PLUGIN_NAME}:${skillCommand}`;
}

function buildInitialMessages(args: {
  kind: BuiltinGhChatKind;
  idPrefix: string;
  context: BuiltinGhChatContext;
  userMessageId: string;
  promptText: string;
}): PersistedChatMessage[] {
  const timestamp = Date.now();
  return [
    {
      id: nextGeneratedId('msg', args.idPrefix),
      role: 'system',
      blocks: [
        {
          type: 'builtin_gh_chat_info',
          kind: args.kind,
          ...(args.context.repoName ? { repoName: args.context.repoName } : {}),
          ...(args.context.branchName
            ? { branchName: args.context.branchName }
            : {}),
          timestamp,
        },
      ],
      timestamp,
    },
    {
      id: args.userMessageId,
      role: 'user',
      blocks: [{ type: 'text', text: args.promptText }],
      timestamp,
    },
  ];
}

function builtinGhPluginSelections(): ChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [
      {
        marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
        pluginName: BUILTIN_GH_PLUGIN_NAME,
      },
    ],
  };
}

async function resolveModelAndThinking(
  prefs: PreferencesData,
  projectId: string,
): Promise<{
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: ModelHarness;
  thinkingLevel: ThinkingLevel;
}> {
  const worktreeDefault = await requireLaneAwareDefaultSelection(
    prefs,
    'worktree',
    { workspaceId: projectId },
  );
  const model =
    resolveKnownModel(worktreeDefault.model) ?? worktreeDefault.model;
  const providerType = requireProviderForModel(model);
  const executionHarness = resolveFreshPinHarness(model, {
    intent: 'builtin-gh-chat',
  });
  if (!executionHarness) {
    throw new Error(
      `No execution harness is available for GitHub chat model "${model}"`,
    );
  }
  const thinkingLevel = normalizeThinkingForProvider(
    worktreeDefault.thinkingLevel,
    executionHarness,
  );
  return { model, providerType, executionHarness, thinkingLevel };
}

export interface LaunchBuiltinGhChatResult {
  chatId: string;
}

async function reportLaunchFailure(
  args: Parameters<typeof emitChatDispatchFailure>[0],
): Promise<void> {
  if (
    isChatStateConstructionAdmitted() ||
    mainHostedTurnFor(args, args.turnUserMessageId)
  )
    return emitChatDispatchFailure(args);
  const { projectId, worktreeId, chatId, errorMessage } = args;
  getExecutionObservabilityIngest().completeChatTurn(
    projectId,
    worktreeId,
    chatId,
    'failure',
    errorMessage,
    { setupFailure: true },
  );
  sendToWindow(args.getWindow(), IPC_CHANNELS.chatEvent, {
    projectId,
    worktreeId,
    chatId,
    data: { type: 'error', error: errorMessage },
  });
}

export interface LaunchBuiltinGhChatArgs {
  kind: BuiltinGhChatKind;
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  prefs: PreferencesData;
  context: BuiltinGhChatContext;
  getWindow: () => BrowserWindow | null;
  turnSource: AgentTurnSource;
  botModeOrigins?: StoredBotModeOrigins;
  activateTab?: boolean;
  caller?: CanopyCallerDescriptor;
}

interface PreparedBuiltinGhChat {
  chatId: string;
  userMessageId: string;
  tab: PersistedChatTab;
  promptText: string;
}

async function prepareBuiltinGhChat(
  args: LaunchBuiltinGhChatArgs,
): Promise<PreparedBuiltinGhChat> {
  const config = KIND_CONFIG[args.kind];
  const skillCommand = config.skillCommand(args.context);
  const [modelSelection, approvalMode] = await Promise.all([
    resolveModelAndThinking(args.prefs, args.projectId),
    resolvePersistedApprovalMode(args.projectId, args.worktreeId),
  ]);
  const { model, providerType, executionHarness, thinkingLevel } =
    modelSelection;
  const chatId = nextGeneratedId('chat', config.idPrefix);
  const userMessageId = nextGeneratedId('msg', config.idPrefix);
  const pluginSelections = builtinGhPluginSelections();
  const promptText = buildPromptText(executionHarness, skillCommand);

  const tab: PersistedChatTab = {
    id: chatId,
    title: config.title(args.context),
    messages: buildInitialMessages({
      kind: args.kind,
      idPrefix: config.idPrefix,
      context: args.context,
      userMessageId,
      promptText,
    }),
    createdAt: new Date().toISOString(),
    thinkingLevel,
    model,
    providerType,
    executionHarness,
    approvalMode,
    pluginSelections,
    ...newChatPluginDefaultsStamp(args.projectId),
    ...(args.selectedRepoId ? { selectedRepoId: args.selectedRepoId } : {}),
  };
  return { chatId, userMessageId, tab, promptText };
}

export function builtinGhChatRouteFacts(
  args: Pick<
    LaunchBuiltinGhChatArgs,
    'projectId' | 'worktreeId' | 'botModeOrigins'
  >,
  prepared: PreparedBuiltinGhChat,
): ReturnType<typeof storedRouteFacts> {
  const { tab } = prepared;
  const place = { projectId: args.projectId, worktreeId: args.worktreeId };
  const firstMessage: ChatSendMessageRequest = {
    ...place,
    chatId: prepared.chatId,
    userMessageId: prepared.userMessageId,
    text: prepared.promptText,
    initiationSource: 'hook',
    deferredToolsAllowed: tab.deferredToolsAllowed !== false,
    ...(tab.model && { model: tab.model }),
    ...(tab.thinkingLevel && { thinkingLevel: tab.thinkingLevel }),
    ...(tab.providerType && { providerType: tab.providerType }),
    ...(tab.executionHarness && { executionHarness: tab.executionHarness }),
    ...(tab.pluginSelections && { pluginSelections: tab.pluginSelections }),
    ...(args.botModeOrigins !== undefined && {
      botModeOrigins: args.botModeOrigins,
    }),
  };
  return storedRouteFacts(
    { ...place, deferredToolsAllowed: tab.deferredToolsAllowed },
    'merge_or_ci_chat',
    firstMessage,
  );
}

export async function launchBuiltinGhChat(
  args: LaunchBuiltinGhChatArgs,
): Promise<LaunchBuiltinGhChatResult> {
  const prepared = await prepareBuiltinGhChat(args);
  return launchBuiltinGhChatOnDaemon(
    {
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      chatId: prepared.chatId,
      userMessageId: prepared.userMessageId,
      tab: prepared.tab,
      promptText: prepared.promptText,
      turnSource: args.turnSource,
      ...(args.botModeOrigins !== undefined && {
        botModeOrigins: args.botModeOrigins,
      }),
      routeFacts: await builtinGhChatRouteFacts(args, prepared),
      ...(args.activateTab === false ? { activate: false } : {}),
    },
    {
      caller: args.caller,
      create: (params, options) =>
        getDesktopCanopyRuntime().instruction(
          'core.chat.create',
          params,
          options,
        ),
      send: (params, options) =>
        getDesktopCanopyRuntime().instruction(
          'core.chat.message.send',
          params,
          options,
        ),
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
      policyTierRevision: chatTurnPolicyTierRevision,
      hasWindow: () => {
        const window = args.getWindow();
        return window !== null && !window.isDestroyed();
      },
      notifyTabStarted: (tab) => {
        sendToWindow(args.getWindow(), IPC_CHANNELS.chatHookTabStarted, {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId: prepared.chatId,
          tab,
          activateTab: args.activateTab ?? true,
        });
      },
      sendMainHosted: async (request, feature) => {
        const { dispatchLocalWorktreeChatMessage } =
          await import('../services/chat-service');
        const { projectId, worktreeId, chatId, userMessageId } = request;
        await withoutBranchNaming(
          { projectId, worktreeId, chatId, userMessageId },
          () =>
            dispatchLocalWorktreeChatMessage(
              request,
              undefined,
              false,
              undefined,
              feature,
            ),
        );
      },
      admitMainHosted: async (request) => {
        const [{ assertMainHostedSendAdmitted }, { withMainHostedChatReads }] =
          await Promise.all([
            import('../services/main-hosted-send-checks'),
            import('./chat-tabs-reader'),
          ]);
        await withMainHostedChatReads(request, () =>
          assertMainHostedSendAdmitted(request),
        );
      },
      notifyFailed: (errorMessage) =>
        reportLaunchFailure({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId: prepared.chatId,
          errorMessage,
          getWindow: args.getWindow,
          turnUserMessageId: prepared.userMessageId,
        }),
    },
  );
}

type WrapperArgs = Omit<LaunchBuiltinGhChatArgs, 'kind'>;

export async function launchMergeConflictResolutionChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'merge_conflict' });
}

export async function launchPrCommentTriageChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'review_comment_triage' });
}

export async function launchCiCheckFixChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'ci_check_fix' });
}

export async function launchMergeQueueChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'merge_queue' });
}
