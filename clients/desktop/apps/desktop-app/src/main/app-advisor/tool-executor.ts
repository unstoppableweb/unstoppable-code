import { chatHistoryActionCatalog } from '@canopy/agent-actions/families/chat-history';
import { withBackgroundRefusalAsToolError } from '../services/background-execution-refusal';
import { executeShowCapabilities } from '../canopy-tools/show-capabilities';
import {
  agentActionIssueMessages,
  appAdvisorPipelinesActionCatalog,
  appAdvisorSharedArtifactActionCatalog,
  searchAgentActionCatalog,
  installedItemActionCatalog,
  experimentActionCatalog,
  inventorySyncActionCatalog,
  remoteControlActionCatalog,
  settingsActionCatalog,
  type AgentActionCatalogEntry,
  type AppAdvisorPipelineRunAction,
  type PipelineRunAction,
} from '@canopy/agent-actions';
import {
  isBotId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { validateId } from '../lib/validation';
import { startSplitAgentSchema } from '../canopy-tools/definitions';
import {
  scheduleWakeupSchema,
  watchCommandSchema,
} from '../canopy-tools/local-watcher-definitions';
import type { AppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { actionCatalog } from './action-catalog-lazy';
import { transcriptReadActionCatalog } from '@canopy/agent-actions';
import {
  executeCanopyInjectedTool,
  type CanopyInjectedToolContext,
  type CanopyInjectedToolTextResult,
} from '../canopy-tools/core';
import {
  executeLedgerInjectedTool,
  type LedgerToolsRuntime,
} from '../canopy-tools/ledger-tools-runtime';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import {
  hasInterfaceTool,
  localMainWindowServes,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import {
  appAdvisorGetScriptOutputSchema,
  appAdvisorReadPipelineYamlSchema,
  appAdvisorShowFilesSchema,
  appAdvisorGetFileCommentsSchema,
  appAdvisorRespondToFileCommentSchema,
  appAdvisorSetProjectWorkEntryAutoDeleteSchema,
  dispatchActionSchema,
  getCurrentUiStateSchema,
  getPipelineDebugContextSchema,
  searchActionsSchema,
  searchWatchersSchema,
  watchGitHubItemsSchema,
} from './definitions';
import type { AppAdvisorToolRuntime } from './runtime';
import { canonicalWorktreeFields } from '../project-discovery/task-reference';
import { setupAdvisorWatchers } from './advisor-watcher-tools';
import { scriptPreferencesActionSchema } from '@canopy/agent-actions/families/settings/script-preferences';
import { routeAppAdvisorAction } from './action-router';
import {
  DEFAULT_BOT_MODE_GATE_DEPS,
  botModeRefusal,
  type BotModeGrant,
} from './bot-mode-gate';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import {
  RUN_CHECK_UNAVAILABLE,
  onceRunCheckPlan,
  resolveRunCheckCall,
  runCheckTool,
} from './run-check-tool';
import { runApprovedAction } from './run-approved-action';
import { appAdvisorActionDisposition } from '@canopy/desktop-shared/lib/app-advisor-action-dispositions';
import { getFeatureFlagService } from '../feature-flags';
import { isSlackConversationsChat } from '../remote-control/host/hosted-orchestrator-desktop';
import { slackThreadActionCatalog } from '@canopy/agent-actions/families/slack-thread/catalog';
import { conversationActionCatalog } from '@canopy/agent-actions/families/conversation/catalog';
import { conversationReadOfferedIn } from '../agent-actions/desktop-conversation-port';
import { readWatcherOutputPreview } from './local-watcher-output';
import { isBotsExperimentEnabled } from '../bots/gate';
import { isBotDecisionsEnabled } from '../bots/bot-decisions-rollout';
import { DiscoveryError } from '../project-discovery/errors';
import { runBotChatMemoryTool } from '../bots/memory-tools';
import { runRecordDecisionTool } from '../bots/decision-tool';
import {
  ambientTurnToolRefusal,
  isAmbientTurnActionAllowed,
  isAmbientTurnActive,
} from './ambient-turn-policy';

export const APP_ADVISOR_START_FORKED_AGENT_DESCRIPTION =
  'Start an independent Orchestrator chat in this same Work Entry from the current mid-turn context and settings. The source continues running; the child receives followUpInstruction privately and a visible Continue message. This does not create a branch or provide child inspection or automatic result delivery.';

function invalidArguments(
  toolName: string,
  details: string[] = [],
): CanopyInjectedToolTextResult {
  return {
    text: [`Invalid arguments for ${toolName}.`, ...details].join('\n'),
    isError: true,
  };
}

async function executeSetProjectWorkEntryAutoDelete(
  rawArgs: unknown,
  runtime: AppAdvisorToolRuntime,
  context: AppAdvisorToolContext | undefined,
): Promise<CanopyInjectedToolTextResult> {
  const parsed =
    appAdvisorSetProjectWorkEntryAutoDeleteSchema.safeParse(rawArgs);
  if (!parsed.success) return invalidArguments('SetProjectWorkEntryAutoDelete');
  const { projectId: requestedProjectId, worktreeId, ...options } = parsed.data;
  const projectId = isBotId(requestedProjectId)
    ? projectIdForBotId(requestedProjectId)
    : requestedProjectId;
  const chat = runtime.worktreeWatcherRuntime;
  if (!chat)
    return {
      text: 'SetProjectWorkEntryAutoDelete is only available for chats in a work entry.',
      isError: true,
    };
  if (chat.delegationId !== undefined)
    return {
      text: 'SetProjectWorkEntryAutoDelete is only available to a root chat, not to delegates.',
      isError: true,
    };
  if (projectId === chat.projectId && worktreeId === chat.worktreeId)
    return {
      text: 'SetProjectWorkEntryAutoDelete does not target this chat’s own work entry. Use SetWorkEntryAutoDelete for that.',
      isError: true,
    };
  const { setWorkEntryAutoDeleteFromAgent } =
    await import('../lib/work-entry-auto-delete');
  const result = await setWorkEntryAutoDeleteFromAgent({
    workspaceId: projectId,
    targetId: worktreeId,
    chatId: chat.chatId,
    chatScope: { projectId: chat.projectId, worktreeId: chat.worktreeId },
    ...options,
    ...(context?.signal ? { signal: context.signal } : {}),
  });
  return { text: result.message, isError: !result.ok };
}

function sharedEngineActionCatalog(): readonly AgentActionCatalogEntry[] {
  return [
    ...installedItemActionCatalog(),
    ...experimentActionCatalog(),
    ...inventorySyncActionCatalog(),
    ...remoteControlActionCatalog(),
    ...settingsActionCatalog(),
    ...appAdvisorPipelinesActionCatalog(),
    ...appAdvisorSharedArtifactActionCatalog(),
  ];
}

export function appAdvisorPipelineRunDispatch(
  action: AppAdvisorPipelineRunAction,
  runtime: AppAdvisorToolRuntime,
):
  | { action: PipelineRunAction; runtime: AppAdvisorToolRuntime }
  | { error: string } {
  const { projectId, worktreeId, ...shared } = action;
  if (projectId === undefined || worktreeId === undefined)
    return { action: shared, runtime };
  try {
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (isBotProjectId(projectId))
    return {
      error: 'App Advisor ids do not identify a task. Pass a real task.',
    };
  return {
    action: shared,
    runtime: {
      ...runtime,
      appAdvisorPipelineTarget: { projectId, worktreeId },
    },
  };
}

async function withCanonicalDispatchWorktrees<A extends { type: string }>(
  action: A,
  runtime: AppAdvisorToolRuntime,
): Promise<A> {
  const caller = {
    kind: 'app_advisor' as const,
    chatId: runtime.watcherDestination.chatId,
  };
  if (action.type === 'pipeline.run')
    return canonicalWorktreeFields(
      action,
      [['worktreeId', 'projectId']],
      caller,
    );
  if (scriptPreferencesActionSchema.safeParse(action).success)
    return canonicalWorktreeFields(
      action,
      [['inWorktreeId', 'workspaceId']],
      caller,
    );
  return action;
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface AppAdvisorToolContext extends CanopyInjectedToolContext {
  ledgerRuntime?: LedgerToolsRuntime;
  interfaceTools?: readonly InterfaceToolName[];
  memoryTools?: { provider: string };
  decisionTool?: true;
  workTools?: true;
  approvedRunTransportFor?: string | null;
}

function isSlackThreadActionType(type: string): boolean {
  return type === 'slack_thread.read' || type === 'slack_thread.open_file';
}

export function getDispatchRequestId(
  context: { toolUseId?: string } | undefined,
): string | undefined {
  if (context?.toolUseId) {
    return context.toolUseId;
  }

  return undefined;
}

async function localWatcherRefusalAsToolError(
  run: () => Promise<CanopyInjectedToolTextResult>,
): Promise<CanopyInjectedToolTextResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DiscoveryError && error.code === 'unsupported_action')
      return { text: error.message, isError: true };
    throw error;
  }
}

export async function executeAppAdvisorTool(
  canonicalKey: AppAdvisorToolKey,
  rawArgs: unknown,
  runtime: AppAdvisorToolRuntime,
  context?: AppAdvisorToolContext,
): Promise<CanopyInjectedToolTextResult> {
  return withBackgroundRefusalAsToolError(() =>
    runAppAdvisorTool(canonicalKey, rawArgs, runtime, context),
  );
}

async function runAppAdvisorTool(
  canonicalKey: AppAdvisorToolKey,
  rawArgs: unknown,
  runtime: AppAdvisorToolRuntime,
  context?: AppAdvisorToolContext,
  grant?: BotModeGrant,
): Promise<CanopyInjectedToolTextResult> {
  const ambientRefusal = ambientTurnToolRefusal(
    runtime.watcherDestination,
    canonicalKey,
    rawArgs,
  );
  if (ambientRefusal !== null) return { text: ambientRefusal, isError: true };
  const runCheckPlan = onceRunCheckPlan(() => resolveRunCheckCall(rawArgs));
  const pendingModeRefusal = botModeRefusal(
    runtime.watcherDestination,
    canonicalKey,
    rawArgs,
    DEFAULT_BOT_MODE_GATE_DEPS,
    {
      ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
      canonicalizeAction: (action) =>
        withCanonicalDispatchWorktrees(action, runtime),
      ...(grant ? { grant } : {}),
      plan: runCheckPlan,
    },
  );
  if (pendingModeRefusal !== null) {
    const modeRefusal = await pendingModeRefusal;
    if (modeRefusal !== null)
      return { text: jsonText(modeRefusal), isError: true };
  }
  if (canonicalKey === 'run_check')
    return pendingModeRefusal === null
      ? { text: RUN_CHECK_UNAVAILABLE, isError: true }
      : runCheckTool(runtime.watcherDestination, rawArgs, runCheckPlan, {
          isEnabled: () => isBotModesEnabled(),
          resolveAgain: () => resolveRunCheckCall(rawArgs),
          ...(context?.signal ? { signal: context.signal } : {}),
        });
  const ambient = isAmbientTurnActive(runtime.watcherDestination);
  if (context?.interfaceTools)
    runtime.rememberInterfaceTools(context.interfaceTools);
  if (canonicalKey === 'start_forked_agent') {
    if (runtime.deferredToolsRuntime?.providerType === 'cursor') {
      return {
        text: 'Cursor Orchestrator chats cannot fork provider context.',
        isError: true,
      };
    }
    const parsed = startSplitAgentSchema.safeParse(rawArgs);
    if (!parsed.success) return invalidArguments('StartForkedAgent');
    if (!runtime.startForkedAgent) {
      return {
        text: 'Orchestrator fork runtime is unavailable.',
        isError: true,
      };
    }
    try {
      context?.signal?.throwIfAborted();
      return {
        text: jsonText(
          await runtime.startForkedAgent(
            parsed.data.followUpInstruction,
            context?.signal,
          ),
        ),
      };
    } catch (error) {
      return {
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }
  }
  if (
    canonicalKey === 'ask_user_question' &&
    isRecord(rawArgs) &&
    rawArgs.workItemId !== undefined
  ) {
    if (!context?.workTools) return invalidArguments('AskUserQuestion');
    const { linkBotWorkQuestion } = await import('../bots/work-tools');
    const linked = await linkBotWorkQuestion(
      rawArgs,
      runtime.watcherDestination,
      runtime.requestUserAnswers.bind(runtime),
    );
    if (typeof linked !== 'function') return linked;
    return executeCanopyInjectedTool(
      canonicalKey,
      rawArgs,
      { ...runtime, requestUserAnswers: linked },
      context,
    );
  }
  if (
    canonicalKey === 'ask_user_question' ||
    canonicalKey === 'set_auto_archive' ||
    canonicalKey === 'set_work_entry_auto_delete'
  ) {
    return executeCanopyInjectedTool(canonicalKey, rawArgs, runtime, context);
  }

  if (canonicalKey === 'set_project_work_entry_auto_delete')
    return executeSetProjectWorkEntryAutoDelete(rawArgs, runtime, context);

  if (
    canonicalKey === 'search_deferred_tools' ||
    canonicalKey === 'load_deferred_tools' ||
    canonicalKey === 'get_github_pull_request_status'
  ) {
    return executeCanopyInjectedTool(canonicalKey, rawArgs, runtime, context);
  }

  if (canonicalKey === 'get_script_output') {
    const parsed = appAdvisorGetScriptOutputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return invalidArguments('GetScriptOutput');
    }
    if (parsed.data.scriptId.startsWith('watcher:')) {
      return {
        text: await readWatcherOutputPreview(
          runtime.watcherDestination,
          parsed.data.scriptId,
          parsed.data.maxLines ?? 200,
        ),
      };
    }
    const snapshot = await runtime.loadScriptOutput({
      scriptId: parsed.data.scriptId,
      repo: parsed.data.repo,
      maxLines: parsed.data.maxLines ?? 200,
      projectId: parsed.data.projectId,
      worktreeId: parsed.data.worktreeId,
    });
    if (!snapshot.found || snapshot.error) {
      return {
        text:
          snapshot.error ??
          `No persisted output found for script "${parsed.data.scriptId}".`,
        isError: true,
      };
    }
    const header = `[${snapshot.label ?? snapshot.scriptKey ?? 'Script Output'} - ${snapshot.humanStatus ?? 'unknown'}]`;
    return {
      text: [
        header,
        `Script ID: ${snapshot.scriptKey ?? parsed.data.scriptId}`,
        `Invocation: ${snapshot.invocation ?? 'unknown'}`,
        '---',
        snapshot.lines.length > 0
          ? snapshot.lines.join('\n')
          : 'No output available yet.',
      ].join('\n'),
    };
  }

  if (canonicalKey === 'read_pipeline_yaml') {
    const parsed = appAdvisorReadPipelineYamlSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return invalidArguments('ReadPipelineYaml');
    }
    const result = await runtime.loadPipelineYaml(parsed.data);
    return {
      text: result.text ?? result.error ?? 'Failed to read pipeline YAML.',
      isError: result.ok !== true,
    };
  }

  if (canonicalKey === 'show_capabilities')
    return executeShowCapabilities(rawArgs);

  if (canonicalKey === 'show_files') {
    const parsed = appAdvisorShowFilesSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return invalidArguments('ShowFiles');
    }
    try {
      const result = await runtime.showFiles(
        parsed.data.files,
        parsed.data.workspace,
      );
      return {
        text: jsonText(result),
        isError: result.opened === 0 && result.presentation !== 'deferred',
      };
    } catch (error) {
      return {
        text: error instanceof Error ? error.message : 'Failed to show files.',
        isError: true,
      };
    }
  }

  if (canonicalKey === 'get_file_comments') {
    const parsed = appAdvisorGetFileCommentsSchema.safeParse(rawArgs);
    if (!parsed.success) return invalidArguments('GetFileComments');
    const result = await runtime.getScopedFileComments(parsed.data);
    return {
      text: result.ok
        ? result.text
        : `Failed to read file comments: ${result.error ?? 'unknown error'}`,
      isError: !result.ok,
    };
  }

  if (canonicalKey === 'respond_to_file_comment') {
    const parsed = appAdvisorRespondToFileCommentSchema.safeParse(rawArgs);
    if (!parsed.success) return invalidArguments('RespondToFileComment');
    const result = await runtime.respondToScopedFileComment({
      threadId: parsed.data.threadId,
      body: parsed.data.body,
      resolve: parsed.data.resolve ?? false,
      ...(parsed.data.workspace ? { workspace: parsed.data.workspace } : {}),
    });
    const threadKind =
      result.store === 'plan' ? 'plan comment thread' : 'file thread';
    return {
      text: result.ok
        ? `Reply posted to ${threadKind} ${parsed.data.threadId}${result.resolved ? ' and the thread was resolved' : ''}.`
        : `Reply failed: ${result.error ?? 'unknown error'}`,
      isError: !result.ok,
    };
  }

  switch (canonicalKey) {
    case 'get_current_ui_state': {
      const parsed = getCurrentUiStateSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments('GetCurrentUiState');
      }
      const state = await runtime.requestUiStateForTool({
        bound: hasInterfaceTool(
          context?.interfaceTools,
          'ui.get_current_ui_state',
        ),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      const visibleState = { ...state };
      delete visibleState.pipelineAssistantContext;
      return { text: jsonText(visibleState) };
    }
    case 'search_actions': {
      const parsed = searchActionsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments('SearchActions');
      }
      const interfaceTools =
        context?.interfaceTools ?? (await runtime.boundInterfaceTools());
      const state = await runtime
        .requestUiStateForTool({
          bound: hasInterfaceTool(interfaceTools, 'ui.get_current_ui_state'),
          ...(context?.signal ? { signal: context.signal } : {}),
        })
        .catch(() => undefined);
      const featureFlags = getFeatureFlagService().getSnapshot().values;
      const localWindow = localMainWindowServes(
        runtime.watcherDestination.chatId,
      );
      const windowBound = interfaceTools.includes('ui.app_advisor.present');
      const workflowRoute = state?.pipelineAssistantContext;
      const workflowRouteAvailable =
        workflowRoute !== undefined && workflowRoute.locator !== null;
      const searchInput = { ...parsed.data, limit: 50 };
      const sharedActions = searchAgentActionCatalog(
        sharedEngineActionCatalog(),
        searchInput,
      );
      const existing = actionCatalog().searchAppAdvisorActions(
        {
          ...searchInput,
          availablePages: state?.snapshot.availablePages,
          featureFlags: Object.fromEntries(
            Object.entries(featureFlags).map(([key, value]) => [
              key,
              value === true,
            ]),
          ),
        },
        [
          ...transcriptReadActionCatalog(),
          ...chatHistoryActionCatalog,
          ...slackThreadActionCatalog,
          ...conversationActionCatalog,
        ],
      );
      const matched = [...sharedActions.actions, ...existing.actions];
      const slackTab =
        matched.some((action) => isSlackThreadActionType(action.type)) &&
        (await isSlackConversationsChat(
          runtime.watcherDestination.projectId,
          runtime.watcherDestination.worktreeId,
          runtime.watcherDestination.chatId,
        ).catch(() => false));
      const conversationTab =
        matched.some((action) => action.type === 'conversation.read') &&
        (await conversationReadOfferedIn(
          runtime.watcherDestination.worktreeId,
          runtime.watcherDestination.chatId,
        ));
      const actions = matched
        .filter((action) => !ambient || isAmbientTurnActionAllowed(action.type))
        .filter((action) => slackTab || !isSlackThreadActionType(action.type))
        .filter(
          (action) => conversationTab || action.type !== 'conversation.read',
        )
        .filter(
          (action) =>
            (action.type !== 'bots.propose' &&
              !action.type.startsWith('bots.monitor.')) ||
            isBotsExperimentEnabled(),
        )
        .filter(
          (action) =>
            !action.type.startsWith('bots.decision.') ||
            isBotDecisionsEnabled(),
        )
        .filter((action) => {
          const disposition = appAdvisorActionDisposition(action.type);
          if (
            action.type === 'pipeline-assistant-chat.create_tab' &&
            (!workflowRouteAvailable ||
              !workflowRoute?.displayedScopeId ||
              workflowRoute.routeKey === 'library')
          )
            return false;
          if (
            disposition?.kind === 'core' &&
            action.type.startsWith('pipeline-assistant-chat.') &&
            action.type !== 'pipeline-assistant-chat.read_history' &&
            action.type !== 'pipeline-assistant-chat.set_model' &&
            !workflowRouteAvailable
          )
            return false;
          if (disposition?.kind === 'core' && disposition.requiresInterface)
            return windowBound && localWindow;
          if (windowBound) return true;
          if (disposition?.kind === 'core') return true;
          return (
            disposition?.kind !== 'presentation' &&
            disposition?.kind !== 'host_presentation' &&
            disposition?.kind !== 'legacy'
          );
        })
        .slice(0, parsed.data.limit ?? 12);
      return {
        text: jsonText({
          ...existing,
          actions,
          returned: actions.length,
          totalMatches: existing.totalMatches + sharedActions.totalMatches,
          categories: Array.from(
            new Set([...existing.categories, ...sharedActions.categories]),
          ),
        }),
      };
    }
    case 'dispatch_action': {
      const parsed = dispatchActionSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments(
          'DispatchAction',
          agentActionIssueMessages(parsed.error.issues).map(
            (message) => `- ${message}`,
          ),
        );
      }
      const action = await withCanonicalDispatchWorktrees(
        parsed.data.action,
        runtime,
      );
      return routeAppAdvisorAction(action, runtime, {
        toolUseId: getDispatchRequestId(context),
        ...(parsed.data.expectedUiRevision !== undefined
          ? { expectedUiRevision: parsed.data.expectedUiRevision }
          : {}),
        ...(context ? { context } : {}),
      });
    }
    case 'get_pipeline_debug_context': {
      const parsed = getPipelineDebugContextSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments('GetPipelineDebugContext');
      }
      try {
        const contextResult = await runtime.getPipelineDebugContext(
          parsed.data.executionId,
        );
        return { text: jsonText(contextResult) };
      } catch (error) {
        return {
          text:
            error instanceof Error
              ? error.message
              : 'Failed to load pipeline debug context.',
          isError: true,
        };
      }
    }
    case 'search_watchers': {
      const parsed = searchWatchersSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments('SearchWatchers');
      }
      const result = await runtime.searchWatchers(parsed.data);
      if ('ok' in result && !result.ok) {
        return invalidArguments('SearchWatchers', [result.error]);
      }
      return { text: jsonText(result) };
    }
    case 'setup_watchers':
      return setupAdvisorWatchers(rawArgs, runtime, context?.toolUseId);
    case 'watch_github_items': {
      const parsed = watchGitHubItemsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return invalidArguments('WatchGitHubItems', [
          ...parsed.error.issues.slice(0, 3).map((issue) => {
            const path = issue.path.length > 0 ? issue.path.join('.') : 'input';
            return `- ${path}: ${issue.message}`;
          }),
          '- For every completed job use {"notifyOn":{"jobs":{"conclusions":"any"}}}.',
        ]);
      }
      const response = await runtime.watchGitHubItems(parsed.data, {
        toolUseId: context?.toolUseId,
      });
      return {
        text: JSON.stringify(response),
        isError: response.ok !== true,
      };
    }
    case 'schedule_wakeup': {
      const parsed = scheduleWakeupSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArguments('ScheduleWakeup');
      if (!runtime.scheduleWakeup)
        return { text: 'Scheduled wakeup is unavailable.', isError: true };
      const watcher = runtime.scheduleWakeup(parsed.data, context);
      return localWatcherRefusalAsToolError(async () => ({
        text: JSON.stringify({ ok: true, watcher: await watcher }),
      }));
    }
    case 'watch_command': {
      const parsed = watchCommandSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArguments('WatchCommand');
      if (!runtime.watchCommand)
        return { text: 'Command watcher is unavailable.', isError: true };
      const watcher = runtime.watchCommand(parsed.data, context);
      return localWatcherRefusalAsToolError(async () => ({
        text: JSON.stringify({ ok: true, watcher: await watcher }),
      }));
    }
    case 'add_ledger_entry':
    case 'search_ledger_entries':
    case 'update_ledger_entry':
      return executeLedgerInjectedTool(
        canonicalKey,
        rawArgs,
        context?.ledgerRuntime,
        {
          ...(context?.invocationId !== undefined
            ? { invocationId: context.invocationId }
            : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        },
      );
    case 'save_memory':
    case 'search_memory':
    case 'read_memory': {
      if (!context?.memoryTools)
        return {
          text: 'Memory tools are not available in this chat.',
          isError: true,
        };
      const destination = runtime.watcherDestination;
      return runBotChatMemoryTool(canonicalKey, rawArgs, {
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        provider: context.memoryTools.provider,
        ...(context.invocationId !== undefined
          ? { invocationId: context.invocationId }
          : {}),
      });
    }
    case 'run_approved_action':
      return runApprovedAction(
        runtime.watcherDestination,
        rawArgs,
        context?.toolUseId,
        (key, args, claimed) =>
          runAppAdvisorTool(key, args, runtime, context, claimed),
        undefined,
        {
          ...(context?.approvedRunTransportFor !== undefined
            ? { transportFor: context.approvedRunTransportFor }
            : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        },
      );
    case 'record_decision':
      return runRecordDecisionTool(rawArgs, context?.decisionTool === true);
    case 'track_work':
    case 'list_work':
    case 'suggest': {
      const destination = runtime.watcherDestination;
      const { runBotWorkTool } = await import('../bots/work-tools');
      return runBotWorkTool(
        canonicalKey,
        rawArgs,
        {
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
          ...(context?.invocationId !== undefined
            ? { invocationId: context.invocationId }
            : {}),
        },
        context?.workTools === true,
      );
    }
    default: {
      const exhaustive: never = canonicalKey;
      return {
        text: `Unhandled App Advisor tool key: ${String(exhaustive)}.`,
        isError: true,
      };
    }
  }
}
