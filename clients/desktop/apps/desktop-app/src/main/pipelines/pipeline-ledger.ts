import { randomBytes, randomUUID } from 'node:crypto';
import type { WorkerPipelineOwnerLedgerOperation } from '@canopy/protocol/canopy-core';
import { BRAND } from '@canopy/brand/current';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { CANOPY_MCP_TOOL_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type { ApprovalRule } from '@canopy/execution-engine/types/approvals';
import type { CodexHostToolPolicy } from '@canopy/execution-engine/node/codex-runtime/thread-handle';
import type { DynamicToolSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolSpec';
import type {
  PipelineLedgerAttempt,
  PipelineLedgerAttemptOutcome,
  PipelineLedgerAttemptRequest,
  PipelineLedgerPort,
  PipelineLedgerSubprocessTools,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { ledgerToolApprovalTarget } from '@canopy/execution-engine/node/ledger-tools/headless-approval';
import { ledgerCodexToolPolicy } from '@canopy/execution-engine/node/ledger-tools/codex';
import {
  createApprovalSession,
  type ApprovalSessionHandle,
} from '../approvals/approval-service';
import {
  DESKTOP_LEDGER_TOOLS_HOST,
  openLedgerPipelineAgentTools,
  type LedgerToolKey,
  type LedgerToolsHost,
  type LedgerToolsRuntime,
} from '../canopy-tools/ledger-tools-runtime';
import {
  findDesktopGlobalLedgerScope,
  resolveDesktopGlobalLedgerScope,
} from '../ledger/core-ledger-adapter';
import {
  getLedgerPipelineAgentOwners,
  retireLedgerPipelineExecution,
} from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import { notifyLedgerSessionEnded } from '../ledger/session-end-sweep-ports';
import {
  getMcpHttpProxyService,
  type CanopyWorktreeSessionRoute,
} from '../mcp/http-proxy-service';
import {
  executeCanopyInjectedTool,
  type CanopyInjectedToolRuntime,
  type CanopyInjectedToolTextResult,
} from '../canopy-tools/core';
import {
  PIPELINE_AGENT_ACTION_TOOL_KEYS,
  isPipelineAgentActionToolKey,
  pipelineAgentActionApprovalRules,
  pipelineAgentActionApprovalTarget,
  pipelineAgentActionChatId,
  pipelineAgentActionClaudeToolNames,
  pipelineAgentActionRuntime,
  pipelineAgentActionToolDefinitions,
  type PipelineAgentActionProvider,
  type PipelineAgentActionToolDefinition,
  type PipelineAgentActionToolKey,
} from '../canopy-tools/pipeline-agent-actions';
import { pipelineAgentActionCodexPolicy } from './pipeline-agent-action-codex-tools';

const LEDGER_TOOL_KEYS: readonly LedgerToolKey[] = [
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
];

export interface PipelineLedgerAttemptTools extends LedgerToolsRuntime {
  systemPrompt(): string;
  operatePipeline(
    operation: WorkerPipelineOwnerLedgerOperation,
    params: unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
}

const PIPELINE_LEDGER_TOOLS_HOST: LedgerToolsHost = {
  ...DESKTOP_LEDGER_TOOLS_HOST,
  containerCreatedAt: async (container): Promise<string | null> =>
    container.kind === 'global'
      ? (await resolveDesktopGlobalLedgerScope(container.owner))
          .containerCreatedAt
      : DESKTOP_LEDGER_TOOLS_HOST.containerCreatedAt(container),
  findContainerCreatedAt: async (container): Promise<string | null> =>
    container.kind === 'global'
      ? ((await findDesktopGlobalLedgerScope(container.owner))
          ?.containerCreatedAt ?? null)
      : DESKTOP_LEDGER_TOOLS_HOST.containerCreatedAt(container),
};

function attemptRouteScope(request: PipelineLedgerAttemptRequest): {
  readonly projectId: string;
  readonly worktreeId: string;
} {
  return {
    projectId: request.projectId ?? 'pipeline',
    worktreeId: request.worktreeId ?? request.executionId,
  };
}

interface OpenAttempt {
  readonly tools: PipelineLedgerAttemptTools;
  readonly request: PipelineLedgerAttemptRequest;
  readonly routes: Set<() => void>;
  readonly operationApprovals: Map<string, ApprovalSessionHandle>;
}

type PipelineLedgerProvider = 'claude' | 'codex' | 'opencode';

export function attemptAllowsAgentActions(
  request: PipelineLedgerAttemptRequest,
  provider: PipelineLedgerProvider,
): provider is PipelineAgentActionProvider {
  return (
    request.permissionPreset === 'dangerous_all' &&
    !request.launchSecrets.unread &&
    (provider === 'claude' || provider === 'codex') &&
    request.projectId !== undefined
  );
}

function attemptReviewSecretValues(
  request: PipelineLedgerAttemptRequest,
): readonly string[] {
  return [...request.secretValues, ...request.launchSecrets.values];
}

export interface PipelineAgentActionTools {
  readonly provider: PipelineAgentActionProvider;
  readonly definitions: readonly PipelineAgentActionToolDefinition[];
  authorize(
    key: PipelineAgentActionToolKey,
    toolUseId: string,
  ): Promise<boolean>;
  execute(
    key: string,
    args: unknown,
    context: { readonly toolUseId: string; readonly signal?: AbortSignal },
  ): Promise<CanopyInjectedToolTextResult>;
}

const unattendedAgentActionHost: Pick<
  CanopyInjectedToolRuntime,
  'requestUserAnswers' | 'loadScriptOutput'
> = {
  requestUserAnswers: () =>
    Promise.reject(new Error('No user attends this workflow step.')),
  loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
};

function openPipelineAgentActions(
  open: OpenAttempt,
  cwd: string,
  provider: PipelineLedgerProvider,
  approval: Pick<ApprovalSessionHandle, 'check'>,
): PipelineAgentActionTools | null {
  const { request } = open;
  if (
    !attemptAllowsAgentActions(request, provider) ||
    request.projectId === undefined
  )
    return null;
  const projectId = request.projectId;
  const { worktreeId } = attemptRouteScope(request);
  return {
    provider,
    definitions: pipelineAgentActionToolDefinitions(provider),
    authorize: async (key, toolUseId): Promise<boolean> => {
      const target = pipelineAgentActionApprovalTarget(provider, key);
      const outcome = await approval.check(target, {
        title: `Use ${CANOPY_INJECTED_TOOL_REGISTRY[key].displayName}?`,
        details: target,
        toolUseId,
      });
      return outcome.decision === 'allow';
    },
    execute: async (key, args, context) => {
      if (!isPipelineAgentActionToolKey(key))
        return {
          text: "This workflow step may only post a code review as the GitHub App or update its schedule's shared artifact.",
          isError: true,
        };
      return executeCanopyInjectedTool(
        key,
        args,
        {
          ...unattendedAgentActionHost,
          worktreeActionRuntime: pipelineAgentActionRuntime({
            projectId,
            worktreeId,
            chatId: pipelineAgentActionChatId(request.executionId),
            cwd,
            executionId: request.executionId,
            reviewSecretValues: attemptReviewSecretValues(request),
            ...(context.signal ? { signal: context.signal } : {}),
          }),
        },
        {
          toolUseId: context.toolUseId,
          ...(context.signal ? { signal: context.signal } : {}),
        },
      );
    },
  };
}

export function openPipelineAgentActionsForAttempt(
  attemptKey: string,
  cwd: string,
): PipelineAgentActionTools | null {
  const open = openAttempts.get(attemptKey);
  if (open === undefined) return null;
  if (!attemptAllowsAgentActions(open.request, open.request.harness))
    return null;
  let approval = open.operationApprovals.get(cwd);
  if (approval === undefined) {
    approval = createPipelineLedgerApprovalSession(
      attemptKey,
      open.request,
      cwd,
      open.request.harness,
    );
    open.operationApprovals.set(cwd, approval);
  }
  return openPipelineAgentActions(open, cwd, open.request.harness, approval);
}

export function isPipelineLedgerAttemptOpen(attemptKey: string): boolean {
  return openAttempts.has(attemptKey);
}

const openAttempts = new Map<string, OpenAttempt>();

function pipelineAgentDisplayName(
  request: PipelineLedgerAttemptRequest,
): string {
  const name = request.pipelineName?.trim()
    ? `${request.stepName} · ${request.pipelineName.trim()}`
    : request.stepName;
  return request.attempt > 1 ? `${name} (attempt ${request.attempt})` : name;
}

export async function operatePipelineLedgerAttempt(
  attemptKey: string,
  cwd: string,
  operation: WorkerPipelineOwnerLedgerOperation,
  params: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const open = openAttempts.get(attemptKey);
  if (open === undefined) throw new Error('This Ledger attempt is not open.');
  const key =
    operation === 'core.ledger.entry.add'
      ? 'add_ledger_entry'
      : operation === 'core.ledger.entry.update'
        ? 'update_ledger_entry'
        : 'search_ledger_entries';
  let approval = open.operationApprovals.get(cwd);
  if (approval === undefined) {
    approval = createPipelineLedgerApprovalSession(
      attemptKey,
      open.request,
      cwd,
      open.request.harness,
    );
    open.operationApprovals.set(cwd, approval);
  }
  const target = ledgerToolApprovalTarget(open.request.harness, key);
  const outcome = await approval.check(target, {
    title: `Use ${CANOPY_INJECTED_TOOL_REGISTRY[key].displayName}?`,
    details: target,
    toolUseId: `pipeline-ledger-operation-${randomUUID()}`,
  });
  if (
    outcome.decision !== 'allow' ||
    signal.aborted ||
    openAttempts.get(attemptKey) !== open
  )
    throw new Error('This workflow step may not use this tool.');
  return open.tools.operatePipeline(operation, params, signal);
}

export function pipelineLedgerClaudeToolNames(): string[] {
  return LEDGER_TOOL_KEYS.map(
    (key) => CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName,
  );
}

export function pipelineLedgerCodexTools(
  tools: LedgerToolsRuntime,
  approval: Pick<ApprovalSessionHandle, 'check'>,
): ReturnType<typeof ledgerCodexToolPolicy> {
  return ledgerCodexToolPolicy(tools, async (call): Promise<boolean> => {
    const outcome = await approval.check(
      { kind: 'tool', toolName: call.tool },
      {
        title: `Use ${call.tool}?`,
        details: { kind: 'tool', toolName: call.tool },
        toolUseId: `codex-${call.callId}`,
      },
    );
    return outcome.decision === 'allow';
  });
}

export interface PipelineLedgerCodexTools {
  readonly instructions: string;
  readonly specs: DynamicToolSpec[];
  readonly policy: (threadId: string) => CodexHostToolPolicy;
  dispose(): void;
}

function createPipelineLedgerApprovalSession(
  attemptKey: string,
  request: PipelineLedgerAttemptRequest,
  cwd: string,
  provider: PipelineLedgerProvider,
): ApprovalSessionHandle {
  const createdAt = new Date().toISOString();
  const route = attemptRouteScope(request);
  return createApprovalSession({
    sessionKey: `pipeline-ledger-${provider}-${attemptKey}`,
    projectId: route.projectId,
    worktreeId: route.worktreeId,
    chatId: `pipeline:${request.executionId}`,
    chatTurn: false,
    provider,
    workspaceRoot: cwd,
    mode: request.permissionPreset === 'dangerous_all' ? 'full-access' : 'auto',
    sessionRules: [
      ...LEDGER_TOOL_KEYS.map((key): ApprovalRule => ({
        id: randomUUID(),
        behavior: 'allow',
        target: ledgerToolApprovalTarget(provider, key),
        createdAt,
        origin: 'settings',
      })),
      ...(attemptAllowsAgentActions(request, provider)
        ? pipelineAgentActionApprovalRules(provider)
        : []),
    ],
    getWindow: () => null,
    trackChatTurn: false,
  });
}

function pipelineLedgerSubprocessGate(
  approval: Pick<ApprovalSessionHandle, 'check'>,
  allowedKeys: readonly (LedgerToolKey | PipelineAgentActionToolKey)[],
): NonNullable<CanopyWorktreeSessionRoute['authorizeToolCall']> {
  return async (key, _args, context): Promise<boolean> => {
    const allowedKey = allowedKeys.find((candidate) => candidate === key);
    if (allowedKey === undefined) return false;
    const tool = CANOPY_INJECTED_TOOL_REGISTRY[allowedKey].displayName;
    const target = {
      kind: 'mcp',
      server: BRAND.tools.namespace,
      tool,
    } as const;
    const outcome = await approval.check(target, {
      title: `Use ${tool}?`,
      details: target,
      toolUseId: `pipeline-ledger-${context?.requestId ?? randomUUID()}`,
    });
    return outcome.decision === 'allow';
  };
}

export function openPipelineLedgerCodexTools(
  attemptKey: string | undefined,
  cwd: string,
): PipelineLedgerCodexTools | undefined {
  const open =
    attemptKey === undefined ? undefined : openAttempts.get(attemptKey);
  if (attemptKey === undefined || open === undefined) return undefined;
  const approval = createPipelineLedgerApprovalSession(
    attemptKey,
    open.request,
    cwd,
    'codex',
  );
  const ledger = pipelineLedgerCodexTools(open.tools, approval);
  const actions = openPipelineAgentActions(open, cwd, 'codex', approval);
  const merged =
    actions === null
      ? ledger
      : pipelineAgentActionCodexPolicy(ledger, actions, () =>
          openAttempts.has(attemptKey),
        );
  return {
    instructions: open.tools.systemPrompt(),
    specs: merged.specs,
    policy: merged.policy,
    dispose: (): void => approval.dispose(),
  };
}

export interface PipelineLedgerOpenCodeTools {
  readonly instructions: string;
  readonly server: {
    readonly name: string;
    readonly url: string;
    readonly authToken: string;
  };
  dispose(): void;
}

export async function openPipelineLedgerOpenCodeTools(
  attemptKey: string | undefined,
  cwd: string,
): Promise<PipelineLedgerOpenCodeTools | undefined> {
  const open =
    attemptKey === undefined ? undefined : openAttempts.get(attemptKey);
  if (attemptKey === undefined || open === undefined) return undefined;
  const { request } = open;
  const proxy = getMcpHttpProxyService();
  const sessionKey = `pipeline-ledger-opencode-${attemptKey}-${randomUUID()}`;
  const authToken = randomBytes(32).toString('base64url');
  const approval = createPipelineLedgerApprovalSession(
    attemptKey,
    request,
    cwd,
    'opencode',
  );
  const route = attemptRouteScope(request);
  let live = true;
  const dispose = (): void => {
    if (!live) return;
    live = false;
    open.routes.delete(dispose);
    proxy.unregisterCanopyWorktreeSessionRoute(sessionKey);
    approval.dispose();
  };
  try {
    await proxy.registerCanopyWorktreeSessionRoute({
      sessionKey,
      projectId: route.projectId,
      worktreeId: route.worktreeId,
      chatId: `pipeline:${request.executionId}`,
      chatTurn: false,
      toolSurface: 'claude-worker',
      providerType: 'opencode',
      sdkSessionId: sessionKey,
      authToken,
      createdAt: Date.now(),
      hookHandler: () => undefined,
      ledgerTools: open.tools,
      authorizeToolCall: pipelineLedgerSubprocessGate(
        approval,
        LEDGER_TOOL_KEYS,
      ),
    });
  } catch (error) {
    approval.dispose();
    throw error;
  }
  if (!openAttempts.has(attemptKey)) {
    dispose();
    return undefined;
  }
  open.routes.add(dispose);
  return {
    instructions: open.tools.systemPrompt(),
    server: {
      name: BRAND.tools.namespace,
      url: proxy.getCanopyWorktreeMcpUrl(sessionKey),
      authToken,
    },
    dispose,
  };
}

async function openAttempt(
  request: PipelineLedgerAttemptRequest,
): Promise<PipelineLedgerAttempt | null> {
  let live = true;
  const agentSessionId = request.resumedAgentSessionId ?? randomUUID();
  const displayName = pipelineAgentDisplayName(request);
  const { target } = request;
  const route = attemptRouteScope(request);
  const tools = await openLedgerPipelineAgentTools({
    target: {
      ...(target.kind === 'task'
        ? { projectId: target.projectId, worktreeId: target.worktreeId }
        : route),
      chatId: `pipeline:${request.executionId}`,
    },
    ...(target.kind === 'global' ? { globalOwner: target.owner } : {}),
    host: PIPELINE_LEDGER_TOOLS_HOST,
    harness: request.harness,
    readSettings: () => ({
      model: request.model ?? null,
      thinkingEffort: request.thinkingEffort ?? null,
      planMode: request.permissionPreset === 'plan',
      mode: request.permissionPreset,
    }),
    pipelineAgent: {
      executionId: request.executionId,
      physicalJobId: request.physicalJobId,
      logicalJobId: request.logicalJobId,
      stepId: request.stepId,
      attempt: request.attempt,
      iteration: request.iteration,
      agentSessionId,
      ...(request.predecessorAgentSessionId === undefined
        ? {}
        : { predecessorAgentSessionId: request.predecessorAgentSessionId }),
      ...(request.checkpointId === undefined
        ? {}
        : { checkpointId: request.checkpointId }),
      displayName,
      get secretValues(): readonly string[] {
        return attemptReviewSecretValues(request);
      },
      isLive: () => live,
    },
  });
  if (tools === null) return null;
  const owners = getLedgerPipelineAgentOwners();
  owners.noteRunning(agentSessionId);
  const attemptKey = randomUUID();
  const open: OpenAttempt = {
    tools,
    request,
    routes: new Set(),
    operationApprovals: new Map(),
  };
  openAttempts.set(attemptKey, open);
  let routeKey: string | undefined;
  let routeApproval: ApprovalSessionHandle | undefined;
  let subprocessTools: Promise<PipelineLedgerSubprocessTools> | undefined;

  const registerSubprocessRoute = async (
    cwd: string,
  ): Promise<PipelineLedgerSubprocessTools> => {
    const proxy = getMcpHttpProxyService();
    const sessionKey = `pipeline-ledger-${attemptKey}`;
    const authToken = randomBytes(32).toString('base64url');
    const approval = createPipelineLedgerApprovalSession(
      attemptKey,
      request,
      cwd,
      'claude',
    );
    routeApproval = approval;
    const agentActions = attemptAllowsAgentActions(request, 'claude');
    await proxy.registerCanopyWorktreeSessionRoute({
      sessionKey,
      projectId: route.projectId,
      worktreeId: route.worktreeId,
      chatId: `pipeline:${request.executionId}`,
      chatTurn: false,
      toolSurface: 'claude-worker',
      sdkSessionId: agentSessionId,
      authToken,
      createdAt: Date.now(),
      hookHandler: () => undefined,
      ledgerTools: tools,
      ...(agentActions
        ? {
            pipelineAgentActions: {
              executionId: request.executionId,
              reviewSecretValues: (): readonly string[] =>
                attemptReviewSecretValues(request),
            },
            cwd,
          }
        : {}),
      authorizeToolCall: pipelineLedgerSubprocessGate(approval, [
        ...LEDGER_TOOL_KEYS,
        ...(agentActions ? PIPELINE_AGENT_ACTION_TOOL_KEYS : []),
      ]),
    });
    if (!live) {
      proxy.unregisterCanopyWorktreeSessionRoute(sessionKey);
      throw new Error('The pipeline agent attempt has ended.');
    }
    routeKey = sessionKey;
    return {
      mcpServers: {
        [BRAND.tools.namespace]: {
          type: 'http',
          url: proxy.getCanopyWorktreeMcpUrl(sessionKey),
          headers: { Authorization: `Bearer ${authToken}` },
          alwaysLoad: true,
          ...(agentActions ? { timeout: CANOPY_MCP_TOOL_TIMEOUT_MS } : {}),
        },
      },
      allowedTools: [
        ...pipelineLedgerClaudeToolNames(),
        ...(agentActions ? pipelineAgentActionClaudeToolNames() : []),
      ],
      secretValues: [authToken],
    };
  };

  return {
    attemptKey,
    agentSessionId,
    instructions: tools.systemPrompt(),
    openSubprocessTools: (
      cwd: string,
    ): Promise<PipelineLedgerSubprocessTools> => {
      if (!live) {
        return Promise.reject(
          new Error('The pipeline agent attempt has ended.'),
        );
      }
      subprocessTools ??= registerSubprocessRoute(cwd);
      return subprocessTools;
    },
    close: (outcome: PipelineLedgerAttemptOutcome): void => {
      if (!live) return;
      live = false;
      openAttempts.delete(attemptKey);
      tools.dispose();
      if (routeKey !== undefined) {
        getMcpHttpProxyService().unregisterCanopyWorktreeSessionRoute(routeKey);
      }
      routeApproval?.dispose();
      for (const approval of open.operationApprovals.values())
        approval.dispose();
      open.operationApprovals.clear();
      for (const release of Array.from(open.routes)) release();
      if (outcome.kind === 'paused') {
        owners.notePaused({
          agentSessionId,
          displayName,
          executionId: request.executionId,
          jobId: request.physicalJobId,
          stepId: request.stepId,
          attempt: request.attempt,
          container: tools.scope.container,
          containerCreatedAt: tools.scope.containerCreatedAt,
          checkpointId: outcome.checkpointId,
          pausedAt: outcome.pausedAt,
        });
      } else if (
        request.projectId !== undefined &&
        request.worktreeId !== undefined
      ) {
        try {
          void notifyLedgerSessionEnded({
            target: {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
            },
            actor: { kind: 'pipeline_agent', originKey: agentSessionId },
            recipient: { kind: 'user' },
            reason: 'pipeline_step_finished',
            transitionKey: `pipeline:${request.executionId}:${request.physicalJobId}:${request.stepId}:${request.attempt}`,
            transitionAt: new Date().toISOString(),
          }).catch((): void => undefined);
        } catch {}
      }
    },
  };
}

export async function openDisplacedPipelineAgentActionRoute(request: {
  readonly executionId: string;
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly reviewSecretValues: () => readonly string[];
}): Promise<PipelineLedgerSubprocessTools & { readonly close: () => void }> {
  const proxy = getMcpHttpProxyService();
  const routeKey = randomUUID();
  const sessionKey = `pipeline-agent-actions-${routeKey}`;
  const authToken = randomBytes(32).toString('base64url');
  const worktreeId = request.worktreeId ?? request.executionId;
  const chatId = `pipeline:${request.executionId}`;
  const approval = createApprovalSession({
    sessionKey,
    projectId: request.projectId,
    worktreeId,
    chatId,
    chatTurn: false,
    provider: 'claude',
    workspaceRoot: request.cwd,
    mode: 'full-access',
    sessionRules: pipelineAgentActionApprovalRules('claude'),
    getWindow: () => null,
    trackChatTurn: false,
  });
  try {
    await proxy.registerCanopyWorktreeSessionRoute({
      sessionKey,
      projectId: request.projectId,
      worktreeId,
      chatId,
      chatTurn: false,
      toolSurface: 'claude-worker',
      sdkSessionId: routeKey,
      authToken,
      createdAt: Date.now(),
      hookHandler: () => undefined,
      pipelineAgentActions: {
        executionId: request.executionId,
        reviewSecretValues: request.reviewSecretValues,
      },
      cwd: request.cwd,
      authorizeToolCall: pipelineLedgerSubprocessGate(approval, [
        ...PIPELINE_AGENT_ACTION_TOOL_KEYS,
      ]),
    });
  } catch (error) {
    approval.dispose();
    throw error;
  }
  return {
    mcpServers: {
      [BRAND.tools.namespace]: {
        type: 'http',
        url: proxy.getCanopyWorktreeMcpUrl(sessionKey),
        headers: { Authorization: `Bearer ${authToken}` },
        alwaysLoad: true,
        timeout: CANOPY_MCP_TOOL_TIMEOUT_MS,
      },
    },
    allowedTools: pipelineAgentActionClaudeToolNames(),
    secretValues: [authToken],
    close: (): void => {
      proxy.unregisterCanopyWorktreeSessionRoute(sessionKey);
      approval.dispose();
    },
  };
}

export function createDesktopPipelineLedgerPort(): PipelineLedgerPort {
  return {
    openAttempt,
    noteResuming: (executionId, checkpointIds) =>
      retireLedgerPipelineExecution(executionId, checkpointIds),
  };
}
