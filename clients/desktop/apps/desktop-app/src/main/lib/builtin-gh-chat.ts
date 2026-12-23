import type { BrowserWindow } from 'electron';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import {
  requireProviderForModel,
  IPC_CHANNELS,
  normalizeThinkingForProvider,
  resolveKnownModel,
  type AgentProviderType,
  type ChatModel,
  type ModelHarness,
  type ChatTabPluginSelections,
  type PersistedChatMessage,
  type PersistedChatTab,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { BUILTIN_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import { sendToWindow } from './window-send';
import { dispatchWorktreeChatTurn } from './worktree-chat-turn';
import { runAdmittedDirectDispatch } from '../services/chat-queue-service';
import {
  commitProviderChatEvent,
  completePersistedChatTabTurn,
  emitChatDispatchFailure,
  removePersistedChatTab,
  upsertPersistedChatTab,
} from './chat-tab-dispatch-utils';
import { requireLaneAwareDefaultSelection } from './default-model-lane-resolver';
import { getChatStateService } from '../services/chat-state-service';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { resolvePersistedApprovalMode } from './approval-mode-resolution';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  builtinGhChatRoutesToDaemon,
  launchBuiltinGhChatOnDaemon,
} from '../canopy-runtime/daemon-builtin-gh-chat-route';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { findWorkerRoot } from '../agent-runs/turn-runs';
import { chatTurnApprovalRevision } from '../agent-runs/turn-approval-revision';
import { resolveWorktreeCwd } from './resolve-worktree';

/** Plugin name of the bundled GitHub workflow plugin in the built-in marketplace. */
const BUILTIN_GH_PLUGIN_NAME = 'builtin-gh';

/**
 * The PR-status-bar agent flows backed by the bundled `builtin-gh` plugin.
 * Each maps to a `builtin-gh` skill invocation and a transcript marker block.
 */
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
  /** Id prefix for generated chat/message ids. */
  idPrefix: string;
  /** `builtin-gh` skill invocation (including any flags), without the prefix. */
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

/**
 * The prompt is a single skill invocation. Codex slash commands use `$`, while
 * Claude and Ollama use `/`.
 */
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

/**
 * The chat's own selection: the built-in `builtin-gh` plugin, force-enabled
 * because the prompt is a `builtin-gh` skill invocation. Project default
 * plugins are inherited live at each turn, not copied in.
 */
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
  // Parity with the spawn: this launcher dispatches a worktree chat turn for
  // `projectId`, so a Canopy Environments credential assigned to that workspace
  // must be visible to the selection too.
  projectId: string,
): Promise<{
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: ModelHarness;
  thinkingLevel: ThinkingLevel;
}> {
  // Lane-aware, NOT `resolveOverallDefault`. This launcher passes its model to
  // `dispatchWorktreeChatTurn` EXPLICITLY, and central lane resolution there
  // only runs when `options.model === undefined` — so resolving the raw
  // preference here bypassed CAN-1929 entirely and a credits-only user kept
  // creating GitHub chats on the billing-unaware native default.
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

export interface LaunchBuiltinGhChatArgs {
  kind: BuiltinGhChatKind;
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  prefs: PreferencesData;
  context: BuiltinGhChatContext;
  getWindow: () => BrowserWindow | null;
  /**
   * Who asked for the chat: `person` for a PR status bar button, `agent` when
   * an agent action starts it. Decides whether its completion can push.
   */
  turnSource: AgentTurnSource;
  /**
   * Whether the new chat becomes its worktree's active tab. False for an
   * agent action from a Bot turn the person didn't start (CAN-10546), so the
   * tab is added without moving them. Absent: true.
   */
  activateTab?: boolean;
  /**
   * The IPC sender's caller. Under the daemon agent host route the chat is
   * created and started on core-daemon for this caller only (CAN-9912 L6);
   * without one that route refuses typed. The in-process route ignores it.
   */
  caller?: CanopyCallerDescriptor;
}

/** The chat a launch commits and the turn it starts, before any effect. */
interface PreparedBuiltinGhChat {
  chatId: string;
  userMessageId: string;
  tab: PersistedChatTab;
  promptText: string;
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness: ModelHarness;
  thinkingLevel: ThinkingLevel;
  approvalMode: Awaited<ReturnType<typeof resolvePersistedApprovalMode>>;
  pluginSelections: ChatTabPluginSelections;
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
  return {
    chatId,
    userMessageId,
    tab,
    promptText,
    model,
    providerType,
    executionHarness,
    thinkingLevel,
    approvalMode,
    pluginSelections,
  };
}

/**
 * Creates a worktree chat using the user's defaults with the `builtin-gh`
 * plugin enabled, marks it with a source banner, and dispatches the
 * provider-specific skill invocation.
 */
async function launchBuiltinGhChatWithScopeLease(
  args: LaunchBuiltinGhChatArgs,
): Promise<LaunchBuiltinGhChatResult> {
  const {
    chatId,
    userMessageId,
    tab,
    promptText,
    model,
    providerType,
    executionHarness,
    thinkingLevel,
    approvalMode,
    pluginSelections,
  } = await prepareBuiltinGhChat(args);

  // Ordinary admission precedes the prompt's first effect (contracts §6).
  await runAdmittedDirectDispatch(
    { projectId: args.projectId, worktreeId: args.worktreeId, chatId },
    userMessageId,
    async (authorization): Promise<boolean> => {
      await upsertPersistedChatTab({
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        tab,
        activateTab: args.activateTab ?? true,
      });

      const delivered = sendToWindow(
        args.getWindow(),
        IPC_CHANNELS.chatHookTabStarted,
        {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId,
          tab,
          activateTab: args.activateTab ?? true,
        },
      );
      if (!delivered) {
        await removePersistedChatTab({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId,
        });
        throw new Error(
          'This chat requires an active renderer window before it can start.',
        );
      }

      try {
        await dispatchWorktreeChatTurn({
          ...(authorization ? { authorization } : {}),
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId,
          userMessageId,
          text: promptText,
          planMode: false,
          thinkingLevel,
          model,
          providerType,
          executionHarness,
          approvalMode,
          pluginSelections,
          initiationSource: 'hook',
          turnSource: args.turnSource,
          ...(args.selectedRepoId
            ? { selectedRepoId: args.selectedRepoId }
            : {}),
          getWindow: args.getWindow,
          skipBranchNaming: true,
          onBeforeChatEvent: (event) =>
            commitProviderChatEvent({
              projectId: args.projectId,
              worktreeId: args.worktreeId,
              chatId,
              userMessageId,
              providerType,
              event,
            }),
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await completePersistedChatTabTurn({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId,
        });
        await emitChatDispatchFailure({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          chatId,
          errorMessage,
          getWindow: args.getWindow,
        });
        throw error;
      }

      return true;
    },
  );

  return { chatId };
}

/**
 * The same chat under the daemon agent host route (CAN-9912 L6): created and
 * started on core-daemon, with no in-process fallback.
 */
async function launchBuiltinGhChatThroughDaemon(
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
    },
  );
}

export async function launchBuiltinGhChat(
  args: LaunchBuiltinGhChatArgs,
): Promise<LaunchBuiltinGhChatResult> {
  if (builtinGhChatRoutesToDaemon())
    return launchBuiltinGhChatThroughDaemon(args);
  return getChatStateService().runWithScopeActivity(
    { projectId: args.projectId, worktreeId: args.worktreeId },
    () => launchBuiltinGhChatWithScopeLease(args),
  );
}

type WrapperArgs = Omit<LaunchBuiltinGhChatArgs, 'kind'>;

/** Launch a chat that resolves GitHub merge conflicts, then commits and pushes. */
export async function launchMergeConflictResolutionChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'merge_conflict' });
}

/** Launch a chat that triages the PR's review comments. */
export async function launchPrCommentTriageChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'review_comment_triage' });
}

/** Launch a chat that diagnoses and fixes the PR's failing CI checks. */
export async function launchCiCheckFixChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'ci_check_fix' });
}

/** Launch the queue lifecycle skill for a freshly verified, explicit PR. */
export async function launchMergeQueueChat(
  args: WrapperArgs,
): Promise<LaunchBuiltinGhChatResult> {
  return launchBuiltinGhChat({ ...args, kind: 'merge_queue' });
}
