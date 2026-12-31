import { secretToolAgentName } from '../agent-secrets/request-secrets';
import { agentSecretUseTools } from '../agent-secrets/secret-tool-runtime';
import { isRunWithSecretsSupported } from '../agent-secrets/feature-gate';
import { isWatchDelegatesCompatibilityName } from '@canopy/desktop-shared/node/delegation/watch-delegates-tombstone';
import { randomUUID } from 'node:crypto';
import { createShowVisualHost } from '../canopy-tools/show-visual-host';
import { BRAND } from '@canopy/brand/current';
import type { ClaudeTerminalHookCallbackBody } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import {
  isAgentSecretInjectedToolKey,
  CANOPY_INJECTED_TOOL_REGISTRY,
  isCodeGraphInjectedToolKey,
  isInvocationKeyedInjectedToolKey,
  isLedgerInjectedToolKey,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  ASK_USER_TIMEOUT_MS,
  CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS,
  reportStructuredResultReply,
  type CanopyInjectedToolSurface,
} from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import {
  APP_ADVISOR_TOOL_REGISTRY,
  isAppAdvisorLedgerToolKey,
  isAppAdvisorBotChatToolKey,
  isAppAdvisorDecisionToolKey,
  isAppAdvisorWorkToolKey,
  type AppAdvisorToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import type { PipelineEditorToolKey } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  type ChatModel,
  type ChatTabPluginSelections,
  type AgentProviderType,
  type ApprovalMode,
  type McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import {
  isClaudeWorkerToolExposed,
  type ClaudeWorkerMemoryToolExposure,
} from '../integration/claude-worker-tool-exposure';
import {
  isRecord,
  jsonRpcError,
  jsonRpcInternalError,
} from './integration-http';
import {
  executeCanopyInjectedTool,
  type CanopyInjectedToolContext,
  type CanopyInjectedToolRuntime,
  type CanopyInjectedToolTextResult,
} from '../canopy-tools/core';
import { CODE_GRAPH_UNAVAILABLE_MESSAGE } from '../lib/code-graph-availability';
import { chatVisualsEligible } from '../lib/chat-visuals-feature-flag';
import { VISUAL_PREVIEW_BUDGETS } from '../browser/visual-preview-types';
import {
  ledgerUnavailableResult,
  type LedgerToolsRuntime,
} from '../canopy-tools/ledger-tools-runtime';
import {
  loadWorktreePipelineYaml,
  loadWorktreeScriptOutput,
  loadGitPreferences,
  saveLocalMemory,
  searchLocalMemory,
  searchChats,
  readChatExcerpt,
  readLocalMemory,
  getFileCommentsInSession,
  respondToFileCommentInSession,
} from '../canopy-tools/session-runtime';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import type { AppAdvisorToolRuntime } from '../app-advisor/runtime';
import {
  executeAppAdvisorTool,
  type AppAdvisorToolContext,
} from '../app-advisor/tool-executor';
import type { PipelineEditorToolRuntime } from '../pipeline-editor/runtime';
import { executePipelineEditorTool } from '../pipeline-editor/tool-executor';
import {
  getCanopyRouteTools,
  type CanopyRouteTool,
  getClaudeCanopyToolKey,
  getClaudeCanopyToolSurface,
  getClaudeTerminalAppAdvisorToolKey,
  getClaudeTerminalPipelineEditorToolKey,
  getClaudeToolUseId,
  REPORT_STRUCTURED_RESULT_TOOL_NAME,
  toMcpToolResult,
} from './canopy-route-tools';
import type { InterfaceToolRequests } from './interface-tool-requests';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import { hasInterfaceTool } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import {
  isPipelineAgentActionToolKey,
  pipelineAgentActionChatId,
  pipelineAgentActionRuntime,
} from '../canopy-tools/pipeline-agent-actions';

export interface CanopyMcpRequestContext {
  onAskUserRequestCreated?: (requestId: string) => void;
  signal?: AbortSignal;
  fallbackNonce?: string;
  admittedTurnSignal?: AbortSignal;
  approvedRunTransportFor?: string | null;
}

export type ClaudeTerminalHookHandler = (
  body: ClaudeTerminalHookCallbackBody,
  ownsRoute: () => boolean,
) => unknown;

export interface CanopyWorktreeSessionRoute {
  turnSignal?: AbortSignal;
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  assistantMode?: 'default' | 'app-advisor' | 'pipeline-editor';
  toolSurface?: CanopyInjectedToolSurface;
  secretRequests?: boolean;
  getApprovalMode?: () => ApprovalMode;
  cwd?: string;
  repoId?: string;
  sdkSessionId: string;
  authToken: string;
  createdAt: number;
  hookHandler: ClaudeTerminalHookHandler;
  codeGraphToolsAdvertised?: boolean;
  interfaceTools?: readonly InterfaceToolName[];
  ledgerTools?: LedgerToolsRuntime;
  appAdvisorMemoryTools?: { readonly provider: string };
  appAdvisorDecisionTool?: true;
  appAdvisorWorkTools?: true;
  pipelineAgentActions?: {
    readonly executionId: string;
    readonly reviewSecretValues: () => readonly string[];
  };
  chatTurn: boolean;
  automationRun?: { readonly automationId: string };
  appAdvisorRuntime?: AppAdvisorToolRuntime;
  pipelineEditorRuntime?: PipelineEditorToolRuntime;
  model?: ChatModel;
  providerType?: AgentProviderType;
  supportsPreviewImages?: boolean;
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  onAwaitingUser?: () => void;
  nativeToolResultDelivery?: (receipt: {
    requestId: string;
    toolUseId: string;
    result: unknown;
  }) => void;
  managedDelegation?: {
    exclusive?: boolean;
    tools: readonly {
      name: string;
      description: string;
      inputSchema: JsonValue;
    }[];
    invoke: (
      name: string,
      input: unknown,
      context?: { requestId?: string },
    ) => Promise<CanopyInjectedToolTextResult>;
  };
  autoArchiveAvailable?: true;
  authorizeToolCall?: (
    key: CanopyInjectedToolKey | AppAdvisorToolKey | PipelineEditorToolKey,
    args: Record<string, unknown>,
    context?: { requestId?: string },
  ) => Promise<boolean>;
  reportStructuredResultSchema?: Record<string, unknown>;
  onReportStructuredResult?: (payload: unknown) => {
    ok: boolean;
    error?: string;
  };
  workerMemoryToolExposure?: ClaudeWorkerMemoryToolExposure;
}

const KEYED_BY_TOOL_CALL: ReadonlySet<string> = new Set([
  'pipeline.run',
  'hook.pause',
  'hook.resume',
  'worktree.run_script',
  'pipeline.execution_cancel',
  'pipeline.execution_resume',
  'pull_request.review.publish',
  'shared_artifact.republish',
  'shared_artifact.publish',
  'shared_run.comment.create',
  'shared_run.comment.reply',
  'shared_run.comment.update',
  'bots.decision.open',
  'bots.decision.update',
  'bots.decision.withdraw',
  'bots.decision.replace',
]);

export interface CanopyToolRouterOptions {
  readonly interfaceRequests: InterfaceToolRequests;
}

export class CanopyToolRouter {
  private readonly options: CanopyToolRouterOptions;
  private worktreeSessionRoutes = new Map<string, CanopyWorktreeSessionRoute>();
  private localWatcherRegistrationIds = new WeakMap<
    CanopyWorktreeSessionRoute,
    string
  >();

  routeNonce(route: CanopyWorktreeSessionRoute): string {
    let registrationId = this.localWatcherRegistrationIds.get(route);
    if (!registrationId) {
      registrationId = randomUUID();
      this.localWatcherRegistrationIds.set(route, registrationId);
    }
    return registrationId;
  }

  private localWatcherToolCallId(nonce: string, id: string | number): string {
    return `${nonce}:${String(id)}`;
  }

  resetRouteNonce(route: CanopyWorktreeSessionRoute): void {
    this.localWatcherRegistrationIds.delete(route);
  }

  private ledgerInvocationContext(
    nonce: string,
    id: unknown,
    meta: unknown,
  ): Pick<CanopyInjectedToolContext, 'invocationId'> {
    const toolUseId = getClaudeToolUseId(meta);
    if (toolUseId) {
      return { invocationId: `claude:${toolUseId}` };
    }
    return typeof id === 'string' || typeof id === 'number'
      ? { invocationId: `mcp:${this.localWatcherToolCallId(nonce, id)}` }
      : {};
  }

  private assistantToolUseId(
    nonce: string,
    id: string | number,
    meta: unknown,
  ): string {
    return getClaudeToolUseId(meta) ?? this.localWatcherToolCallId(nonce, id);
  }

  routeToolUseId(
    route: CanopyWorktreeSessionRoute,
    id: string | number,
    meta: unknown,
    nonce = this.routeNonce(route),
  ): string {
    return route.assistantMode === 'app-advisor' ||
      route.assistantMode === 'pipeline-editor'
      ? this.assistantToolUseId(nonce, id, meta)
      : String(id);
  }

  constructor(options: CanopyToolRouterOptions) {
    this.options = options;
  }

  register(route: CanopyWorktreeSessionRoute): void {
    this.worktreeSessionRoutes.set(route.sessionKey, route);
  }

  unregister(sessionKey: string): void {
    this.worktreeSessionRoutes.delete(sessionKey);
  }

  route(sessionKey: string): CanopyWorktreeSessionRoute | undefined {
    return this.worktreeSessionRoutes.get(sessionKey);
  }

  get size(): number {
    return this.worktreeSessionRoutes.size;
  }

  clear(): void {
    this.worktreeSessionRoutes.clear();
  }

  updateDeferredToolsAllowed(sessionKey: string, allowed: boolean): boolean {
    const route = this.worktreeSessionRoutes.get(sessionKey);
    if (!route) return false;
    route.deferredToolsAllowed = allowed;
    if (route.appAdvisorRuntime?.deferredToolsRuntime) {
      route.appAdvisorRuntime.deferredToolsRuntime.allowed = allowed;
    }
    return true;
  }

  updatePluginSelections(
    sessionKey: string,
    pluginSelections: ChatTabPluginSelections,
  ): boolean {
    const route = this.worktreeSessionRoutes.get(sessionKey);
    if (!route) return false;
    route.pluginSelections = pluginSelections;
    if (route.appAdvisorRuntime?.deferredToolsRuntime) {
      route.appAdvisorRuntime.deferredToolsRuntime.pluginSelections =
        pluginSelections;
    }
    return true;
  }

  capabilityDefinitions(sessionKey: string): {
    main: readonly CanopyRouteTool[];
    ui: readonly CanopyRouteTool[];
  } {
    const route = this.worktreeSessionRoutes.get(sessionKey);
    if (!route) throw new Error('The MCP session route is unavailable.');
    return {
      main: getCanopyRouteTools(route, false),
      ui: getCanopyRouteTools(route, true),
    };
  }

  async callTool(
    route: CanopyWorktreeSessionRoute,
    call: {
      id: unknown;
      params: Record<string, unknown>;
      uiServer: boolean;
      requestContext?: CanopyMcpRequestContext;
    },
  ): Promise<Record<string, unknown>> {
    const { id, params, uiServer, requestContext } = call;
    const nonce = requestContext?.fallbackNonce ?? this.routeNonce(route);
    const effectiveSurface: CanopyInjectedToolSurface = uiServer
      ? 'native-sdk-ui'
      : getClaudeCanopyToolSurface(route);
    if (
      !uiServer &&
      typeof params.name === 'string' &&
      route.managedDelegation &&
      (route.managedDelegation.tools.some(
        (tool) => tool.name === params.name,
      ) ||
        (!route.managedDelegation.exclusive &&
          isWatchDelegatesCompatibilityName(params.name, 'claude')))
    ) {
      const result = await route.managedDelegation.invoke(
        params.name,
        params.arguments,
        {
          ...(typeof id === 'string' || typeof id === 'number'
            ? { requestId: String(id) }
            : {}),
        },
      );
      return { jsonrpc: '2.0', id, result: toMcpToolResult(result) };
    }
    if (route.managedDelegation?.exclusive)
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult({
          text: 'This tool is not available to this delegated task.',
          isError: true,
        }),
      };
    if (
      params.name === REPORT_STRUCTURED_RESULT_TOOL_NAME &&
      route.onReportStructuredResult
    ) {
      const result = route.onReportStructuredResult(params.arguments ?? {});
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult(reportStructuredResultReply(result)),
      };
    }
    if (route.assistantMode === 'app-advisor') {
      const canonicalKey = getClaudeTerminalAppAdvisorToolKey(params.name);
      if (!canonicalKey) {
        return jsonRpcError(id, -32602, 'Unknown Orchestrator MCP tool');
      }
      const allowedOnSurface = uiServer
        ? canonicalKey === 'ask_user_question'
        : canonicalKey !== 'ask_user_question';
      if (!allowedOnSurface) {
        return jsonRpcError(id, -32602, 'Unknown Orchestrator MCP tool');
      }
      if (!route.appAdvisorRuntime) {
        return jsonRpcError(id, -32603, 'Orchestrator runtime unavailable');
      }
      const isLedgerCall = isAppAdvisorLedgerToolKey(canonicalKey);
      if (isLedgerCall && route.ledgerTools === undefined) {
        return {
          jsonrpc: '2.0',
          id,
          result: toMcpToolResult(ledgerUnavailableResult('no_ledger_scope')),
        };
      }
      const isBotChatCall = isAppAdvisorBotChatToolKey(canonicalKey);
      if (isBotChatCall && route.appAdvisorMemoryTools === undefined) {
        return jsonRpcError(id, -32602, 'Unknown Orchestrator MCP tool');
      }
      const isDecisionCall = isAppAdvisorDecisionToolKey(canonicalKey);
      if (isDecisionCall && route.appAdvisorDecisionTool !== true) {
        return jsonRpcError(id, -32602, 'Unknown Orchestrator MCP tool');
      }
      const isWorkCall = isAppAdvisorWorkToolKey(canonicalKey);
      if (isWorkCall && route.appAdvisorWorkTools !== true) {
        return jsonRpcError(id, -32602, 'Unknown Orchestrator MCP tool');
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        if (
          route.authorizeToolCall &&
          !(await route.authorizeToolCall(
            canonicalKey,
            args,
            typeof id === 'string' || typeof id === 'number'
              ? { requestId: String(id) }
              : undefined,
          ))
        ) {
          return {
            jsonrpc: '2.0',
            id,
            result: toMcpToolResult({
              text: `${APP_ADVISOR_TOOL_REGISTRY[canonicalKey].displayName} was denied.`,
              isError: true,
            }),
          };
        }
        const action = isRecord(args.action) ? args.action : undefined;
        const isBaseBranchDispatch =
          canonicalKey === 'dispatch_action' &&
          action?.type === 'worktree.set_base_branch';
        const toolContext: AppAdvisorToolContext = {
          ...(!isBaseBranchDispatch &&
          (typeof id === 'string' || typeof id === 'number')
            ? {
                toolUseId: this.routeToolUseId(route, id, params._meta, nonce),
              }
            : {}),
          ...(requestContext?.signal ? { signal: requestContext.signal } : {}),
          ...(route.interfaceTools
            ? { interfaceTools: route.interfaceTools }
            : {}),
          ...((isLedgerCall || canonicalKey === 'run_approved_action') &&
          route.ledgerTools
            ? {
                ...this.ledgerInvocationContext(nonce, id, params._meta),
                ledgerRuntime: route.ledgerTools,
              }
            : {}),
          ...(isBotChatCall && route.appAdvisorMemoryTools
            ? {
                ...this.ledgerInvocationContext(nonce, id, params._meta),
                memoryTools: route.appAdvisorMemoryTools,
              }
            : {}),
          ...(isDecisionCall ? { decisionTool: true } : {}),
          ...(canonicalKey === 'ask_user_question' &&
          route.appAdvisorWorkTools === true
            ? { workTools: true }
            : {}),
          ...(isWorkCall
            ? {
                ...this.ledgerInvocationContext(nonce, id, params._meta),
                workTools: true,
              }
            : {}),
          ...(canonicalKey === 'run_approved_action' &&
          requestContext?.approvedRunTransportFor !== undefined
            ? {
                approvedRunTransportFor: requestContext.approvedRunTransportFor,
              }
            : {}),
          ...(canonicalKey === 'set_auto_archive'
            ? this.ledgerInvocationContext(nonce, id, params._meta)
            : {}),
          ...(canonicalKey === 'dispatch_action' &&
          (route.providerType === 'cursor' ||
            (route.providerType === 'opencode' &&
              route.supportsPreviewImages !== true))
            ? { imageBudgetBytes: VISUAL_PREVIEW_BUDGETS.acpImageBytes }
            : {}),
        };
        const result = await executeAppAdvisorTool(
          canonicalKey,
          args,
          route.appAdvisorRuntime,
          Object.keys(toolContext).length > 0 ? toolContext : undefined,
        );
        return {
          jsonrpc: '2.0',
          id,
          result: toMcpToolResult(result),
        };
      } catch (error) {
        return jsonRpcInternalError(id, error);
      }
    }
    if (route.assistantMode === 'pipeline-editor') {
      const canonicalKey = getClaudeTerminalPipelineEditorToolKey(params.name);
      if (!canonicalKey) {
        return jsonRpcError(id, -32602, 'Unknown Pipeline Editor MCP tool');
      }
      const allowedOnSurface = uiServer
        ? canonicalKey === 'ask_user_question'
        : canonicalKey !== 'ask_user_question';
      if (!allowedOnSurface) {
        return jsonRpcError(id, -32602, 'Unknown Pipeline Editor MCP tool');
      }
      if (!route.pipelineEditorRuntime) {
        return jsonRpcError(id, -32603, 'Pipeline Editor runtime unavailable');
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      if (
        (route.providerType === 'cursor' && !route.authorizeToolCall) ||
        (route.authorizeToolCall &&
          !(await route.authorizeToolCall(
            canonicalKey,
            args,
            typeof id === 'string' || typeof id === 'number'
              ? { requestId: String(id) }
              : undefined,
          )))
      )
        return {
          jsonrpc: '2.0',
          id,
          result: toMcpToolResult({
            text: 'This Pipeline Assistant tool was denied.',
            isError: true,
          }),
        };
      try {
        const result = await executePipelineEditorTool(
          canonicalKey,
          args,
          route.pipelineEditorRuntime,
          {
            ...(typeof id === 'string' || typeof id === 'number'
              ? {
                  toolUseId: this.routeToolUseId(
                    route,
                    id,
                    params._meta,
                    nonce,
                  ),
                }
              : {}),
            ...(requestContext?.signal
              ? { signal: requestContext.signal }
              : {}),
          },
        );
        return {
          jsonrpc: '2.0',
          id,
          result: toMcpToolResult(result),
        };
      } catch (error) {
        return jsonRpcInternalError(id, error);
      }
    }
    const canonicalKey = getClaudeCanopyToolKey(params.name, effectiveSurface);
    if (!canonicalKey) {
      return jsonRpcError(id, -32602, `Unknown ${BRAND.displayName} MCP tool`);
    }
    if (
      isAgentSecretInjectedToolKey(canonicalKey) &&
      (route.secretRequests !== true ||
        (canonicalKey === 'run_with_secrets' && !isRunWithSecretsSupported()))
    ) {
      return jsonRpcError(id, -32602, `Unknown ${BRAND.displayName} MCP tool`);
    }
    if (
      (canonicalKey === 'show_visual' || canonicalKey === 'preview_visual') &&
      !chatVisualsEligible({
        providerType: route.providerType,
        surface: effectiveSurface,
        assistantMode: route.assistantMode,
        key: canonicalKey,
      })
    ) {
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult({
          text: `${canonicalKey === 'preview_visual' ? 'PreviewVisual' : 'ShowVisual'} isn't available in this chat.`,
          isError: true,
        }),
      };
    }
    if (
      getClaudeCanopyToolSurface(route) === 'claude-worker' &&
      !isClaudeWorkerToolExposed(
        canonicalKey,
        route.workerMemoryToolExposure ?? 'none',
        route.ledgerTools !== undefined,
        route.pipelineAgentActions !== undefined,
      )
    ) {
      return jsonRpcError(id, -32602, `Unknown ${BRAND.displayName} MCP tool`);
    }
    if (
      route.codeGraphToolsAdvertised === false &&
      isCodeGraphInjectedToolKey(canonicalKey)
    ) {
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult({
          text: CODE_GRAPH_UNAVAILABLE_MESSAGE,
          isError: true,
        }),
      };
    }
    if (
      route.ledgerTools === undefined &&
      isLedgerInjectedToolKey(canonicalKey)
    ) {
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult(ledgerUnavailableResult('no_ledger_scope')),
      };
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    try {
      if (
        route.authorizeToolCall &&
        !(await route.authorizeToolCall(
          canonicalKey,
          args,
          typeof id === 'string' || typeof id === 'number'
            ? { requestId: String(id) }
            : undefined,
        ))
      )
        return {
          jsonrpc: '2.0',
          id,
          result: toMcpToolResult({
            text: `${CANOPY_INJECTED_TOOL_REGISTRY[canonicalKey].displayName} was denied.`,
            isError: true,
          }),
        };
      const keyedByToolCall =
        canonicalKey === 'dispatch_action' &&
        isRecord(args.action) &&
        typeof args.action.type === 'string' &&
        KEYED_BY_TOOL_CALL.has(args.action.type);
      const toolCallOptions: CanopyInjectedToolContext = {
        ...(canonicalKey !== 'ask_user_question' &&
        !isAgentSecretInjectedToolKey(canonicalKey) &&
        canonicalKey !== 'set_base_branch' &&
        (typeof id === 'string' || typeof id === 'number')
          ? {
              toolUseId:
                keyedByToolCall ||
                canonicalKey === 'schedule_wakeup' ||
                canonicalKey === 'watch_command'
                  ? this.assistantToolUseId(nonce, id, params._meta)
                  : this.routeToolUseId(route, id, params._meta, nonce),
              ...(keyedByToolCall && getClaudeToolUseId(params._meta)
                ? { toolUseIdStable: true }
                : {}),
            }
          : {}),
        ...(requestContext?.signal ? { signal: requestContext.signal } : {}),
        ...(canonicalKey === 'preview_visual'
          ? {
              imageBudgetBytes:
                route.providerType === 'cursor' ||
                (route.providerType === 'opencode' &&
                  route.supportsPreviewImages !== true)
                  ? VISUAL_PREVIEW_BUDGETS.acpImageBytes
                  : VISUAL_PREVIEW_BUDGETS.claudeImageBytes,
            }
          : {}),
        ...(isInvocationKeyedInjectedToolKey(canonicalKey)
          ? this.ledgerInvocationContext(nonce, id, params._meta)
          : {}),
      };
      const result = await executeCanopyInjectedTool(
        canonicalKey,
        args,
        this.createToolRuntime(
          route,
          canonicalKey,
          effectiveSurface,
          requestContext,
        ),
        Object.keys(toolCallOptions).length > 0 ? toolCallOptions : undefined,
      );
      return {
        jsonrpc: '2.0',
        id,
        result: toMcpToolResult(result),
      };
    } catch (error) {
      return jsonRpcInternalError(id, error);
    }
  }

  private createToolRuntime(
    route: CanopyWorktreeSessionRoute,
    canonicalKey: CanopyInjectedToolKey,
    surface: CanopyInjectedToolSurface,
    requestContext?: CanopyMcpRequestContext,
  ): CanopyInjectedToolRuntime {
    const askUserAllowed =
      CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[surface].includes(
        'ask_user_question',
      );
    const interfacePort = this.options.interfaceRequests.interfacePort;
    return {
      ...(route.cwd &&
      chatVisualsEligible({
        providerType: route.providerType,
        surface,
        assistantMode: route.assistantMode,
      })
        ? {
            showVisual: createShowVisualHost({
              projectId: route.projectId,
              worktreeId: route.worktreeId,
              chatId: route.chatId,
              cwd: route.cwd,
            }),
          }
        : {}),
      deferredToolsRuntime: {
        scope: {
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          chatId: route.chatId,
        },
        providerType: route.providerType ?? 'claude',
        interfaceMode:
          surface === 'claude-code-terminal' ? 'claude-code' : 'canopy',
        assistantMode: route.assistantMode,
        pluginSelections: route.pluginSelections,
        allowed: route.deferredToolsAllowed !== false,
      },
      ...(route.secretRequests === true && askUserAllowed
        ? {
            requestSecrets: (input, options) =>
              interfacePort.broker.requestSecrets(
                {
                  scope: {
                    projectId: route.projectId,
                    worktreeId: route.worktreeId,
                    chatId: route.chatId,
                  },
                  sessionKey: route.sessionKey,
                  providerType: route.providerType ?? 'claude',
                  getApprovalMode: route.getApprovalMode ?? (() => 'ask'),
                  ...(route.model ? { model: route.model } : {}),
                  ...(route.onAwaitingUser
                    ? { onAwaitingUser: route.onAwaitingUser }
                    : {}),
                  ...(requestContext?.onAskUserRequestCreated
                    ? {
                        onRequestCreated:
                          requestContext.onAskUserRequestCreated,
                      }
                    : {}),
                },
                input,
                options,
              ),
          }
        : {}),
      ...(route.secretRequests === true && route.cwd
        ? agentSecretUseTools({
            scope: {
              projectId: route.projectId,
              worktreeId: route.worktreeId,
              chatId: route.chatId,
            },
            root: route.cwd,
            agentName: secretToolAgentName(route.providerType ?? 'claude'),
          })
        : {}),
      requestUserAnswers: (
        questions,
        options,
      ): Promise<McpQuestionAnswer[]> => {
        if (!askUserAllowed) {
          return Promise.reject(
            new Error(
              'AskUserQuestion is not available in Claude Code terminal mode.',
            ),
          );
        }
        return this.options.interfaceRequests.requestUserAnswers({
          sessionKey: route.sessionKey,
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          chatId: route.chatId,
          questions,
          ...(options?.toolUseId ? { toolUseId: options.toolUseId } : {}),
          providerType: 'claude',
          askUserTimeoutMs: ASK_USER_TIMEOUT_MS,
          ...(route.model ? { model: route.model } : {}),
          ...(route.onAwaitingUser
            ? { onAwaitingUser: route.onAwaitingUser }
            : {}),
          ...(requestContext?.onAskUserRequestCreated
            ? { onRequestCreated: requestContext.onAskUserRequestCreated }
            : {}),
        });
      },
      loadScriptOutput: (request) =>
        loadWorktreeScriptOutput({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          scriptId: request.scriptId,
          repo: request.repo,
          maxLines: request.maxLines,
        }),
      loadGitPreferences,
      saveLocalMemory: (request) =>
        saveLocalMemory({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          chatId: route.chatId,
          sessionId: route.sdkSessionId,
          provider: route.providerType ?? 'claude',
          ...request,
        }),
      searchChats: (request) =>
        searchChats({
          ...request,
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          chatId: route.chatId,
        }),
      readChatExcerpt: (request) =>
        readChatExcerpt({
          ...request,
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          chatId: route.chatId,
        }),
      searchLocalMemory: (request) =>
        searchLocalMemory({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          ...request,
        }),
      readLocalMemory: (request) =>
        readLocalMemory({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          ...request,
        }),
      loadPipelineYaml: (request) =>
        loadWorktreePipelineYaml({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          ...request,
        }),
      ...(hasInterfaceTool(route.interfaceTools, 'ui.show_files')
        ? {
            showFiles: (files) =>
              this.options.interfaceRequests.showFiles(
                {
                  files,
                  target: {
                    projectId: route.projectId,
                    worktreeId: route.worktreeId,
                  },
                  origin: {
                    projectId: route.projectId,
                    worktreeId: route.worktreeId,
                    chatTabId: route.chatId,
                  },
                  cwd:
                    route.cwd ??
                    resolveWorktreeCwd(route.projectId, route.worktreeId),
                },
                requestContext?.signal
                  ? { signal: requestContext.signal }
                  : undefined,
              ),
          }
        : {}),
      getFileComments: ({ threadId }) =>
        getFileCommentsInSession({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          ...(threadId !== undefined ? { threadId } : {}),
        }),
      respondToFileComment: ({ threadId, body, resolve }) =>
        respondToFileCommentInSession({
          projectId: route.projectId,
          worktreeId: route.worktreeId,
          threadId,
          body,
          resolve,
        }),
      ...(route.pipelineAgentActions &&
      isPipelineAgentActionToolKey(canonicalKey)
        ? {
            worktreeActionRuntime: pipelineAgentActionRuntime({
              projectId: route.projectId,
              worktreeId: route.worktreeId,
              chatId: pipelineAgentActionChatId(
                route.pipelineAgentActions.executionId,
              ),
              cwd:
                route.cwd ??
                resolveWorktreeCwd(route.projectId, route.worktreeId),
              executionId: route.pipelineAgentActions.executionId,
              reviewSecretValues:
                route.pipelineAgentActions.reviewSecretValues(),
              ...(requestContext?.signal
                ? { signal: requestContext.signal }
                : {}),
            }),
          }
        : canonicalKey === 'dispatch_action' ||
            canonicalKey === 'search_actions' ||
            canonicalKey === 'watch_github_items' ||
            canonicalKey === 'watch_command' ||
            canonicalKey === 'set_base_branch' ||
            canonicalKey === 'start_forked_agent' ||
            canonicalKey === 'start_branched_agent'
          ? {
              worktreeActionRuntime: interfacePort.worktreeActionRuntime({
                ...(route.turnSignal && requestContext?.signal
                  ? { signal: requestContext.signal }
                  : {}),
                projectId: route.projectId,
                worktreeId: route.worktreeId,
                chatId: route.chatId,
                cwd:
                  route.cwd ??
                  resolveWorktreeCwd(route.projectId, route.worktreeId),
                ...(route.repoId ? { repoId: route.repoId } : {}),
                ...(route.automationRun
                  ? { automationRun: route.automationRun }
                  : {}),
                ...(isCoworkWorkspace(route.projectId)
                  ? { executionScope: 'directory' as const }
                  : {}),
              }),
            }
          : {}),
      ...(!(
        route.pipelineAgentActions && isPipelineAgentActionToolKey(canonicalKey)
      ) &&
      (canonicalKey === 'search_watchers' ||
        canonicalKey === 'get_script_output' ||
        canonicalKey === 'watch_command' ||
        canonicalKey === 'schedule_wakeup' ||
        canonicalKey === 'setup_watchers' ||
        canonicalKey === 'delete_watchers' ||
        canonicalKey === 'watch_github_items' ||
        canonicalKey === 'dispatch_action' ||
        canonicalKey === 'set_auto_archive' ||
        canonicalKey === 'set_work_entry_auto_delete')
        ? {
            worktreeWatcherRuntime: {
              projectId: route.projectId,
              worktreeId: route.worktreeId,
              chatId: route.chatId,
              chatTurn: route.chatTurn,
            },
          }
        : {}),
      botModeChat: {
        projectId: route.projectId,
        worktreeId: route.worktreeId,
        chatId: route.chatId,
        chatTurn: route.chatTurn,
      },
      ...(isCodeGraphInjectedToolKey(canonicalKey)
        ? {
            codeGraphRuntime: {
              projectId: route.projectId,
              worktreeId: route.worktreeId,
            },
          }
        : {}),
      ...(route.ledgerTools && isLedgerInjectedToolKey(canonicalKey)
        ? { ledgerRuntime: route.ledgerTools }
        : {}),
      ...(route.autoArchiveAvailable
        ? {
            autoArchiveChat: {
              projectId: route.projectId,
              worktreeId: route.worktreeId,
              chatId: route.chatId,
            },
          }
        : {}),
    };
  }
}
