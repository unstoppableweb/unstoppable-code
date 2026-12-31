import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { executeShowCapabilities } from './show-capabilities';
import { randomUUID } from 'node:crypto';
import {
  scheduleWakeupSchema,
  watchCommandSchema,
} from './local-watcher-definitions';
import type {
  McpQuestion,
  McpQuestionAnswer,
  ShowFileRequest,
  ShowFilesRendererResult,
} from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { formatAskUserAnswers } from '@canopy/execution-engine/lib/ask-user-answers';
import {
  canopyToolUnavailable,
  executeCanopyToolCall,
  isResidentCanopyToolKey,
  type ResidentCanopyToolKey,
} from '@canopy/execution-engine/node/canopy-tools/execute';
import type {
  CanopyToolExecutorPorts,
  GetGitPreferencesInput,
  GetScriptOutputInput,
  ReadLocalMemoryInput,
  SaveLocalMemoryInput,
  SearchLocalMemoryInput,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  setWorkEntryAutoDeleteSchema,
  setBaseBranchSchema,
  invalidWatchGitHubItems,
  watchGitHubItemsSchema,
} from './definitions';
import { executeSetChatAutoArchive } from '@canopy/execution-engine/node/canopy-tools/auto-archive';
import {
  executeCanopyToolVisual,
  type CanopyToolVisualPorts,
} from '@canopy/execution-engine/node/canopy-tools/visuals';
import type { DeferredToolsExecutorRuntime } from '../deferred-tools/executor';
import {
  loadDeferredToolsThroughCore,
  searchDeferredToolsThroughCore,
} from './deferred-tools-core-client';
import type {
  PipelineYamlReadRequest,
  PipelineYamlReadResult,
} from './pipeline-yaml-reader';
import {
  AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK,
  AUTO_ARCHIVE_DEFERRED_FOR_DELEGATES,
  chatCloseBlockReason,
} from '@canopy/core-runtime/node/agent/session';
import type { ScriptOutputSnapshot } from '../mcp/script-output';
import type { WorktreeActionRuntime } from './worktree-actions';
import type { ArtifactSourceScope } from './sharing-runtime';
import type { BrowserWindow } from 'electron';
import type { SendableBrowserWindow } from '../lib/window-send';
import {
  executeDesktopCodeGraphTool,
  type CodeGraphToolRuntime,
} from './code-graph-runtime';
import { setCurrentWorktreeBaseBranch } from './set-base-branch-runtime';
import { executeGetGitHubPullRequestStatus } from './github-pull-request-status';
import type { LedgerToolsRuntime } from './ledger-tools-runtime';
import {
  invalidAgentActionArguments as invalidArguments,
  type RequestSecretsInput,
  type RequestSecretsResult,
  type RunWithSecretsInput,
  type RunWithSecretsResult,
  type WriteSecretsFileInput,
  type WriteSecretsFileResult,
} from '@canopy/agent-actions';
import { executeCanopySecretTool } from '@canopy/execution-engine/node/canopy-tools/secret-tools';
import { executeDesktopAgentActionTool } from '../agent-actions/desktop-surface';
import {
  worktreeWatcherChatTurn,
  worktreeWatcherDestination,
} from '../agent-actions/desktop-watcher-port';
import type { ForceMcpRemovalRequest } from '@canopy/protocol/mcp-removal';
import { withBackgroundRefusalAsToolError } from '../services/background-execution-refusal';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';

export { formatAskUserAnswers };
export type {
  GetGitPreferencesInput,
  GetScriptOutputInput,
  ReadLocalMemoryInput,
  SaveLocalMemoryInput,
  SearchLocalMemoryInput,
};

export type ReadPipelineYamlInput = Omit<
  PipelineYamlReadRequest,
  'projectId' | 'worktreeId'
>;

export interface RemovalApprovalContext extends CanopyInjectedToolContext {
  stopTurn?: () => Promise<void>;
}

export interface CanopyInjectedToolRuntime {
  authorizeForcedMcpRemoval?: (
    request: ForceMcpRemovalRequest,
    context?: RemovalApprovalContext,
  ) => Promise<boolean>;
  authorizeInstalledItemUninstall?: (
    request: InstalledItemUninstallApprovalRequest,
    context?: RemovalApprovalContext,
  ) => Promise<boolean>;
  authorizeWatchCommand?: (input: {
    command: string;
    intervalSeconds: number;
    maxAttempts: number;
  }) => Promise<boolean>;
  requestUserAnswers(
    questions: McpQuestion[],
    options?: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<McpQuestionAnswer[]>;
  requestSecrets?: (
    input: RequestSecretsInput,
    options: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<RequestSecretsResult>;
  runWithSecrets?: (
    input: RunWithSecretsInput,
    options: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<RunWithSecretsResult>;
  writeSecretsFile?: (
    input: WriteSecretsFileInput,
    options: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<WriteSecretsFileResult>;
  loadScriptOutput(
    request: GetScriptOutputInput,
  ): Promise<ScriptOutputSnapshot>;
  loadGitPreferences?: (request: GetGitPreferencesInput) => Promise<string>;
  saveLocalMemory?: (request: SaveLocalMemoryInput) => Promise<string>;
  searchLocalMemory?: (request: SearchLocalMemoryInput) => Promise<string>;
  readLocalMemory?: (request: ReadLocalMemoryInput) => Promise<string>;
  searchChats?: (request: { query: string; limit: number }) => Promise<string>;
  readChatExcerpt?: (request: { matchId: string }) => Promise<string>;
  loadPipelineYaml?: (
    request: ReadPipelineYamlInput,
  ) => Promise<PipelineYamlReadResult>;
  showFiles?: (files: ShowFileRequest[]) => Promise<ShowFilesRendererResult>;
  showVisual?: CanopyToolVisualPorts;
  getFileComments?: (request: { threadId?: string }) => Promise<{
    ok: boolean;
    text: string;
    error?: string;
  }>;
  respondToFileComment?: (request: {
    threadId: string;
    body: string;
    resolve: boolean;
  }) => Promise<{
    ok: boolean;
    resolved: boolean;
    error?: string;
    store?: 'file' | 'review' | 'plan';
  }>;
  worktreeActionRuntime?: WorktreeActionRuntime;
  sharedArtifactSourceScope?: ArtifactSourceScope;
  settingsWindow?: () => SendableBrowserWindow | null;
  approvalWindow?: () => SendableBrowserWindow | null;
  appAdvisorPipelineWindow?: () => BrowserWindow | null;
  appAdvisorPipelineTarget?: { projectId: string; worktreeId: string };
  botModeChat?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    chatTurn: boolean;
  };
  worktreeWatcherRuntime?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    chatTurn: boolean;
    delegationId?: string;
    delegationDescription?: string;
    delegationDepth?: number;
    cwd?: string;
    readonly githubRepositoryScope?: 'explicit-only';
  };
  codeGraphRuntime?: CodeGraphToolRuntime;
  ledgerRuntime?: LedgerToolsRuntime;
  autoArchiveChat?: { projectId: string; worktreeId: string; chatId: string };
  deferredToolsRuntime?: DeferredToolsExecutorRuntime;
}

export interface CanopyInjectedToolTextResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

export interface CanopyInjectedToolContext {
  toolUseId?: string;
  toolUseIdStable?: boolean;
  codexCallId?: string;
  signal?: AbortSignal;
  imageBudgetBytes?: number;
  invocationId?: string;
}

export async function executeCanopyInjectedTool(
  canonicalKey: CanopyInjectedToolKey,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  if (isBotModesEnabled()) {
    const chat = runtime.botModeChat ?? null;
    const { worktreeToolBotModeRefusal } =
      await import('../app-advisor/bot-mode-gate');
    const refusal = await worktreeToolBotModeRefusal(
      chat && {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        chatTurn: chat.chatTurn,
      },
      canonicalKey,
      rawArgs,
    );
    if (refusal !== null)
      return { text: JSON.stringify(refusal), isError: true };
  }
  return withBackgroundRefusalAsToolError(() =>
    executeCanopyToolCall(
      canonicalKey,
      rawArgs,
      desktopCanopyToolPorts(runtime),
      context,
    ),
  );
}

function desktopCanopyToolPorts(
  runtime: CanopyInjectedToolRuntime,
): CanopyToolExecutorPorts {
  const watcherDestination = worktreeWatcherDestination(runtime);
  return {
    runtime: {
      requestUserAnswers: (questions, options) =>
        runtime.requestUserAnswers(questions, options),
      loadScriptOutput: (request) => runtime.loadScriptOutput(request),
      loadGitPreferences: runtime.loadGitPreferences?.bind(runtime),
      saveLocalMemory: runtime.saveLocalMemory?.bind(runtime),
      searchLocalMemory: runtime.searchLocalMemory?.bind(runtime),
      readLocalMemory: runtime.readLocalMemory?.bind(runtime),
      searchChats: runtime.searchChats?.bind(runtime),
      readChatExcerpt: runtime.readChatExcerpt?.bind(runtime),
      loadPipelineYaml: runtime.loadPipelineYaml?.bind(runtime),
      showFiles: runtime.showFiles?.bind(runtime),
      getFileComments: runtime.getFileComments?.bind(runtime),
      respondToFileComment: runtime.respondToFileComment?.bind(runtime),
      ledgerRuntime: runtime.ledgerRuntime,
      ...(watcherDestination
        ? {
            readWatcherOutput: async (scriptId, maxLines) => {
              const { readWatcherOutputPreview } =
                await import('../app-advisor/local-watcher-output');
              return readWatcherOutputPreview(
                watcherDestination,
                scriptId,
                maxLines,
              );
            },
          }
        : {}),
    },
    hostFamilies: {
      execute: (key, rawArgs, context) =>
        isResidentCanopyToolKey(key)
          ? Promise.resolve(canopyToolUnavailable())
          : runCanopyInjectedTool(key, rawArgs, runtime, context),
    },
  };
}

async function runCanopyInjectedTool(
  canonicalKey: Exclude<CanopyInjectedToolKey, ResidentCanopyToolKey>,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  switch (canonicalKey) {
    case 'delegate_task':
    case 'get_delegate_output':
    case 'inspect_delegate':
    case 'list_delegates':
    case 'stop_delegate':
    case 'manage_delegate_worktree':
    case 'message_delegate':
    case 'request_steering':
      return {
        isError: true,
        text: JSON.stringify({
          ok: false,
          error: {
            code: 'capability_unavailable',
            message: 'Managed delegation is unavailable in this session.',
            retryable: false,
          },
        }),
      };
    case 'request_secrets':
    case 'run_with_secrets':
    case 'write_secrets_file':
      return executeCanopySecretTool(
        canonicalKey,
        rawArgs,
        runtime,
        context,
        (error) => reportMainAppError(error, { source: 'host_tool' }),
      );
    case 'show_capabilities':
      return executeShowCapabilities(rawArgs, runtime.worktreeActionRuntime);
    case 'show_visual':
    case 'preview_visual':
      return executeCanopyToolVisual(
        canonicalKey,
        rawArgs,
        runtime.showVisual,
        context,
      );
    case 'search_actions':
    case 'dispatch_action':
    case 'search_watchers':
    case 'setup_watchers':
    case 'delete_watchers':
    case 'start_forked_agent':
    case 'start_branched_agent':
      return executeDesktopAgentActionTool(
        canonicalKey,
        rawArgs,
        runtime,
        context,
      );
    case 'watch_github_items':
      return executeWatchGitHubItems(rawArgs, runtime, context);
    case 'get_github_pull_request_status':
      return executeGetGitHubPullRequestStatus(
        rawArgs,
        context?.signal ? { signal: context.signal } : {},
      );
    case 'watch_command':
    case 'schedule_wakeup':
      return executeLocalWatcher(canonicalKey, rawArgs, runtime, context);
    case 'set_auto_archive':
      return executeSetAutoArchive(rawArgs, runtime, context);
    case 'set_work_entry_auto_delete':
      return executeSetWorkEntryAutoDelete(rawArgs, runtime, context);
    case 'set_base_branch':
      return executeSetBaseBranch(rawArgs, runtime, context);
    case 'get_code_graph_context':
    case 'build_or_update_code_graph':
    case 'query_code_graph':
    case 'search_code_graph':
    case 'explain_code_symbol':
    case 'get_impact_radius':
    case 'detect_changed_symbols':
    case 'compare_change_impact':
    case 'get_review_context':
      return executeDesktopCodeGraphTool(
        canonicalKey,
        rawArgs,
        runtime.codeGraphRuntime,
      );
    case 'search_deferred_tools':
      if (!runtime.deferredToolsRuntime) {
        return {
          text: 'Deferred tool search is unavailable in this chat.',
          isError: true,
        };
      }
      return searchDeferredToolsThroughCore(
        rawArgs,
        runtime.deferredToolsRuntime,
        context?.signal ? { signal: context.signal } : {},
      );
    case 'load_deferred_tools':
      if (!runtime.deferredToolsRuntime) {
        return {
          text: 'Deferred tool loading is unavailable in this chat.',
          isError: true,
        };
      }
      return loadDeferredToolsThroughCore(
        rawArgs,
        runtime.deferredToolsRuntime,
        {
          ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
          ...(context?.invocationId
            ? { invocationId: context.invocationId }
            : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        },
      );
  }
}

async function executeLocalWatcher(
  key: 'watch_command' | 'schedule_wakeup',
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = (
    key === 'watch_command' ? watchCommandSchema : scheduleWakeupSchema
  ).safeParse(rawArgs);
  if (!parsed.success)
    return invalidArguments(
      key,
      parsed.error.issues.map(
        (issue) => `${issue.path.join('.')}: ${issue.message}`,
      ),
    );
  const destination = worktreeWatcherDestination(runtime);
  if (!destination)
    return {
      text: 'This tool requires a durable chat destination.',
      isError: true,
    };
  const input = parsed.data;
  const cwd =
    runtime.worktreeWatcherRuntime?.cwd ?? runtime.worktreeActionRuntime?.cwd;
  if ('command' in input && !cwd)
    return {
      text: 'WatchCommand requires a captured working directory.',
      isError: true,
    };
  try {
    if (
      'command' in input &&
      runtime.authorizeWatchCommand &&
      !(await runtime.authorizeWatchCommand(input))
    )
      return { text: 'WatchCommand registration was denied.', isError: true };
    const { createWatcherThroughCore } = await import('./watcher-core-client');
    return await createWatcherThroughCore(
      destination,
      'command' in input
        ? {
            kind: 'command',
            command: input.command,
            intervalSeconds: input.intervalSeconds,
            maxAttempts: input.maxAttempts,
            ...(runtime.worktreeActionRuntime?.repoId
              ? { repoId: runtime.worktreeActionRuntime.repoId }
              : {}),
            ...(input.followUpInstruction !== undefined
              ? { followUpInstruction: input.followUpInstruction }
              : {}),
          }
        : {
            kind: 'wakeup',
            delaySeconds: input.delaySeconds,
            ...(input.followUpInstruction !== undefined
              ? { followUpInstruction: input.followUpInstruction }
              : {}),
          },
      {
        toolUseId: context?.toolUseId ?? randomUUID(),
        ...(context?.invocationId
          ? { invocationId: context.invocationId }
          : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
        chatTurn: worktreeWatcherChatTurn(runtime),
      },
    );
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

async function executeWatchGitHubItems(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = watchGitHubItemsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidWatchGitHubItems(parsed.error.issues);
  }
  const destination = worktreeWatcherDestination(runtime);
  if (!destination) {
    return {
      text: 'WatchGitHubItems is only available for worktree chats.',
      isError: true,
    };
  }
  const watcherRuntime = runtime.worktreeWatcherRuntime;
  if (!watcherRuntime) {
    return {
      text: 'WatchGitHubItems is only available for worktree chats.',
      isError: true,
    };
  }
  const repoId =
    watcherRuntime.githubRepositoryScope === 'explicit-only'
      ? undefined
      : runtime.worktreeActionRuntime?.repoId;
  const { createWatcherReportThroughCore, watcherRequestJson } =
    await import('./watcher-core-client');
  const report = await createWatcherReportThroughCore(
    destination,
    {
      kind: 'github',
      input: watcherRequestJson(parsed.data),
      ...(repoId ? { repoId } : {}),
    },
    {
      ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
      ...(context?.invocationId ? { invocationId: context.invocationId } : {}),
      ...(context?.signal ? { signal: context.signal } : {}),
      chatTurn: watcherRuntime.chatTurn,
    },
  );
  return {
    text: report.report,
    isError: !report.accepted,
  };
}

function executeSetAutoArchive(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const chat = runtime.autoArchiveChat;
  return executeSetChatAutoArchive(
    rawArgs,
    chat
      ? {
          set: async (enabled, call) => {
            const { setAutoArchiveThroughCore } =
              await import('./auto-archive-core-client');
            await setAutoArchiveThroughCore(chat, enabled, call);
          },
          deferral: () => {
            const reason = chatCloseBlockReason(
              chat.projectId,
              chat.worktreeId,
              chat.chatId,
            );
            if (reason === 'delegates')
              return AUTO_ARCHIVE_DEFERRED_FOR_DELEGATES;
            return reason === 'background'
              ? AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK
              : null;
          },
        }
      : null,
    context,
  );
}

async function executeSetWorkEntryAutoDelete(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context: CanopyInjectedToolContext | undefined,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = setWorkEntryAutoDeleteSchema.safeParse(rawArgs);
  if (!parsed.success) return invalidArguments('SetWorkEntryAutoDelete');
  const chat = runtime.worktreeWatcherRuntime;
  if (!chat) {
    return {
      text: 'SetWorkEntryAutoDelete is only available for chats in a worktree or work entry.',
      isError: true,
    };
  }
  if (chat.delegationId !== undefined) {
    return {
      text: 'SetWorkEntryAutoDelete is only available to the chat that owns this work entry, not to delegates.',
      isError: true,
    };
  }
  const { setWorkEntryAutoDeleteFromAgent } =
    await import('../lib/work-entry-auto-delete');
  const result = await setWorkEntryAutoDeleteFromAgent({
    workspaceId: chat.projectId,
    targetId: chat.worktreeId,
    chatId: chat.chatId,
    ...parsed.data,
    ...(context?.signal ? { signal: context.signal } : {}),
  });
  return { text: result.message, isError: !result.ok };
}

async function executeSetBaseBranch(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = setBaseBranchSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('SetBaseBranch');
  }
  const worktreeRuntime = runtime.worktreeActionRuntime;
  if (
    !worktreeRuntime ||
    (worktreeRuntime.executionScope ?? 'worktree') !== 'worktree'
  ) {
    return {
      text: 'SetBaseBranch is only available for worktree chats.',
      isError: true,
    };
  }

  const response = await setCurrentWorktreeBaseBranch(
    parsed.data,
    worktreeRuntime,
    (questions) =>
      runtime.requestUserAnswers(
        questions,
        context?.toolUseId || context?.signal
          ? {
              ...(context.toolUseId ? { toolUseId: context.toolUseId } : {}),
              ...(context.signal ? { signal: context.signal } : {}),
            }
          : undefined,
      ),
    context,
  );
  return {
    text: JSON.stringify(
      {
        ok: response.ok,
        result: response.result,
        error: response.error,
      },
      null,
      2,
    ),
    isError: response.ok !== true,
  };
}

import type { InstalledItemUninstallApprovalRequest } from '../installed-items/installed-item-approval';
