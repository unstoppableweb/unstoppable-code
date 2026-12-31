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
import { isCodeGraphInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  CODE_GRAPH_UNAVAILABLE_MESSAGE,
  isCodeGraphAvailableForWorkspace,
} from '../lib/code-graph-availability';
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
  setAutoArchiveSchema,
  setWorkEntryAutoDeleteSchema,
  setBaseBranchSchema,
  buildOrUpdateCodeGraphSchema,
  compareChangeImpactSchema,
  detectChangedSymbolsSchema,
  explainCodeSymbolSchema,
  getCodeGraphContextSchema,
  getImpactRadiusSchema,
  getReviewContextSchema,
  queryCodeGraphSchema,
  searchCodeGraphSchema,
  showVisualSchema,
  previewVisualSchema,
  watchGitHubItemsSchema,
} from './definitions';
import { executePreviewVisual } from './preview-visual-runtime';
import { VISUAL_PREVIEW_BUDGETS } from '../browser/visual-preview-types';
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
  buildOrUpdateCodeGraph,
  compareChangeImpact,
  detectChangedSymbols,
  explainCodeSymbol,
  getCodeGraphContext,
  getImpactRadius,
  getReviewContext,
  queryCodeGraph,
  searchCodeGraph,
  type CodeGraphToolRuntime,
} from './code-graph-runtime';
import { setCurrentWorktreeBaseBranch } from './set-base-branch-runtime';
import { executeGetGitHubPullRequestStatus } from './github-pull-request-status';
import type { LedgerToolsRuntime } from './ledger-tools-runtime';
import { classifyGitHubIntegrationAuthFailure } from '@canopy/execution-engine/agent-failures';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { recordPendingInjectedToolAuthFailure } from '../mcp/pending-auth-failures';
import {
  invalidAgentActionArguments as invalidArguments,
  requestSecretsInputSchema,
  runWithSecretsInputSchema,
  writeSecretsFileInputSchema,
  type RequestSecretsInput,
  type RequestSecretsResult,
  type RunWithSecretsInput,
  type RunWithSecretsResult,
  type WriteSecretsFileInput,
  type WriteSecretsFileResult,
} from '@canopy/agent-actions';
import { AgentSecretToolError } from '../agent-secrets/secret-tool-host';
import { SecretToolUnavailableError } from '../agent-secrets/run-with-secrets';
import { executeDesktopAgentActionTool } from '../agent-actions/desktop-surface';
import {
  worktreeWatcherChatTurn,
  worktreeWatcherDestination,
} from '../agent-actions/desktop-watcher-port';
import type { ForceMcpRemovalRequest } from '@canopy/protocol/mcp-removal';
import { isChatVisualsEnabled } from '../lib/chat-visuals-feature-flag';
import { executeShowVisual, type ShowVisualHost } from './show-visual-runtime';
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

export interface AskUserQuestionInput {
  questions: McpQuestion[];
}

export type ReadPipelineYamlInput = Omit<
  PipelineYamlReadRequest,
  'projectId' | 'worktreeId'
>;

export interface CanopyInjectedToolRuntime {
  authorizeForcedMcpRemoval?: (
    request: ForceMcpRemovalRequest,
    context?: CanopyInjectedToolContext,
  ) => Promise<boolean>;
  /** Asks approval for the target and the linked copies it removes. */
  authorizeInstalledItemUninstall?: (
    request: InstalledItemUninstallApprovalRequest,
    context?: CanopyInjectedToolContext,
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
  /**
   * Present only for a root local chat that offers RequestSecrets (not
   * terminal mode, a delegate or a subagent). Shows the secret request
   * form and resolves names and states, never values.
   */
  requestSecrets?: (
    input: RequestSecretsInput,
    options: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<RequestSecretsResult>;
  /**
   * RunWithSecrets and WriteSecretsFile: present only for the same root
   * local chats as `requestSecrets`. They raise their own approval through
   * the chat's approval policy, so the host skips its generic tool approval.
   */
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
  showVisual?: ShowVisualHost;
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
    /** Which store the resolved thread lives in, when the reply succeeds. */
    store?: 'file' | 'review' | 'plan';
  }>;
  worktreeActionRuntime?: WorktreeActionRuntime;
  /**
   * Orchestrator only: where `shared_artifact.publish` resolves its source,
   * set by main from the turn's own chat or a task the call named, never
   * from tool input. Worktree chats use their action runtime instead.
   */
  sharedArtifactSourceScope?: ArtifactSourceScope;
  /**
   * The main window that opens hosted account and organization settings for
   * a chat without a `worktreeActionRuntime` (App Advisor). Worktree chats use
   * their action runtime's window instead.
   */
  settingsWindow?: () => SendableBrowserWindow | null;
  /**
   * App Advisor only: the window its approval cards show in, for a port that
   * asks the person itself (CAN-7262). Worktree chats use their action
   * runtime's window instead.
   */
  approvalWindow?: () => SendableBrowserWindow | null;
  /**
   * App Advisor only: the window its pipeline runs report to. Worktree chats
   * use their action runtime's window instead.
   */
  appAdvisorPipelineWindow?: () => BrowserWindow | null;
  /**
   * App Advisor only, for one `pipeline.run` in a task: the task main
   * validated before dispatch. The Advisor chat stays the run's initiator.
   */
  appAdvisorPipelineTarget?: { projectId: string; worktreeId: string };
  /**
   * The chat whose turn runs every call, for the Bot mode gate (CAN-10162
   * C4), with its creator's declaration: `chatTurn` is true only for a host
   * that serves a real chat tab's turns (or a delegate of one). Without it,
   * or with `chatTurn` false, the gate decides nothing outside a Bot's
   * project. Work this runtime starts (a fork, an approval) copies it.
   */
  botModeChat?: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    chatTurn: boolean;
  };
  worktreeWatcherRuntime?: {
    projectId: string;
    worktreeId: string;
    /** The chat that scopes the watcher; for a delegate, its root chat. */
    chatId: string;
    /**
     * The runtime creator's declaration (CAN-10162 C4): rows this runtime
     * arms carry a Bot mode stamp only for a declared chat turn. Never
     * stored on the row.
     */
    chatTurn: boolean;
    /**
     * Managed delegate recipient. Its watchers notify this delegate through a
     * host message instead of the chat, and only it can list or delete them.
     */
    delegationId?: string;
    /** Display-only name and depth of the `delegationId` delegate. */
    delegationDescription?: string;
    delegationDepth?: number;
    /** Command-watch working directory when it differs from the action cwd. */
    cwd?: string;
    /** Skip local repository discovery when the host requires explicit references. */
    readonly githubRepositoryScope?: 'explicit-only';
  };
  /**
   * Present only for real worktree chats (not cowork, not the App Advisor /
   * pipeline editor assistant sentinels) — mirrors the `worktreeActionRuntime`
   * gating. Backs the six code-graph tools' delegation to
   * `code-graph-runtime.ts`.
   */
  codeGraphRuntime?: CodeGraphToolRuntime;
  /**
   * Present only when the session passed the Ledger exposure gate at start
   * (`canopy-ledger-enabled`, "Agents add to the Feed" and a resolvable
   * scope). Backs AddLedgerEntry, SearchLedgerEntries and UpdateLedgerEntry,
   * which re-check the flag and setting on every call.
   */
  ledgerRuntime?: LedgerToolsRuntime;
  /** The session's own chat, whose marker SetAutoArchive sets through `core.chat.update` (CAN-6014). */
  autoArchiveChat?: { projectId: string; worktreeId: string; chatId: string };
  deferredToolsRuntime?: DeferredToolsExecutorRuntime;
  /**
   * Bespoke code-review comment-reply hook. Present only for code-review
   * sessions so the `RespondToComment` tool can post an agent reply to a
   * review comment thread and optionally resolve it. Intentionally NOT part
   * of the canonical injected-tool registry or `executeCanopyInjectedTool`
   * switch.
   */
  respondToReviewComment?: (request: {
    threadId: string;
    body: string;
    resolve: boolean;
  }) => Promise<{
    ok: boolean;
    resolved: boolean;
    error?: string;
  }>;
  /**
   * Bespoke code-review comment-read hook. Present only for code-review
   * sessions so the `GetReviewComments` tool can read comment thread history.
   * Returns a pre-formatted text summary. Intentionally NOT part of the
   * canonical injected-tool registry or `executeCanopyInjectedTool` switch.
   */
  getReviewCommentThread?: (request: { threadId?: string }) => Promise<{
    ok: boolean;
    text: string;
    error?: string;
  }>;
}

export interface CanopyInjectedToolTextResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

export interface CanopyInjectedToolContext {
  toolUseId?: string;
  /** `toolUseId` is the provider's own id for the call, not a transport stand-in. */
  toolUseIdStable?: boolean;
  codexCallId?: string;
  signal?: AbortSignal;
  imageBudgetBytes?: number;
  /**
   * The exact provider invocation identity (a Claude tool_use ID or a Codex
   * thread/turn/call ID), stable across retries and replays of one call.
   * Ledger commands derive their idempotency key from it.
   */
  invocationId?: string;
}

export async function executeCanopyInjectedTool(
  canonicalKey: CanopyInjectedToolKey,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  // Bot modes (CAN-10162 C4): a worktree turn a Bot started runs a call only
  // where that Bot's mode allows. Off, the gate module isn't even loaded.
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

/**
 * Electron main's binding of the Canopy tool executor ports (CAN-9911 A8):
 * the resident families run in `@canopy/execution-engine` over this chat's
 * runtime callbacks, and every family still served only here runs below.
 */
function desktopCanopyToolPorts(
  runtime: CanopyInjectedToolRuntime,
): CanopyToolExecutorPorts {
  const watcherDestination = worktreeWatcherDestination(runtime);
  return {
    runtime: {
      // Looked up when the tool runs, as before, so a runtime that omits
      // one breaks only the tool that needs it.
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
              // Deferred: ordinary script-output calls do not need the local
              // watcher persistence and filesystem module graph.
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
  // Feature gate (shared defense-in-depth): both providers dispatch through
  // here, so this single check makes an OFF flip effective immediately even for
  // an already-running Codex session whose code-graph specs were baked in while
  // the flag was on.
  if (
    isCodeGraphInjectedToolKey(canonicalKey) &&
    runtime.codeGraphRuntime !== undefined &&
    !isCodeGraphAvailableForWorkspace(runtime.codeGraphRuntime.projectId)
  ) {
    return {
      text: CODE_GRAPH_UNAVAILABLE_MESSAGE,
      isError: true,
    };
  }
  switch (canonicalKey) {
    case 'delegate_task':
    case 'get_delegate_output':
    case 'inspect_delegate':
    case 'list_delegates':
    case 'stop_delegate':
    case 'manage_delegate_worktree':
    case 'message_delegate':
    case 'request_steering':
      // These require the provider's authenticated native call binding. The
      // committed managed parent intercepts them before this generic runtime.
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
      return executeRequestSecrets(rawArgs, runtime, context);
    case 'run_with_secrets':
      return executeSecretUseTool(
        'RunWithSecrets',
        runWithSecretsInputSchema,
        rawArgs,
        runtime.runWithSecrets,
        context,
      );
    case 'write_secrets_file':
      return executeSecretUseTool(
        'WriteSecretsFile',
        writeSecretsFileInputSchema,
        rawArgs,
        runtime.writeSecretsFile,
        context,
      );
    case 'show_capabilities':
      return executeShowCapabilities(rawArgs, runtime.worktreeActionRuntime);
    case 'show_visual': {
      if (!runtime.showVisual)
        return {
          text: "ShowVisual isn't available in this chat.",
          isError: true,
        };
      if (!isChatVisualsEnabled())
        return { text: 'Visuals are turned off.', isError: true };
      const parsed = showVisualSchema.safeParse(rawArgs);
      if (!parsed.success)
        return {
          text: 'Check the HTML, title, and height for ShowVisual.',
          isError: true,
        };
      return executeShowVisual(parsed.data, {
        ...runtime.showVisual,
        ...(context?.codexCallId ? { codexCallId: context.codexCallId } : {}),
      });
    }
    case 'preview_visual': {
      if (!runtime.showVisual)
        return {
          text: "PreviewVisual isn't available in this chat.",
          isError: true,
        };
      if (!isChatVisualsEnabled())
        return { text: 'Visuals are turned off.', isError: true };
      const parsed = previewVisualSchema.safeParse(rawArgs);
      if (!parsed.success)
        return {
          text: 'Check the HTML, width, and appearance for PreviewVisual.',
          isError: true,
        };
      return executePreviewVisual(parsed.data, runtime.showVisual, {
        imageBudgetBytes:
          context?.imageBudgetBytes ?? VISUAL_PREVIEW_BUDGETS.acpImageBytes,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
    }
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
      return executeGetCodeGraphContext(rawArgs, runtime);
    case 'build_or_update_code_graph':
      return executeBuildOrUpdateCodeGraph(rawArgs, runtime);
    case 'query_code_graph':
      return executeQueryCodeGraph(rawArgs, runtime);
    case 'search_code_graph':
      return executeSearchCodeGraph(rawArgs, runtime);
    case 'explain_code_symbol':
      return executeExplainCodeSymbol(rawArgs, runtime);
    case 'get_impact_radius':
      return executeGetImpactRadius(rawArgs, runtime);
    case 'detect_changed_symbols':
      return executeDetectChangedSymbols(rawArgs, runtime);
    case 'compare_change_impact':
      return executeCompareChangeImpact(rawArgs, runtime);
    case 'get_review_context':
      return executeGetReviewContext(rawArgs, runtime);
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

const SECRET_REQUESTS_UNAVAILABLE: CanopyInjectedToolTextResult = {
  isError: true,
  text: JSON.stringify({
    ok: false,
    error: {
      code: 'capability_unavailable',
      message: 'Secret requests are unavailable in this session.',
      retryable: false,
    },
  }),
};

async function executeRequestSecrets(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  if (!runtime.requestSecrets) return SECRET_REQUESTS_UNAVAILABLE;
  const parsed = requestSecretsInputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    // Names and limits only: the arguments never carry a value to echo.
    return {
      isError: true,
      text: `Invalid RequestSecrets arguments: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ')}`,
    };
  }
  try {
    const result = await runtime.requestSecrets(parsed.data, {
      ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    return { text: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof Error && error.message === 'Window not available')
      return { text: 'Window not available', isError: true };
    reportMainAppError(error, { source: 'host_tool' });
    return SECRET_REQUESTS_UNAVAILABLE;
  }
}

/**
 * RunWithSecrets and WriteSecretsFile: parse, run, and return the contract
 * result. Errors carry only names and messages; the arguments never hold a
 * value to echo, and the executors redact output before returning it.
 */
async function executeSecretUseTool<Input, Result>(
  displayName: 'RunWithSecrets' | 'WriteSecretsFile',
  schema: {
    safeParse(value: unknown):
      | { success: true; data: Input }
      | {
          success: false;
          error: { issues: Array<{ path: PropertyKey[]; message: string }> };
        };
  },
  rawArgs: unknown,
  run:
    | ((
        input: Input,
        options: { toolUseId?: string; signal?: AbortSignal },
      ) => Promise<Result>)
    | undefined,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  if (!run) return SECRET_REQUESTS_UNAVAILABLE;
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      isError: true,
      text: `Invalid ${displayName} arguments: ${parsed.error.issues
        .map(
          (issue) =>
            `${issue.path.map(String).join('.') || 'input'}: ${issue.message}`,
        )
        .join('; ')}`,
    };
  }
  try {
    const result = await run(parsed.data, {
      ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    return { text: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof AgentSecretToolError)
      return { isError: true, text: error.message };
    // A platform that does not support the tool is an expected
    // "unavailable" outcome.
    if (error instanceof SecretToolUnavailableError)
      return SECRET_REQUESTS_UNAVAILABLE;
    reportMainAppError(error, { source: 'host_tool' });
    return SECRET_REQUESTS_UNAVAILABLE;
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
            // The host resolves the directory from the recipient (CAN-6031).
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

/**
 * Publish a GitHub authentication failure raised by a Canopy-injected tool so
 * the turn renders the reconnect card instead of an opaque tool error
 * (CAN-1814 PR 4).
 *
 * Declines anything the classifier does not recognize as an authentication
 * failure, so a rate limit, an outage, a 404, or a mid-request credential swap
 * stays a plain tool error. That matters twice over: a spurious card accuses a
 * working integration, and PR 6 stops the turn on any RECOVERABLE failure, so
 * a false positive would also kill the run.
 *
 * Routed through the pending registry rather than emitted directly, because a
 * tool executor runs BEFORE its own `tool_result` block exists and the
 * `toolUseId` it is handed on the Claude path is the MCP transport's JSON-RPC
 * id, not the transcript's `tool_use` id (`http-proxy-service.ts`). The owner
 * key is the chat session key `worktree-chat-turn.ts` claims under.
 *
 * Best-effort and non-throwing: failing to attach a recovery card must never
 * turn a reported tool error into a crashed tool call.
 */
function publishGitHubIntegrationAuthFailure(
  watcherRuntime: { projectId: string; worktreeId: string; chatId: string },
  code: string,
  message: string,
): void {
  const failure = classifyGitHubIntegrationAuthFailure({
    code,
    diagnostic: message,
  });
  if (!failure) return;
  recordPendingInjectedToolAuthFailure(
    buildChatSessionKey(
      watcherRuntime.projectId,
      watcherRuntime.worktreeId,
      watcherRuntime.chatId,
    ),
    'watch_github_items',
    failure,
  );
}

async function executeWatchGitHubItems(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = watchGitHubItemsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('WatchGitHubItems', [
      ...parsed.error.issues.slice(0, 3).map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : 'input';
        return `${path}: ${issue.message}`;
      }),
      'For every completed job use {"notifyOn":{"jobs":{"conclusions":"any"}}}.',
    ]);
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
  // An explicit-only scope (managed Advisor children) sends no repository
  // hint, so core resolves only the repositories the input names.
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
  // A delegate's failure is reported in its own tool result. Publishing it
  // under the root chat's session key would fail the root chat's turn.
  if (report.failure && !watcherRuntime.delegationId) {
    publishGitHubIntegrationAuthFailure(
      watcherRuntime,
      report.failure.code,
      report.failure.message,
    );
  }
  return {
    text: report.report,
    isError: !report.accepted,
  };
}

async function executeSetAutoArchive(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = setAutoArchiveSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('SetChatAutoArchive');
  }
  const chat = runtime.autoArchiveChat;
  if (!chat) {
    return {
      text: 'SetChatAutoArchive is only available for chats.',
      isError: true,
    };
  }

  try {
    const { setAutoArchiveThroughCore } =
      await import('./auto-archive-core-client');
    await setAutoArchiveThroughCore(chat, parsed.data.enabled, {
      ...(context?.invocationId ? { invocationId: context.invocationId } : {}),
    });
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
  // The flag stays set; the archive waits until close-blocking work finishes.
  if (parsed.data.enabled) {
    const reason = chatCloseBlockReason(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
    );
    if (reason === 'delegates')
      return { text: AUTO_ARCHIVE_DEFERRED_FOR_DELEGATES };
    if (reason === 'background')
      return { text: AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK };
  }
  return {
    text: parsed.data.enabled
      ? 'Auto-archive is enabled for this chat when the current agent turn completes.'
      : 'Auto-archive is disabled for this chat; it will stay open when the current agent turn completes.',
  };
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

async function executeGetCodeGraphContext(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = getCodeGraphContextSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetCodeGraphContext');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'GetCodeGraphContext is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await getCodeGraphContext(runtime.codeGraphRuntime);
  // Every code-graph tool below flags isError only on a true 'error' status.
  // A 'status: unavailable' result (no graph yet, or a non-worktree target) is
  // deliberately NOT an error: it is an actionable envelope carrying
  // suggestedNextTools (e.g. BuildOrUpdateCodeGraph). This intentionally
  // diverges from GetScriptOutput's precedent, where a not-found script is
  // reported as isError.
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeBuildOrUpdateCodeGraph(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = buildOrUpdateCodeGraphSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('BuildOrUpdateCodeGraph');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'BuildOrUpdateCodeGraph is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await buildOrUpdateCodeGraph(runtime.codeGraphRuntime);
  if (
    result.status === 'unavailable' &&
    result.summary === CODE_GRAPH_UNAVAILABLE_MESSAGE
  ) {
    return { text: CODE_GRAPH_UNAVAILABLE_MESSAGE, isError: true };
  }
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeQueryCodeGraph(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = queryCodeGraphSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('QueryCodeGraph');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'QueryCodeGraph is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await queryCodeGraph(runtime.codeGraphRuntime, parsed.data);
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeSearchCodeGraph(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = searchCodeGraphSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('SearchCodeGraph');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'SearchCodeGraph is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await searchCodeGraph(runtime.codeGraphRuntime, parsed.data);
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeExplainCodeSymbol(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = explainCodeSymbolSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('ExplainCodeSymbol');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'ExplainCodeSymbol is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await explainCodeSymbol(runtime.codeGraphRuntime, parsed.data);
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeGetImpactRadius(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = getImpactRadiusSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetImpactRadius');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'GetImpactRadius is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await getImpactRadius(runtime.codeGraphRuntime, parsed.data);
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeDetectChangedSymbols(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = detectChangedSymbolsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('DetectChangedSymbols');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'DetectChangedSymbols is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await detectChangedSymbols(
    runtime.codeGraphRuntime,
    parsed.data,
  );
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeCompareChangeImpact(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = compareChangeImpactSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('CompareChangeImpact');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'CompareChangeImpact is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await compareChangeImpact(
    runtime.codeGraphRuntime,
    parsed.data,
  );
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}

async function executeGetReviewContext(
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = getReviewContextSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetReviewContext');
  }
  if (!runtime.codeGraphRuntime) {
    return {
      text: 'GetReviewContext is only available for worktree chats.',
      isError: true,
    };
  }

  const result = await getReviewContext(runtime.codeGraphRuntime, parsed.data);
  return {
    text: JSON.stringify(result, null, 2),
    isError: result.status === 'error',
  };
}
import type { InstalledItemUninstallApprovalRequest } from '../installed-items/installed-item-approval';
