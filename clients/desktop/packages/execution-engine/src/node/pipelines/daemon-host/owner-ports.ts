import type { PipelineOwnerSettlement } from '@canopy/core-runtime/node/pipeline';
import { PipelineCreditsRefusalError } from '@canopy/execution-engine/pipelines/credits-refusal';
import type {
  CanopyJsonValue,
  LedgerGlobalOwner,
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyJsonValueSchema,
  canopyJsonValueSchemaWithin,
  isKeepableWorkerPipelinePlan,
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
  WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES,
  WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX,
  WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX,
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
  ledgerUnavailableResult,
} from '@canopy/protocol/canopy-core';
import {
  getExecutionHarnessForModel,
  getGatewayModelEntry,
} from '@canopy/execution-engine/model-catalog';
import { CLOUD_DEFAULT_STEP_MODEL } from '@canopy/pipeline-interop/cloud-model-preflight';
import {
  isModelHarness,
  isModelHarnessSource,
} from '@canopy/execution-engine/model-harnesses';
import { isClaudeModAdmission } from '@canopy/execution-engine/types/claude-mod-admission';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  buildDisplacedClaudeLaunchEnv,
  DisplacedClaudeLaunchRefusedError,
  type DisplacedClaudeAgentActionRoute,
  type DisplacedClaudeStepLaunch,
} from '../../lib/displaced-claude-launch';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { FileSizeLimitError } from '../../lib/contained-file';
import { pipelinePluginSelectionsAddPlugins } from '../executor/step-runner';
import { CodexHttpMcpProxyService } from '../../codex-runtime/http-mcp-proxy';
import {
  resolveCodexPluginMcpServers,
  resolvePlugins,
} from '../../plugins/plugin-resolver';
import {
  DAEMON_CODEX_PLUGINS_UNAVAILABLE,
  daemonCodexLegacyMcpAuthorityIds,
  daemonCodexMcpAuthorityIds,
  daemonCodexPluginResolution,
  ownerCodexPluginResolution,
} from './codex-plugin-mcp';
import { CodexCapabilityStore } from '../../codex-runtime/capability-store';
import { createOwnerMcpCredentials } from './owner-mcp-credentials';
import type { McpCredentialRef } from '@canopy/core-runtime/node/mcp-auth';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import * as path from 'node:path';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { ledgerCodexToolPolicy } from '../../ledger-tools/codex';
import {
  AGENT_ACTION_NOT_SENT,
  agentActionLostAnswer,
  agentActionMcpTools,
  maskAgentActionReviews,
  mergeAgentActionCodexTools,
  type PipelineAgentActionToolsHandle,
} from '../../ledger-tools/agent-action-tools';
import { headlessLedgerToolAllowed } from '../../ledger-tools/headless-approval';
import {
  startLedgerToolsMcpRoute,
  type LedgerToolsMcpRoute,
} from '../../ledger-tools/mcp-route';
import {
  openRemoteLedgerTools,
  type RemoteLedgerOperate,
} from '../../ledger-tools/remote-session';
import type { LedgerChatToolsSession } from '../../ledger-tools/runtime';
import type { LedgerToolsRuntime } from '../../ledger-tools/runtime';
import type { PipelineLedgerOwnerLifetime } from './ledger-owner-lifetime';
import type {
  CodexPipelineEnvironmentProfile,
  CodexPipelinePromptPorts,
} from '../codex-pipeline-prompt';
import type {
  ExecutionRunPlanPersistence,
  ExecutionRuntime,
  PipelineLedgerAttempt,
  PipelineLedgerPort,
} from '../executor/types';
import {
  createAppTurnRunners,
  type AppTurnRunners,
  type AppTurnStep,
} from './app-turns';
import {
  PIPELINE_OWNER_DEADLINE_MS,
  type PipelineOwnerClient,
  type PipelineOwnerStep,
} from './owner-client';

export interface DaemonPipelineOwnerPorts extends Pick<
  ExecutionRuntime,
  | 'resolveModelHarnessInvocation'
  | 'resolveAiCreditsRouting'
  | 'releaseAiCreditsRouting'
  | 'isModelBlockedByOrgPolicy'
  | 'isOrgModelPolicyActive'
  | 'recordModelPolicyRefusal'
  | 'checkNativeModelGatewayRoute'
  | 'pipelineLedger'
  | 'resolveClaudeModAdmissionContext'
  | 'admitDisplacedClaudeLaunch'
  | 'resolvePipelineAgentModelAlias'
  | keyof AppTurnRunners
> {
  readonly codex: Omit<CodexPipelinePromptPorts, 'runtime'>;
}

const UNANSWERED = 'The app could not answer this workflow step.';
const toolCallJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
);
const ledgerOperationJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);

function selectionsJson(selections: unknown): CanopyJsonValue {
  const json = CanopyJsonValueSchema.safeParse(
    JSON.parse(JSON.stringify(selections)),
  ).data;
  if (json === undefined) throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
  return json;
}
const NEVER = new AbortController().signal;

function ledgerGlobalOwnerOf(
  owner: WorkerPipelineHostRequest['owner'],
): LedgerGlobalOwner | null {
  if (owner === 'personal') return { kind: 'personal' };
  if (owner?.startsWith('org:') === true)
    return { kind: 'organization', organizationId: owner.slice('org:'.length) };
  return null;
}

type Kind = WorkerPipelineOwnerResult['kind'];
type ResultOf<K extends Kind> = Extract<WorkerPipelineOwnerResult, { kind: K }>;

export function expectKind<K extends Kind>(
  settlement: PipelineOwnerSettlement,
  kind: K,
): ResultOf<K> {
  const { result } = settlement;
  if (result.status === 'failure' && result.failureReason === 'no_credits')
    throw new PipelineCreditsRefusalError(result.message, {
      billing_owner: result.outputs.billing_owner ?? '',
    });
  if (result.status === 'failure') throw new Error(result.message);
  if (result.status !== 'owner' || result.value.kind !== kind)
    throw new Error(UNANSWERED);
  const value: WorkerPipelineOwnerResult = result.value;
  if (!isKind(value, kind)) throw new Error(UNANSWERED);
  return value;
}

function isKind<K extends Kind>(
  value: WorkerPipelineOwnerResult,
  kind: K,
): value is ResultOf<K> {
  return value.kind === kind;
}

let codexMcpProxy: CodexHttpMcpProxyService | undefined;

function codexCapabilityRoot(): string {
  return path.join(getCanopyDataDir(), 'pipeline-plugins', 'codex-daemon');
}

let codexCapabilityStore: CodexCapabilityStore | undefined;
function daemonCodexCapabilityStore(): CodexCapabilityStore {
  codexCapabilityStore ??= new CodexCapabilityStore(getCanopyDataDir());
  return codexCapabilityStore;
}
function daemonCodexMcpProxy(): CodexHttpMcpProxyService {
  codexMcpProxy ??= new CodexHttpMcpProxyService();
  return codexMcpProxy;
}

export function createDaemonPipelineOwnerPorts(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
    readonly projectId?: string;
    readonly worktreeId?: string;
    readonly codexEnvironment?: CodexPipelineEnvironmentProfile;
    readonly signal?: AbortSignal;
    readonly remoteOwner?: boolean;
    readonly detachedLedger?: boolean;
    readonly ledgerOwner?: PipelineLedgerOwnerLifetime;
    readonly codexPlugins?: 'owner';
    readonly modelTurns?: boolean;
  },
): DaemonPipelineOwnerPorts {
  const step = (
    deadlineMs: number,
    at?: Partial<
      Pick<
        PipelineOwnerStep,
        'jobId' | 'stepId' | 'attempt' | 'iteration' | 'childExecutionId'
      >
    >,
  ): PipelineOwnerStep => ({
    executionId: run.executionId,
    childExecutionId: at?.childExecutionId ?? null,
    jobId: at?.jobId ?? '_run',
    stepId: at?.stepId ?? '_run',
    attempt: at?.attempt ?? 0,
    iteration: at?.iteration ?? 0,
    owner: run.owner,
    deadlineMs,
  });
  const sessionChild = (
    routeSessionId: string | undefined,
  ): { readonly childExecutionId: string } | undefined => {
    const named = /^pipeline:([^:]+):/.exec(routeSessionId ?? '')?.[1];
    return named === undefined || named === run.executionId
      ? undefined
      : { childExecutionId: named };
  };
  const executionChild = (
    executionId: string | undefined,
  ): { readonly childExecutionId: string } | undefined =>
    executionId === undefined || executionId === run.executionId
      ? undefined
      : { childExecutionId: executionId };
  const ask = (
    body: WorkerPipelineOwnerRequest,
    deadlineMs: number,
    signal: AbortSignal | undefined,
    at?: Parameters<typeof step>[1],
  ): Promise<PipelineOwnerSettlement> =>
    client.request(
      body,
      step(deadlineMs, at),
      signal && run.signal
        ? AbortSignal.any([signal, run.signal])
        : (signal ?? run.signal ?? NEVER),
    );

  const mcpBinds = new Map<string, Promise<string | null>>();
  const mcpBind = async (
    source: {
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly serverName: string;
      readonly contentHash: string;
    },
    options?: { readonly staleRef?: string },
  ): Promise<string | null> => {
    const key = JSON.stringify([
      source.marketplaceId,
      source.pluginName,
      source.serverName,
      source.contentHash,
    ]);
    const known = mcpBinds.get(key);
    if (known && options?.staleRef === undefined) return known;
    if (known && options?.staleRef !== undefined) {
      const current = await known.catch(() => null);
      const latest = mcpBinds.get(key);
      if (latest !== known && latest !== undefined) return latest;
      if (current !== null && current !== options.staleRef) return current;
    }
    const bound = ask(
      { action: 'owner.mcp.bind', ...source },
      PIPELINE_OWNER_DEADLINE_MS.short,
      undefined,
    ).then((settlement) => expectKind(settlement, 'mcp.bind').routeRef);
    mcpBinds.set(key, bound);
    bound.catch(() => {
      if (mcpBinds.get(key) === bound) mcpBinds.delete(key);
    });
    return bound;
  };
  const sessionCredentials = new Map<string, McpCredentialRef[]>();
  const mcpCredentials = createOwnerMcpCredentials({
    authorize: async (routeRef, signal) => {
      const settlement = await ask(
        { action: 'owner.mcp.authorize', routeRef },
        PIPELINE_OWNER_DEADLINE_MS.short,
        signal,
      );
      const { grantId, refused } = expectKind(settlement, 'mcp.authorize');
      const authorization = settlement.values?.mcpAuthorization?.authorization;
      return {
        grantId,
        ...(authorization !== undefined && { authorization }),
        ...(refused !== undefined && { refused }),
      };
    },
    rejected: (grantId) =>
      ask(
        { action: 'owner.mcp.rejected', grantId },
        PIPELINE_OWNER_DEADLINE_MS.short,
        undefined,
      )
        .then(() => undefined)
        .catch(() => undefined),
  });

  const release = (routeSessionId: string): Promise<void> => {
    void client
      .request(
        { action: 'owner.model.release', routeSessionId },
        step(PIPELINE_OWNER_DEADLINE_MS.short, sessionChild(routeSessionId)),
        NEVER,
      )
      .catch(() => undefined);
    return Promise.resolve();
  };

  const ownerModelId = (model: string): string =>
    run.remoteOwner ? (getGatewayModelEntry(model)?.gatewayId ?? model) : model;
  const ownerModel = (model: string | undefined): { model?: string } =>
    model === undefined && !run.remoteOwner
      ? {}
      : { model: ownerModelId(model ?? CLOUD_DEFAULT_STEP_MODEL) };

  const resolveAiCreditsRouting: NonNullable<
    ExecutionRuntime['resolveAiCreditsRouting']
  > = async (model, provider, context) => {
    const settlement = await ask(
      {
        action: 'owner.model.routing',
        provider,
        ...ownerModel(model),
        ...(context?.routeSessionId !== undefined
          ? { routeSessionId: context?.routeSessionId }
          : {}),
        ...(context?.allowNoNativeAuthFallback !== undefined
          ? { allowNoNativeAuthFallback: context?.allowNoNativeAuthFallback }
          : {}),
        ...(context?.checkpointProxyQuota !== undefined
          ? { checkpointProxyQuota: context?.checkpointProxyQuota }
          : {}),
        ...(context?.requiredAccountProxyConnectionId !== undefined
          ? {
              requiredAccountProxyConnectionId:
                context?.requiredAccountProxyConnectionId,
            }
          : {}),
      },
      PIPELINE_OWNER_DEADLINE_MS.long,
      context?.signal,
      sessionChild(context?.routeSessionId),
    );
    const { override } = expectKind(settlement, 'model.routing');
    if (override === null) return null;
    return {
      provider,
      model: override.model,
      env: settlement.values?.env ?? {},
      modelGatewayRouted: override.modelGatewayRouted,
      accountProxyRouted: override.accountProxyRouted,
      ...(override.accountProxyConnectionId !== undefined
        ? { accountProxyConnectionId: override.accountProxyConnectionId }
        : {}),
      ...(settlement.values?.codexConfig
        ? { codexConfig: settlement.values.codexConfig }
        : {}),
    };
  };

  const policy = async (body: WorkerPipelineOwnerRequest): Promise<boolean> =>
    expectKind(
      await ask(body, PIPELINE_OWNER_DEADLINE_MS.short, undefined),
      'model.policy',
    ).answer;

  const hostedAttempts = new Map<
    string,
    {
      readonly session: LedgerChatToolsSession;
      readonly permissionPreset: string;
      readonly tools: LedgerToolsRuntime;
      readonly ownerSignal?: AbortSignal;
      readonly setCwd: (cwd: string) => void;
      readonly agentActions: (
        cwd: string,
      ) => Promise<PipelineAgentActionToolsHandle | null>;
      readonly isLive: () => boolean;
    }
  >();

  const openAgentActions = async (
    ownerAttemptKey: string,
    cwd: string,
    at: Parameters<typeof step>[1],
    ownerSignal: AbortSignal | undefined,
  ): Promise<PipelineAgentActionToolsHandle | null> => {
    if (run.ledgerOwner === undefined || ownerSignal?.aborted) return null;
    let tools: ResultOf<'agentActions.open'>['tools'];
    try {
      tools = expectKind(
        await ask(
          {
            action: 'owner.agentActions.open',
            attemptKey: ownerAttemptKey,
            cwd,
          },
          PIPELINE_OWNER_DEADLINE_MS.start,
          ownerSignal,
          at,
        ),
        'agentActions.open',
      ).tools;
    } catch {
      return null;
    }
    if (tools === null || ownerSignal?.aborted) return null;
    const { toolsKey } = tools;
    return {
      definitions: tools.definitions,
      call: async (key, args, invocationId, signal) => {
        const json = toolCallJson.safeParse(args).data;
        if (ownerSignal?.aborted || signal.aborted || json === undefined)
          return AGENT_ACTION_NOT_SENT;
        try {
          const answer = expectKind(
            await ask(
              {
                action: 'owner.agentActions.call',
                toolsKey,
                key,
                arguments: json,
                invocationId,
              },
              PIPELINE_OWNER_DEADLINE_MS.long,
              ownerSignal ? AbortSignal.any([signal, ownerSignal]) : signal,
              at,
            ),
            'agentActions.call',
          );
          return { text: answer.text, isError: answer.isError };
        } catch {
          return agentActionLostAnswer(key);
        }
      },
    };
  };
  const hostedOwner = ledgerGlobalOwnerOf(run.owner);
  const operate =
    (
      attemptKey: string,
      at: Partial<
        Pick<
          PipelineOwnerStep,
          'jobId' | 'stepId' | 'attempt' | 'iteration' | 'childExecutionId'
        >
      >,
      cwdOf?: () => string | undefined,
    ): RemoteLedgerOperate =>
    async (operation, params, signal) => {
      const cwd = cwdOf?.();
      const json = ledgerOperationJson.safeParse(params).data;
      if (json === undefined)
        return { kind: 'refused', error: { reason: 'INVALID_INPUT' } };
      return expectKind(
        await ask(
          {
            action: 'owner.ledger.operation',
            attemptKey,
            ...(run.ledgerOwner && cwd !== undefined ? { cwd } : {}),
            operation,
            params: json,
          },
          PIPELINE_OWNER_DEADLINE_MS.long,
          signal,
          at,
        ),
        'ledger.operation',
      ).outcome;
    };

  const pipelineLedger: PipelineLedgerPort = {
    openAttempt: async (request) => {
      const inApp = request.harness === 'opencode';
      if (inApp && !run.modelTurns) return null;
      if (!inApp && hostedOwner === null) return null;
      const ownerSignal = run.ledgerOwner?.current();
      if (ownerSignal === null && !run.detachedLedger) return null;
      const at = {
        jobId: request.physicalJobId,
        stepId: request.stepId,
        attempt: request.attempt,
        iteration: request.iteration,
        ...executionChild(request.executionId),
      };
      const opening = ask(
        {
          action: 'owner.ledger.open',
          physicalJobId: request.physicalJobId,
          logicalJobId: request.logicalJobId,
          jobName: request.jobName,
          stepId: request.stepId,
          stepName: request.stepName,
          attempt: request.attempt,
          iteration: request.iteration,
          harness: request.harness,
          permissionPreset: request.permissionPreset,
          ...(request.pipelineId !== undefined
            ? { pipelineId: request.pipelineId }
            : {}),
          ...(request.pipelineName !== undefined
            ? { pipelineName: request.pipelineName }
            : {}),
          ...(request.resumedAgentSessionId !== undefined
            ? { resumedAgentSessionId: request.resumedAgentSessionId }
            : {}),
          ...(request.predecessorAgentSessionId !== undefined
            ? { predecessorAgentSessionId: request.predecessorAgentSessionId }
            : {}),
          ...(request.checkpointId !== undefined
            ? { checkpointId: request.checkpointId }
            : {}),
          ...(request.model !== undefined ? { model: request.model } : {}),
          ...(request.thinkingEffort !== undefined
            ? { thinkingEffort: request.thinkingEffort }
            : {}),
        },
        PIPELINE_OWNER_DEADLINE_MS.short,
        ownerSignal ?? undefined,
        at,
      ).catch((error: unknown) => {
        if (ownerSignal?.aborted)
          return {
            result: {
              status: 'owner',
              value: { kind: 'ledger.open', attempt: null },
            },
          } satisfies PipelineOwnerSettlement;
        throw error;
      });
      const opened = expectKind(await opening, 'ledger.open').attempt;
      if (ownerSignal?.aborted) return null;
      if (opened === null) return null;
      if (!inApp)
        return hostedAttempt(request, opened, at, ownerSignal ?? undefined);
      return {
        attemptKey: opened.attemptKey,
        agentSessionId: opened.agentSessionId,
        instructions: opened.instructions,
        openSubprocessTools: () => Promise.reject(new Error(UNANSWERED)),
        close: (outcome) => {
          void ask(
            {
              action: 'owner.ledger.close',
              attemptKey: opened.attemptKey,
              outcome,
            },
            PIPELINE_OWNER_DEADLINE_MS.short,
            undefined,
            at,
          ).catch(() => undefined);
        },
      };
    },
    noteResuming: () => Promise.resolve(),
  };

  function hostedAttempt(
    request: Parameters<PipelineLedgerPort['openAttempt']>[0],
    opened: { readonly attemptKey: string; readonly agentSessionId: string },
    at: Partial<
      Pick<
        PipelineOwnerStep,
        'jobId' | 'stepId' | 'attempt' | 'iteration' | 'childExecutionId'
      >
    >,
    ownerSignal?: AbortSignal,
  ): PipelineLedgerAttempt | null {
    if (hostedOwner === null) return null;
    const attemptKey = run.ledgerOwner ? randomUUID() : opened.attemptKey;
    let cwd: string | undefined;
    let live = true;
    const name = request.pipelineName?.trim()
      ? `${request.stepName} · ${request.pipelineName.trim()}`
      : request.stepName;
    const session = openRemoteLedgerTools({
      executionId: run.executionId,
      harness: request.harness,
      owner: hostedOwner,
      pipelineAgent: {
        physicalJobId: request.physicalJobId,
        logicalJobId: request.logicalJobId,
        stepId: request.stepId,
        attempt: Math.max(1, request.attempt),
        iteration: request.iteration,
        agentSessionId: opened.agentSessionId,
        ...(request.predecessorAgentSessionId === undefined
          ? {}
          : { predecessorAgentSessionId: request.predecessorAgentSessionId }),
        ...(request.checkpointId === undefined
          ? {}
          : { checkpointId: request.checkpointId }),
        displayName:
          request.attempt > 1
            ? `${name} (attempt ${String(request.attempt)})`
            : name,
        isLive: () => live,
      },
      settings: {
        model: request.model ?? null,
        thinkingEffort: request.thinkingEffort ?? null,
        mode: request.permissionPreset,
      },
      globalScope: request.target.kind === 'global',
      operate: async (operation, params, signal) =>
        operate(opened.attemptKey, at, () => cwd)(
          operation,
          params,
          ownerSignal ? AbortSignal.any([signal, ownerSignal]) : signal,
        ),
    });
    const tools: LedgerToolsRuntime = {
      execute: async (key, args, invocation) => {
        if (ownerSignal?.aborted)
          return ledgerUnavailableResult('ledger_runtime_unavailable');
        try {
          const result = await session.execute(key, args, invocation);
          if (!ownerSignal?.aborted) return result;
        } catch (error) {
          if (!ownerSignal?.aborted) throw error;
        }
        return ledgerUnavailableResult(
          key === 'search_ledger_entries'
            ? 'ledger_runtime_unavailable'
            : 'mutation_outcome_unknown',
        );
      },
    };
    let agentActions:
      | Promise<PipelineAgentActionToolsHandle | null>
      | undefined;
    const agentActionsAt = (
      folder: string,
    ): Promise<PipelineAgentActionToolsHandle | null> => {
      if (
        request.permissionPreset !== 'dangerous_all' ||
        request.launchSecrets.unread
      )
        return Promise.resolve(null);
      agentActions ??= openAgentActions(
        opened.attemptKey,
        folder,
        at,
        ownerSignal,
      ).then(
        (actions) =>
          actions &&
          maskAgentActionReviews(actions, () => [
            ...request.secretValues,
            ...request.launchSecrets.values,
          ]),
      );
      return agentActions;
    };
    hostedAttempts.set(attemptKey, {
      session,
      tools,
      setCwd: (folder): void => {
        cwd = folder;
      },
      ...(ownerSignal && { ownerSignal }),
      permissionPreset: request.permissionPreset,
      agentActions: agentActionsAt,
      isLive: () => live && ownerSignal?.aborted !== true,
    });
    let route: Promise<LedgerToolsMcpRoute> | undefined;
    return {
      attemptKey,
      agentSessionId: opened.agentSessionId,
      instructions: session.systemPrompt(),
      openSubprocessTools: async (cwd) => {
        if (!live) throw new Error('The pipeline agent attempt has ended.');
        const hosted = hostedAttempts.get(attemptKey);
        hosted?.setCwd(cwd);
        route ??= agentActionsAt(cwd).then((actions) =>
          startLedgerToolsMcpRoute(
            tools,
            (tool) => headlessLedgerToolAllowed(request.permissionPreset, tool),
            actions === null ? undefined : agentActionMcpTools(actions),
          ),
        );
        const open = await route;
        return {
          mcpServers: open.mcpServers,
          allowedTools: [...open.allowedTools],
          secretValues: [open.token],
        };
      },
      close: (outcome) => {
        if (!live) return;
        live = false;
        hostedAttempts.delete(attemptKey);
        session.dispose();
        void route?.then((open) => open.close()).catch(() => undefined);
        if (ownerSignal?.aborted) return;
        void ask(
          {
            action: 'owner.ledger.close',
            attemptKey: opened.attemptKey,
            outcome,
          },
          PIPELINE_OWNER_DEADLINE_MS.short,
          undefined,
          at,
        ).catch(() => undefined);
      },
    };
  }

  const openLedgerTools: CodexPipelinePromptPorts['openLedgerTools'] = async (
    attemptKey,
    cwd,
  ) => {
    if (attemptKey === undefined) return undefined;
    const hosted = hostedAttempts.get(attemptKey);
    if (hosted !== undefined) {
      if (hosted.ownerSignal?.aborted) return undefined;
      hosted.setCwd(cwd);
      const ledger = ledgerCodexToolPolicy(hosted.tools, (_call, tool) =>
        Promise.resolve(
          hosted.ownerSignal?.aborted === true ||
            headlessLedgerToolAllowed(hosted.permissionPreset, tool),
        ),
      );
      const actions = await hosted.agentActions(cwd);
      const { specs, policy } =
        actions === null
          ? ledger
          : mergeAgentActionCodexTools(ledger, actions, hosted.isLive);
      return {
        instructions: hosted.session.systemPrompt(),
        specs,
        policy,
        dispose: () => undefined,
      };
    }
    if (run.ledgerOwner !== undefined)
      throw new Error('This Ledger attempt is not open.');
    return undefined;
  };

  const admitDisplacedClaudeLaunch: NonNullable<
    ExecutionRuntime['admitDisplacedClaudeLaunch']
  > = async (request): Promise<DisplacedClaudeStepLaunch> => {
    const { site } = request;
    if (site !== 'workflow_step' && site !== 'agent_resume')
      throw new DisplacedClaudeLaunchRefusedError(
        'host_gate_unavailable',
        site,
      );
    const settlement = await ask(
      {
        action: 'owner.claude.displacedLaunch.admit',
        site,
        cwd: request.cwd,
        fullAccess: request.fullAccess,
        planMode: request.planMode === true,
        ...(request.sessionId !== undefined && {
          sessionId: request.sessionId,
        }),
      },
      PIPELINE_OWNER_DEADLINE_MS.short,
      undefined,
    );
    const { outcome } = expectKind(settlement, 'claude.displacedLaunch.admit');
    if (outcome.kind === 'refused')
      throw new DisplacedClaudeLaunchRefusedError(outcome.reason, site);
    const launch = settlement.values?.displacedLaunch;
    if (launch === undefined) throw new Error(UNANSWERED);
    const { launchKey } = outcome;
    const env = buildDisplacedClaudeLaunchEnv(
      [launch.env, request.trustedEnvOverride ?? {}],
      hostOperatingSystem() === 'win32',
      request.sessionId,
    );
    return {
      ...env,
      projectId: run.projectId,
      hostPreferences: {
        localMemoryEnabled: outcome.localMemoryEnabled,
        ...(launch.pipelinesGlobalInstructions !== undefined && {
          pipelinesGlobalInstructions: launch.pipelinesGlobalInstructions,
        }),
      },
      terminalSecretValues: launch.terminalSecretValues,
      readLaunchSecretEnv: async (): Promise<
        Readonly<Record<string, string>>
      > => {
        const read = await ask(
          { action: 'owner.claude.displacedLaunch.secrets', launchKey },
          PIPELINE_OWNER_DEADLINE_MS.short,
          undefined,
        );
        expectKind(read, 'claude.displacedLaunch.secrets');
        const secretEnv = read.values?.env;
        if (secretEnv === undefined) throw new Error(UNANSWERED);
        return secretEnv;
      },
      ...(outcome.agentActions && {
        openAgentActionTools: async (
          cwd: string,
        ): Promise<DisplacedClaudeAgentActionRoute> => {
          const opened = await ask(
            {
              action: 'owner.claude.displacedLaunch.openTools',
              launchKey,
              cwd,
            },
            PIPELINE_OWNER_DEADLINE_MS.short,
            undefined,
          );
          const { toolsKey } = expectKind(
            opened,
            'claude.displacedLaunch.openTools',
          );
          const close = (): void => {
            void client
              .request(
                {
                  action: 'owner.claude.displacedLaunch.closeTools',
                  toolsKey,
                },
                step(PIPELINE_OWNER_DEADLINE_MS.short),
                NEVER,
              )
              .catch(() => undefined);
          };
          const tools = opened.values?.ledgerSubprocessTools;
          if (tools === undefined) {
            close();
            throw new Error(UNANSWERED);
          }
          return { ...tools, close };
        },
      }),
    };
  };

  const askForTurn = (
    body: WorkerPipelineOwnerRequest,
    deadlineMs: number,
    signal: AbortSignal,
    at?: AppTurnStep,
  ): Promise<PipelineOwnerSettlement> =>
    client.request(body, step(deadlineMs, at), signal);
  const appTurns = run.modelTurns
    ? createAppTurnRunners(
        {
          preflight: async (signal) =>
            expectKind(
              await ask(
                { action: 'owner.turn.preflight' },
                PIPELINE_OWNER_DEADLINE_MS.short,
                signal,
              ),
              'turn.preflight',
            ).refusal,
          start: async (body, signal, at) =>
            expectKind(
              await askForTurn(
                body,
                PIPELINE_OWNER_DEADLINE_MS.short,
                signal,
                at,
              ),
              'turn.start',
            ).refusal,
          read: async (turnId, offset, signal, at) => {
            const { text, done } = expectKind(
              await askForTurn(
                { action: 'owner.turn.read', turnId, offset },
                PIPELINE_OWNER_DEADLINE_MS.long,
                signal,
                at,
              ),
              'turn.read',
            );
            return { text, done };
          },
          stop: async (turnId, signal, at) => {
            await askForTurn(
              { action: 'owner.turn.stop', turnId },
              PIPELINE_OWNER_DEADLINE_MS.short,
              signal,
              at,
            );
          },
        },
        {
          executionId: run.executionId,
          ...(run.signal && { signal: run.signal }),
        },
      )
    : {};

  return {
    ...appTurns,
    resolveModelHarnessInvocation: async (model, options) => {
      const harness =
        options?.harness ??
        (model ? getExecutionHarnessForModel(model) : 'claude');
      if (harness !== 'claude' && harness !== 'codex')
        throw new Error('This model does not run in the background service.');
      const settlement = await ask(
        {
          action: 'owner.model.invocation',
          harness,
          ...ownerModel(model),
          ...(options?.routeSessionId !== undefined
            ? { routeSessionId: options?.routeSessionId }
            : {}),
          ...(options?.allowNoNativeAuthFallback !== undefined
            ? { allowNoNativeAuthFallback: options?.allowNoNativeAuthFallback }
            : {}),
          ...(options?.checkpointProxyQuota !== undefined
            ? { checkpointProxyQuota: options?.checkpointProxyQuota }
            : {}),
          ...(options?.requiredAccountProxyConnectionId !== undefined
            ? {
                requiredAccountProxyConnectionId:
                  options?.requiredAccountProxyConnectionId,
              }
            : {}),
        },
        PIPELINE_OWNER_DEADLINE_MS.long,
        options?.signal,
        sessionChild(options?.routeSessionId),
      );
      const value = expectKind(settlement, 'model.invocation');
      if (!isModelHarnessSource(value.source) || !isModelHarness(value.harness))
        throw new Error(UNANSWERED);
      return {
        source: value.source,
        harness: value.harness,
        runtimeModel: value.runtimeModel,
        aiCreditsRouted: value.aiCreditsRouted,
        modelGatewayRouted: value.modelGatewayRouted,
        ...(value.accountProxyRouted
          ? {
              accountProxyRouted: true,
              accountProxyConnectionId: value.accountProxyConnectionId,
            }
          : {}),
        ...(settlement.values?.env
          ? { envOverride: settlement.values.env }
          : {}),
        ...(settlement.values?.codexConfig
          ? { codexConfig: settlement.values.codexConfig }
          : {}),
      };
    },
    resolveAiCreditsRouting,
    releaseAiCreditsRouting: release,
    isModelBlockedByOrgPolicy: (modelId) =>
      policy({
        action: 'owner.model.policy',
        check: 'blocked',
        modelId: ownerModelId(modelId),
      }),
    isOrgModelPolicyActive: () =>
      policy({ action: 'owner.model.policy', check: 'active' }),
    ...(!run.remoteOwner && {
      checkNativeModelGatewayRoute: async (
        modelId: string,
      ): Promise<{ ok: true } | { ok: false; message: string }> => {
        const { refusal } = expectKind(
          await ask(
            { action: 'owner.model.gatewayRoute', modelId },
            PIPELINE_OWNER_DEADLINE_MS.short,
            undefined,
          ),
          'model.gatewayRoute',
        );
        return refusal === null
          ? { ok: true }
          : { ok: false, message: refusal };
      },
    }),
    recordModelPolicyRefusal: (context) => {
      void ask(
        {
          action: 'owner.model.policyRefusal',
          modelId: ownerModelId(context.modelId),
        },
        PIPELINE_OWNER_DEADLINE_MS.short,
        undefined,
        {
          jobId: context.jobId,
          stepId: context.stepId,
          ...(!run.remoteOwner && executionChild(context.executionId)),
        },
      ).catch(() => undefined);
    },
    pipelineLedger,
    resolveClaudeModAdmissionContext: async (request) => {
      const { context } = expectKind(
        await ask(
          {
            action: 'owner.claude.modAdmission',
            cwd: request.cwd,
            settingSources: [...request.settingSources],
            ...(request.claudeConfigDir !== undefined && {
              claudeConfigDir: request.claudeConfigDir,
            }),
            ...(request.home !== undefined && { home: request.home }),
            ...(request.sessionId !== undefined && {
              sessionId: request.sessionId,
            }),
          },
          PIPELINE_OWNER_DEADLINE_MS.short,
          undefined,
        ),
        'claude.modAdmission',
      );
      if (context === null) return undefined;
      if (!context.admissions.every(isClaudeModAdmission))
        throw new Error(UNANSWERED);
      return {
        enabled: context.enabled,
        ...(context.claudeConfigDir !== undefined && {
          claudeConfigDir: context.claudeConfigDir,
        }),
        authority: context.authority,
        admissions: context.admissions,
        modsDisabled: context.modsDisabled,
        ambientPlugins: context.ambientPlugins.map((plugin) => ({
          pluginId: plugin.pluginId,
          installPath: plugin.installPath,
          ...(plugin.notLoaded && { notLoaded: true as const }),
          ...(plugin.installListUnreadable && {
            installListUnreadable: true as const,
          }),
        })),
        ...(context.sessionModIds !== undefined && {
          sessionModIds: context.sessionModIds,
        }),
      };
    },
    admitDisplacedClaudeLaunch,
    resolvePipelineAgentModelAlias: async (agentId, scope) => {
      const target =
        !run.remoteOwner &&
        (scope?.projectId !== run.projectId ||
          scope?.worktreeId !== run.worktreeId)
          ? scope?.projectId
          : undefined;
      const { alias } = expectKind(
        await ask(
          {
            action: 'owner.model.agentAlias',
            agentId,
            ...(target !== undefined && { projectId: target }),
          },
          PIPELINE_OWNER_DEADLINE_MS.short,
          undefined,
        ),
        'model.agentAlias',
      );
      if (alias === null) return null;
      const pluginSelections =
        alias.pluginSelections === undefined
          ? undefined
          : normalizePluginSelections(alias.pluginSelections);
      return {
        agentId: alias.agentId,
        name: alias.name,
        base: alias.base,
        ...(alias.instructions !== undefined && {
          instructions: alias.instructions,
        }),
        ...(pluginSelections && { pluginSelections }),
      };
    },
    codex: {
      resolvePlugins: async (request, routeSessionId) => {
        if (
          request.packageOverlay === undefined &&
          !pipelinePluginSelectionsAddPlugins(request.pluginSelections)
        )
          return {
            warnings: [],
            selectedCapabilityRoots: [],
            codexMcpServers: {},
          };
        if (run.codexPlugins === 'owner') {
          const settlement = await ask(
            {
              action: 'owner.codex.plugins',
              routeSessionId,
              ...(request.pluginSelections !== undefined && {
                selections: selectionsJson(request.pluginSelections),
              }),
              ...(request.packageOverlay !== undefined && {
                package: {
                  digest: request.packageOverlay.packageDigest,
                  resourceIds: [
                    ...new Set(
                      request.packageOverlay.resources.map(
                        (resource) => resource.resourceId,
                      ),
                    ),
                  ],
                },
              }),
            },
            PIPELINE_OWNER_DEADLINE_MS.long,
            request.signal,
            {
              jobId: request.jobId,
              stepId: request.stepId,
              attempt: request.attempt,
              ...executionChild(request.executionId),
            },
          );
          return ownerCodexPluginResolution(
            expectKind(settlement, 'codex.plugins'),
            settlement.values?.codexPlugins?.mcpServers,
            daemonCodexCapabilityStore(),
          );
        }
        if (
          request.packageOverlay !== undefined ||
          request.pluginSelections === undefined
        )
          throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
        const effective = expectKind(
          await ask(
            {
              action: 'owner.codex.pluginRefs',
              selections: selectionsJson(request.pluginSelections),
            },
            PIPELINE_OWNER_DEADLINE_MS.short,
            undefined,
          ),
          'codex.pluginRefs',
        );
        if (!isRecord(effective.selections))
          throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
        const selections = normalizePluginSelections(effective.selections);
        const plugins = resolveCodexPluginMcpServers(selections);
        if (
          selections.collectionIds.length > 0 ||
          selections.skillRefs.length > 0 ||
          (selections.mcpServerRefs?.length ?? 0) > 0 ||
          plugins.compatibilityPlugins ||
          plugins.unresolvedPlugins
        )
          throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
        const rootDir = path.join(
          codexCapabilityRoot(),
          'builds',
          randomUUID(),
        );
        const resolved = resolvePlugins(
          selections,
          request.projectId ?? 'pipeline',
          request.worktreeId ?? request.executionId,
          routeSessionId,
          {
            purpose: 'codex-session',
            runtimeDirs: {
              rootDir,
              claudePluginDir: path.join(rootDir, 'claude-sdk-plugin'),
            },
          },
        );
        resolved.warnings.unshift(...effective.warnings);
        try {
          resolved.selectedCapabilityRoots = (
            await daemonCodexCapabilityStore().publishSelectedRoots(
              resolved.selectedCapabilityRoots,
            )
          ).roots;
        } finally {
          await rm(rootDir, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
        const registered: McpCredentialRef[] = [];
        sessionCredentials.set(routeSessionId, registered);
        return daemonCodexPluginResolution(resolved, routeSessionId, {
          bind: mcpBind,
          proxy: daemonCodexMcpProxy(),
          credentials: {
            ...mcpCredentials,
            register: (routeRef, rebind) => {
              const ref = mcpCredentials.register(routeRef, rebind);
              registered.push(ref);
              return ref;
            },
          },
        });
      },
      mcpCapabilityAuthorityIds: daemonCodexMcpAuthorityIds,
      legacyMcpCapabilityAuthorityIds: daemonCodexLegacyMcpAuthorityIds,
      resolveRouting: (model, routeSessionId, request) =>
        resolveAiCreditsRouting(model, 'codex', {
          routeSessionId,
          ...(request.allowNoNativeAuthFallback !== undefined
            ? { allowNoNativeAuthFallback: request.allowNoNativeAuthFallback }
            : {}),
        }),
      environmentProfile: () =>
        run.codexEnvironment
          ? Promise.resolve(run.codexEnvironment)
          : Promise.reject(
              new Error('This workflow run has no Codex environment.'),
            ),
      openLedgerTools,
      releaseSession: (routeSessionId) => {
        codexMcpProxy?.revokeOwner(routeSessionId);
        for (const credential of sessionCredentials.get(routeSessionId) ?? [])
          mcpCredentials.release(credential);
        sessionCredentials.delete(routeSessionId);
        return release(routeSessionId);
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keepablePlan(content: string): string {
  if (!isKeepableWorkerPipelinePlan(content))
    throw new FileSizeLimitError(WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES);
  return content;
}

export function createDaemonPipelinePlanPorts(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
  },
): ExecutionRunPlanPersistence {
  const ask = (
    body: WorkerPipelineOwnerRequest,
    starting: boolean,
  ): Promise<PipelineOwnerSettlement> =>
    client.request(
      body,
      {
        executionId: run.executionId,
        childExecutionId: null,
        jobId: '_run',
        stepId: '_run',
        attempt: 0,
        iteration: 0,
        owner: run.owner,
        deadlineMs: starting
          ? PIPELINE_OWNER_DEADLINE_MS.start
          : PIPELINE_OWNER_DEADLINE_MS.short,
      },
      NEVER,
    );
  return {
    createPlan: async ({ content, starting }) => {
      const { planId } = expectKind(
        await ask(
          {
            action: 'owner.plan.create',
            content: keepablePlan(content),
            ...(starting === true && { initial: true as const }),
          },
          starting === true,
        ),
        'plan.create',
      );
      return planId === null ? null : { id: planId };
    },
    updatePlan: async ({ planId, content, approve, starting }) => {
      expectKind(
        await ask(
          {
            action: 'owner.plan.update',
            planId,
            ...(content !== undefined
              ? { content: keepablePlan(content) }
              : {}),
            approve,
          },
          starting === true,
        ),
        'plan.update',
      );
    },
  };
}

export function createDaemonBotModeStepPort(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
  },
): NonNullable<ExecutionRuntime['pipelineBotModeSteps']> {
  return {
    admit: async (request, signal) => {
      const { allowed, message, block } = expectKind(
        await client.request(
          {
            action: 'owner.pipeline.botModeStep',
            step: request.step,
            origins:
              request.origins === 'floor' ? 'floor' : [...request.origins],
          },
          {
            executionId: run.executionId,
            childExecutionId: null,
            jobId: request.jobId,
            stepId: request.stepId,
            attempt: 0,
            iteration: 0,
            owner: run.owner,
            deadlineMs: PIPELINE_OWNER_DEADLINE_MS.short,
          },
          signal,
        ),
        'pipeline.botModeStep',
      );
      return allowed
        ? { allowed: true }
        : {
            allowed: false,
            message: message ?? UNANSWERED,
            ...(block === undefined ? {} : { block }),
          };
    },
  };
}

const GIT_COMMIT_PUSH = 'builtin/git-commit-push';

type PrecommitRepository = Extract<
  WorkerPipelineOwnerRequest,
  { action: 'owner.precommit.failure' }
>['repositories'][number];

function isOutputRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

export function precommitFailedRepositories(
  outputs: Readonly<Record<string, string>>,
  nested = false,
): PrecommitRepository[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(outputs.results_json ?? '');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const failed: PrecommitRepository[] = [];
  for (const result of parsed) {
    if (!isOutputRecord(result)) continue;
    if (result.status !== 'failed' || result.failurePhase !== 'commit')
      continue;
    const text = (
      key:
        | 'repoId'
        | 'repoName'
        | 'relativePath'
        | 'branchName'
        | 'repoPath'
        | 'commitMessage',
      max: number,
    ): Partial<PrecommitRepository> => {
      const value = boundedText(result[key], max);
      return value === undefined ? {} : { [key]: value };
    };
    failed.push({
      ...text('repoId', 512),
      ...text('repoName', 512),
      ...text('relativePath', 4096),
      ...text('branchName', 512),
      ...(nested && {
        ...text('repoPath', 4096),
        ...text('commitMessage', WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX),
      }),
      error:
        boundedText(result.error, WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX) ??
        '',
      precommitFailureError:
        boundedText(
          result.precommitFailureError,
          WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX,
        ) ?? '',
    });
    if (failed.length === WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX) break;
  }
  return failed;
}

export function createDaemonPrecommitReporter(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
    readonly signal?: AbortSignal;
    readonly nested?: true;
  },
): NonNullable<ExecutionRuntime['onStepPostProcess']> {
  return async (ctx) => {
    if (
      ctx.step.uses !== GIT_COMMIT_PUSH ||
      (ctx.depth ?? 0) > 0 !== (run.nested === true) ||
      ctx.jobId === undefined ||
      (ctx.executionId !== undefined && ctx.executionId !== run.executionId)
    )
      return;
    const repositories = precommitFailedRepositories(ctx.outputs, run.nested);
    if (repositories.length === 0) return;
    await client
      .request(
        {
          action: 'owner.precommit.failure',
          ...(run.nested && { nested: true as const }),
          repositories,
        },
        {
          executionId: run.executionId,
          childExecutionId: null,
          jobId: ctx.jobId,
          stepId: ctx.step.id,
          attempt: ctx.attempt ?? 0,
          iteration: ctx.iteration ?? 0,
          owner: run.owner,
          deadlineMs: PIPELINE_OWNER_DEADLINE_MS.short,
        },
        run.signal ?? NEVER,
      )
      .catch(() => undefined);
  };
}
