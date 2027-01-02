import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import { PipelineCreditsRefusalError } from '@canopy/execution-engine/pipelines/credits-refusal';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { PipelineOwnerSettlement } from '@canopy/core-runtime/node/pipeline';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  WorkerPipelineOwnerResultSchema,
  WorkerPipelineOwnerValuesSchema,
  canopyJsonValueSchemaWithin,
  isWorkerPipelineOwnerAction,
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  WORKER_PIPELINE_ERROR_MAX_LENGTH,
  LedgerErrorDetailsSchema,
  type CanopyJsonValue,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
  type WorkerPipelineOwnerResult,
  type WorkerPipelineOwnerValues,
} from '@canopy/protocol/canopy-core';
import {
  parsePermissionPreset,
  type PermissionPreset,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import {
  pipelineLedgerAttemptOutcome,
  resolvePipelineLedgerTarget,
} from '@canopy/execution-engine/node/pipelines/executor/pipeline-ledger';
import type {
  ExecutionState,
  PipelineLedgerAttempt,
  PipelineLedgerAttemptOutcome,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import type { ExecutionPlanPersistenceHooks } from '@canopy/execution-engine/node/pipelines/executor/types';
import { pipelineOwnerPlanWriter } from '../canopy-runtime/plan-host-writers';
import {
  resolveClaudeModAdmissionContext,
  resolveClaudeModConfigDirectory,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getMcpOAuthCredentials } from '../mcp/oauth-credentials';
import {
  resolveEffectivePluginSelectionRefs,
  resolvePluginMcpOAuthRoute,
} from '../plugins/plugin-resolver';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  DisplacedClaudeLaunchRefusedError,
  type DisplacedClaudeStepLaunch,
} from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import { readLaunchSecretValues } from '@canopy/execution-engine/node/pipelines/executor/launch-secrets';
import {
  effectiveClaudeConfigDir,
  withEntryHooksDecided,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import {
  PipelineOwnerMcpCredentials,
  type PipelineOwnerMcpDeps,
} from './pipeline-owner-mcp';
import { daemonPipelineOwnerGeneration } from './daemon-pipeline-owner';
import {
  AgentStepGitHubPatUnavailableError,
  readGitHubPatEnvironmentForAgentStep,
} from './agent-step-github-pat';
import { answerBotModeStep } from './bot-mode-step-port';
import { PipelineOwnerCodexPlugins } from './pipeline-owner-codex-plugins';
import { PipelineOwnerChildren } from './pipeline-owner-children';
import { fireNestedDaemonCommitHook } from './daemon-pipeline-commit-hooks';
import {
  PipelineOwnerTurns,
  type PipelineOwnerTurnSource,
  type PipelineOwnerTurnStart,
} from './pipeline-owner-turns';
import { getGlobalExecutionWorkspaceDir } from '@canopy/execution-engine/node/pipelines/executor';
import {
  createDesktopPipelineLedgerPort,
  isPipelineLedgerAttemptOpen,
  openPipelineAgentActionsForAttempt,
  operatePipelineLedgerAttempt,
  type PipelineAgentActionTools,
} from './pipeline-ledger';
import {
  checkDesktopPipelineNativeGatewayRoute,
  isDesktopPipelineModelBlocked,
  isDesktopPipelineOrgPolicyActive,
  recordDesktopPipelineModelPolicyRefusal,
  resolveDesktopPipelineAgentModelAlias,
  resolveDesktopPipelineAiCreditsRouting,
  resolveDesktopPipelineHarnessInvocation,
} from './pipeline-model-invocation';

export interface PipelineOwnerRunScope {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly executionContext?: ExecutionState['execution_context'];
  readonly folder: string;
  readonly planId?: string;
}

export interface PipelineOwnerRun {
  readonly executionId: string;
  scope(): PipelineOwnerRunScope;
  readonly secretValues: readonly string[];
  readonly claudeWorkerStrictMcp?: boolean;
  readonly executionsDir?: string;
  readonly appTurns?: PipelineOwnerTurnSource;
}

export function pipelineOwnerFailure(
  message: string,
): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

const NOT_THIS_RUN = 'This app did not start this workflow run.';
const RUN_ENDED = 'This workflow run has ended.';
const UNANSWERED = 'The app could not answer this workflow step.';
const FOREIGN_ROUTE = 'This route session belongs to another workflow run.';
const FOREIGN_PLAN = 'This plan belongs to another workflow run.';
const FOREIGN_LAUNCH = 'This Claude launch belongs to another workflow step.';
const OUTSIDE_RUN = 'This step folder is outside the workflow run.';

const toolJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
);
const toolSpecJson = canopyJsonValueSchemaWithin(65_536);
const ledgerJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);

const desktopLedgerPort = createDesktopPipelineLedgerPort();

interface OpenAttempt {
  readonly attempt: PipelineLedgerAttempt;
  readonly childExecutionId: string | null;
  readonly physicalJobId: string;
  readonly stepId: string;
}

interface OpenAgentActions {
  readonly attemptKey: string;
  readonly tools: PipelineAgentActionTools;
  readonly definitions: readonly {
    readonly key: 'search_actions' | 'dispatch_action';
    readonly description: string;
    readonly inputSchema: CanopyJsonValue;
  }[];
}

interface AdmittedDisplacedLaunch extends Pick<
  DisplacedClaudeStepLaunch,
  | 'home'
  | 'admissionSessionId'
  | 'readLaunchSecretEnv'
  | 'terminalSecretValues'
  | 'openAgentActionTools'
> {
  readonly cwd: string;
  readonly claudeConfigDir: string;
}

const AGENT_ACTION_NOT_SENT: WorkerPipelineOwnerResult = {
  kind: 'agentActions.call',
  text: WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  isError: true,
};

function owner(value: WorkerPipelineOwnerResult): WorkerPipelineHostResult {
  return { status: 'owner', value };
}

function settled(
  value: WorkerPipelineOwnerResult,
  values?: WorkerPipelineOwnerValues,
): PipelineOwnerSettlement {
  return values ? { result: owner(value), values } : { result: owner(value) };
}

function failed(message: string): PipelineOwnerSettlement {
  return { result: pipelineOwnerFailure(message) };
}

function ownerValues(
  requestId: string,
  env: Record<string, string> | undefined,
  codexConfig: Record<string, unknown> | undefined,
): WorkerPipelineOwnerValues | undefined {
  const config =
    codexConfig === undefined
      ? undefined
      : toolJson.safeParse(codexConfig).data;
  if (env === undefined && config === undefined) return undefined;
  return {
    requestId,
    ...(env !== undefined ? { env } : {}),
    ...(config !== undefined && isJsonRecord(config)
      ? { codexConfig: config }
      : {}),
  };
}

function permissionPresetOf(raw: string): PermissionPreset | undefined {
  try {
    return parsePermissionPreset(raw);
  } catch {
    return undefined;
  }
}

function isJsonRecord(
  value: CanopyJsonValue,
): value is Record<string, CanopyJsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function insideRunFolder(
  cwd: string,
  run: PipelineOwnerRunScope,
): Promise<boolean> {
  try {
    const [folder, root] = await Promise.all([
      realpath(cwd),
      realpath(run.folder),
    ]);
    const relative = path.relative(root, folder);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

async function isRunClaudeConfigDir(
  dir: string,
  run: PipelineOwnerRunScope,
): Promise<boolean> {
  const own = resolveClaudeModConfigDirectory({
    cwd: run.folder,
    environment: false,
  });
  const [requested, root, canonicalOwn] = await Promise.all([
    canonicalPath(dir),
    canonicalPath(run.folder),
    canonicalPath(own),
  ]);
  const relative = path.relative(root, requested);
  return (
    (!relative.startsWith('..') && !path.isAbsolute(relative)) ||
    requested === canonicalOwn
  );
}

async function canonicalPath(target: string): Promise<string> {
  const absolute = path.resolve(target);
  try {
    return (await realpath(absolute)).normalize('NFC');
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute.normalize('NFC');
    return path
      .join(await canonicalPath(parent), path.basename(absolute))
      .normalize('NFC');
  }
}

const DESKTOP_MCP_DEPS: PipelineOwnerMcpDeps = {
  broker: getMcpOAuthCredentials,
  generation: daemonPipelineOwnerGeneration,
  resolve: resolvePluginMcpOAuthRoute,
};

export class PipelineOwnerRunContext {
  private readonly routes = new Set<string>();
  private readonly mcp: PipelineOwnerMcpCredentials;
  private readonly attempts = new Map<string, OpenAttempt>();
  private readonly codexPlugins: PipelineOwnerCodexPlugins;
  private readonly agentActions = new Map<string, OpenAgentActions>();
  private readonly agentActionsByAttempt = new Map<string, string>();
  private readonly displacedLaunches = new Map<
    string,
    AdmittedDisplacedLaunch
  >();
  private readonly displacedRoutes = new Map<string, () => void>();
  private readonly launchSecretValues = new Set<string>();
  private readonly plans = new Set<string>();
  private readonly children: PipelineOwnerChildren;
  private readonly turns: PipelineOwnerTurns | undefined;
  private readonly inFlight = new Set<Promise<PipelineOwnerSettlement>>();
  private readonly ended = new AbortController();
  private closed = false;

  constructor(
    private readonly run: PipelineOwnerRun,
    mcpDeps: PipelineOwnerMcpDeps = DESKTOP_MCP_DEPS,
    private readonly planWriter: ExecutionPlanPersistenceHooks = pipelineOwnerPlanWriter(
      run.executionId,
    ),
    children: PipelineOwnerChildren = new PipelineOwnerChildren(
      run.executionId,
    ),
  ) {
    this.children = children;
    this.mcp = new PipelineOwnerMcpCredentials(mcpDeps);
    this.codexPlugins = new PipelineOwnerCodexPlugins(run);
    this.turns =
      run.appTurns && new PipelineOwnerTurns(run.executionId, run.appTurns);
  }

  async apply(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement> {
    if (
      request.executionId !== this.run.executionId ||
      !isWorkerPipelineOwnerAction(request.request.action)
    )
      return failed(NOT_THIS_RUN);
    if (this.closed) return failed(RUN_ENDED);
    if (
      request.childExecutionId !== null &&
      !this.children.has(request.childExecutionId)
    )
      return failed(NOT_THIS_RUN);
    const settling = this.settle(
      request,
      AbortSignal.any([signal, this.ended.signal]),
    );
    this.inFlight.add(settling);
    try {
      const settlement = await settling;
      return this.closed ? failed(RUN_ENDED) : settlement;
    } catch (error) {
      if (this.closed) return failed(RUN_ENDED);
      if (error instanceof AgentModelSelectionError)
        return failed(error.message);
      if (error instanceof PipelineCreditsRefusalError)
        return {
          result: {
            status: 'failure',
            failureReason: 'no_credits',
            message: error.message,
            outputs: { billing_owner: error.creditsRefusal.billing_owner },
          },
        };
      logMainProcessWarn('Pipeline owner request failed', {
        action: request.request.action,
        executionId: request.executionId,
      });
      return failed(UNANSWERED);
    } finally {
      this.inFlight.delete(settling);
    }
  }

  private ownRoute(routeSessionId: string | undefined): string | undefined {
    const session =
      routeSessionId ??
      `pipeline:${this.run.executionId}:owner:${randomUUID()}`;
    const named = /^pipeline:([^:]+):/.exec(session)?.[1];
    if (
      named === undefined ||
      (named !== this.run.executionId && !this.children.has(named))
    )
      return undefined;
    this.routes.add(session);
    return session;
  }

  private async settle(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement> {
    const state =
      this.children.scopeOf(request.childExecutionId) ?? this.run.scope();
    const { projectId, worktreeId, executionContext } = state;
    const scope = {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(worktreeId !== undefined ? { worktreeId } : {}),
      ...(executionContext !== undefined ? { executionContext } : {}),
    };
    const routingScope = {
      ...(projectId !== undefined ? { workspaceId: projectId } : {}),
      ...(worktreeId !== undefined ? { worktreeId } : {}),
      ...(executionContext !== undefined ? { executionContext } : {}),
      signal,
    };
    const executionId = request.childExecutionId ?? this.run.executionId;
    const action = request.request;
    switch (action.action) {
      case 'owner.model.invocation': {
        const routeSessionId = this.ownRoute(action.routeSessionId);
        if (routeSessionId === undefined) return failed(FOREIGN_ROUTE);
        const invocation = await resolveDesktopPipelineHarnessInvocation(
          action.model,
          {
            harness: action.harness,
            routeSessionId,
            ...(action.checkpointProxyQuota !== undefined
              ? { checkpointProxyQuota: action.checkpointProxyQuota }
              : {}),
            ...(action.requiredAccountProxyConnectionId !== undefined
              ? {
                  requiredAccountProxyConnectionId:
                    action.requiredAccountProxyConnectionId,
                }
              : {}),
            ...(action.allowNoNativeAuthFallback !== undefined
              ? { allowNoNativeAuthFallback: action.allowNoNativeAuthFallback }
              : {}),
            ...routingScope,
          },
        );
        if (invocation.harness !== 'claude' && invocation.harness !== 'codex')
          return failed('This model does not run in the background service.');
        return settled(
          {
            kind: 'model.invocation',
            source: invocation.source,
            harness: invocation.harness,
            runtimeModel: invocation.runtimeModel,
            aiCreditsRouted: invocation.aiCreditsRouted,
            modelGatewayRouted: invocation.modelGatewayRouted === true,
            accountProxyRouted: invocation.accountProxyRouted === true,
            ...(invocation.accountProxyConnectionId !== undefined
              ? {
                  accountProxyConnectionId: invocation.accountProxyConnectionId,
                }
              : {}),
          },
          ownerValues(
            request.requestId,
            invocation.envOverride,
            invocation.codexConfig,
          ),
        );
      }
      case 'owner.model.routing': {
        const routeSessionId = this.ownRoute(action.routeSessionId);
        if (routeSessionId === undefined) return failed(FOREIGN_ROUTE);
        const override = await resolveDesktopPipelineAiCreditsRouting(
          action.model,
          action.provider,
          {
            routeSessionId,
            ...(action.checkpointProxyQuota !== undefined
              ? { checkpointProxyQuota: action.checkpointProxyQuota }
              : {}),
            ...(action.requiredAccountProxyConnectionId !== undefined
              ? {
                  requiredAccountProxyConnectionId:
                    action.requiredAccountProxyConnectionId,
                }
              : {}),
            ...(action.allowNoNativeAuthFallback !== undefined
              ? { allowNoNativeAuthFallback: action.allowNoNativeAuthFallback }
              : {}),
            ...routingScope,
          },
        );
        if (override === null)
          return settled({ kind: 'model.routing', override: null });
        return settled(
          {
            kind: 'model.routing',
            override: {
              provider: action.provider,
              model: override.model,
              modelGatewayRouted: override.modelGatewayRouted === true,
              accountProxyRouted: override.accountProxyRouted === true,
              ...(override.accountProxyConnectionId !== undefined
                ? {
                    accountProxyConnectionId: override.accountProxyConnectionId,
                  }
                : {}),
            },
          },
          ownerValues(request.requestId, override.env, override.codexConfig),
        );
      }
      case 'owner.model.release': {
        this.codexPlugins.release(action.routeSessionId);
        if (this.routes.delete(action.routeSessionId))
          getCodexGatewayProxyService().unregisterRoutesForSession(
            action.routeSessionId,
          );
        return settled({ kind: 'model.release' });
      }
      case 'owner.model.policy': {
        try {
          const answer =
            action.check === 'blocked' && action.modelId !== undefined
              ? await isDesktopPipelineModelBlocked(action.modelId, scope)
              : await isDesktopPipelineOrgPolicyActive(scope);
          return settled({ kind: 'model.policy', answer });
        } catch {
          return failed(
            'The app could not check the organization model policy.',
          );
        }
      }
      case 'owner.model.gatewayRoute': {
        const route = await checkDesktopPipelineNativeGatewayRoute(
          action.modelId,
          scope,
        );
        return settled({
          kind: 'model.gatewayRoute',
          refusal: route.ok ? null : route.message,
        });
      }
      case 'owner.turn.preflight': {
        if (this.turns === undefined) return failed(NOT_THIS_RUN);
        return settled({
          kind: 'turn.preflight',
          refusal: await this.turns.preflight(signal),
        });
      }
      case 'owner.turn.start': {
        if (this.turns === undefined || request.childExecutionId !== null)
          return failed(NOT_THIS_RUN);
        const refusal = await this.turns.start(
          action,
          {
            jobId: request.jobId,
            stepId: request.stepId,
            attempt: request.attempt,
          },
          scope,
          () => this.turnRefusal(action, request, state),
        );
        return settled({ kind: 'turn.start', refusal });
      }
      case 'owner.turn.read': {
        if (this.turns === undefined) return failed(NOT_THIS_RUN);
        const piece = await this.turns.read(
          action.turnId,
          action.offset,
          signal,
        );
        return 'refusal' in piece
          ? failed(piece.refusal)
          : settled({ kind: 'turn.read', ...piece });
      }
      case 'owner.turn.stop': {
        this.turns?.stop(action.turnId);
        return settled({ kind: 'turn.stop' });
      }
      case 'owner.model.policyRefusal': {
        recordDesktopPipelineModelPolicyRefusal({
          executionId,
          jobId: request.jobId,
          stepId: request.stepId,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(worktreeId !== undefined ? { worktreeId } : {}),
          modelId: action.modelId,
        });
        return settled({ kind: 'model.policyRefusal' });
      }
      case 'owner.ledger.open': {
        const target = resolvePipelineLedgerTarget({
          projectId,
          worktreeId,
          executionContext,
        });
        if (target === undefined)
          return settled({ kind: 'ledger.open', attempt: null });
        const permissionPreset = permissionPresetOf(action.permissionPreset);
        if (permissionPreset === undefined)
          return failed("This step's permission preset is not valid.");
        const attempt = await desktopLedgerPort.openAttempt({
          executionId,
          ...(action.pipelineId !== undefined
            ? { pipelineId: action.pipelineId }
            : {}),
          ...(action.pipelineName !== undefined
            ? { pipelineName: action.pipelineName }
            : {}),
          target,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(worktreeId !== undefined ? { worktreeId } : {}),
          physicalJobId: action.physicalJobId,
          logicalJobId: action.logicalJobId,
          jobName: action.jobName,
          stepId: action.stepId,
          stepName: action.stepName,
          attempt: action.attempt,
          iteration: action.iteration,
          ...(action.resumedAgentSessionId !== undefined
            ? { resumedAgentSessionId: action.resumedAgentSessionId }
            : {}),
          ...(action.predecessorAgentSessionId !== undefined
            ? { predecessorAgentSessionId: action.predecessorAgentSessionId }
            : {}),
          ...(action.checkpointId !== undefined
            ? { checkpointId: action.checkpointId }
            : {}),
          harness: action.harness,
          ...(action.model !== undefined ? { model: action.model } : {}),
          ...(action.thinkingEffort !== undefined
            ? { thinkingEffort: action.thinkingEffort }
            : {}),
          permissionPreset,
          secretValues: this.run.secretValues,
          launchSecrets: { values: this.launchSecretValues, unread: false },
        });
        if (attempt === null)
          return settled({ kind: 'ledger.open', attempt: null });
        this.attempts.set(attempt.attemptKey, {
          attempt,
          childExecutionId: request.childExecutionId,
          physicalJobId: action.physicalJobId,
          stepId: action.stepId,
        });
        return settled({
          kind: 'ledger.open',
          attempt: {
            attemptKey: attempt.attemptKey,
            agentSessionId: attempt.agentSessionId,
            instructions: attempt.instructions,
          },
        });
      }
      case 'owner.ledger.close': {
        const open = this.attempts.get(action.attemptKey);
        if (open !== undefined) {
          this.attempts.delete(action.attemptKey);
          open.attempt.close(action.outcome);
        }
        this.releaseAgentActions(action.attemptKey);
        return settled({ kind: 'ledger.close' });
      }
      case 'owner.agentActions.open': {
        if (!this.attempts.has(action.attemptKey))
          return failed('This Ledger attempt is not open.');
        const cwd = action.cwd ?? state.folder;
        if (!(await insideRunFolder(cwd, state)))
          return failed('This step folder is outside the workflow run.');
        const existing = this.agentActionsByAttempt.get(action.attemptKey);
        const held =
          existing === undefined ? undefined : this.agentActions.get(existing);
        if (existing !== undefined && held !== undefined)
          return settled({
            kind: 'agentActions.open',
            tools: { toolsKey: existing, definitions: [...held.definitions] },
          });
        const tools = openPipelineAgentActionsForAttempt(
          action.attemptKey,
          cwd,
        );
        if (tools === null)
          return settled({ kind: 'agentActions.open', tools: null });
        const definitions: OpenAgentActions['definitions'][number][] = [];
        for (const definition of tools.definitions) {
          const inputSchema = toolSpecJson.safeParse(
            definition.inputSchema,
          ).data;
          if (inputSchema === undefined) return failed(UNANSWERED);
          definitions.push({
            key: definition.key,
            description: definition.description,
            inputSchema,
          });
        }
        const toolsKey = randomUUID();
        this.agentActions.set(toolsKey, {
          attemptKey: action.attemptKey,
          tools,
          definitions,
        });
        this.agentActionsByAttempt.set(action.attemptKey, toolsKey);
        return settled({
          kind: 'agentActions.open',
          tools: { toolsKey, definitions },
        });
      }
      case 'owner.agentActions.call': {
        const open = this.agentActions.get(action.toolsKey);
        if (
          open === undefined ||
          !this.attempts.has(open.attemptKey) ||
          !isPipelineLedgerAttemptOpen(open.attemptKey)
        )
          return settled(AGENT_ACTION_NOT_SENT);
        if (!(await open.tools.authorize(action.key, action.invocationId)))
          return settled(AGENT_ACTION_NOT_SENT);
        const result = await open.tools.execute(action.key, action.arguments, {
          toolUseId: action.invocationId,
          signal,
        });
        return settled({
          kind: 'agentActions.call',
          text: result.text,
          isError: result.isError === true,
        });
      }
      case 'owner.ledger.operation': {
        if (!this.attempts.has(action.attemptKey))
          return failed('This Ledger attempt is not open.');
        if (
          action.cwd === undefined ||
          !(await insideRunFolder(action.cwd, state))
        )
          return failed('This step folder is outside the workflow run.');
        try {
          const result = ledgerJson.safeParse(
            await operatePipelineLedgerAttempt(
              action.attemptKey,
              action.cwd,
              action.operation,
              action.params,
              signal,
            ),
          ).data;
          if (result === undefined) return failed(UNANSWERED);
          return settled({
            kind: 'ledger.operation',
            outcome: { kind: 'result', result },
          });
        } catch (error) {
          const details =
            error instanceof CanopyOperationError
              ? LedgerErrorDetailsSchema.safeParse(error.payload.details).data
              : undefined;
          return settled({
            kind: 'ledger.operation',
            outcome: {
              kind: 'refused',
              error: details ?? { reason: 'WRITER_UNAVAILABLE' },
            },
          });
        }
      }
      case 'owner.claude.modAdmission': {
        const displaced = this.isAdmittedDisplacedLaunch(action);
        const namesDisplaced =
          action.home !== undefined || action.sessionId !== undefined;
        if (
          !(await insideRunFolder(action.cwd, state)) ||
          (!displaced &&
            (namesDisplaced ||
              (action.claudeConfigDir !== undefined &&
                !(await isRunClaudeConfigDir(action.claudeConfigDir, state)))))
        )
          return failed(OUTSIDE_RUN);
        const context = await resolveClaudeModAdmissionContext({
          cwd: action.cwd,
          settingSources: action.settingSources,
          ...(action.claudeConfigDir !== undefined && {
            claudeConfigDir: action.claudeConfigDir,
          }),
          ...(action.home !== undefined && { home: action.home }),
          ...(action.sessionId !== undefined && {
            sessionId: action.sessionId,
          }),
        });
        const answer = WorkerPipelineOwnerResultSchema.safeParse(
          JSON.parse(
            JSON.stringify({
              kind: 'claude.modAdmission',
              context: context ? withEntryHooksDecided(context) : null,
            }),
          ),
        );
        return answer.success ? settled(answer.data) : failed(UNANSWERED);
      }
      case 'owner.claude.displacedLaunch.admit': {
        if (this.run.claudeWorkerStrictMcp !== true)
          return settled({
            kind: 'claude.displacedLaunch.admit',
            outcome: { kind: 'refused', reason: 'host_gate_unavailable' },
          });
        if (!(await insideRunFolder(action.cwd, state)))
          return failed(OUTSIDE_RUN);
        let launch: DisplacedClaudeStepLaunch;
        try {
          launch = await (
            await import('../integration/displaced-claude-launch-gate')
          ).admitDisplacedClaudeLaunch(
            {
              site: action.site,
              ...(projectId !== undefined ? { projectId } : {}),
              ...(worktreeId !== undefined ? { worktreeId } : {}),
              cwd: action.cwd,
              fullAccess: action.fullAccess,
              planMode: action.planMode,
              inProcessToolGuard: false,
              ...(action.sessionId !== undefined
                ? { sessionId: action.sessionId }
                : {}),
              executionId: this.run.executionId,
            },
            readGitHubPatEnvironmentForAgentStep,
          );
        } catch (error) {
          if (!(error instanceof DisplacedClaudeLaunchRefusedError))
            throw error;
          return settled({
            kind: 'claude.displacedLaunch.admit',
            outcome: { kind: 'refused', reason: error.reason },
          });
        }
        const { hostPreferences } = launch;
        const values = WorkerPipelineOwnerValuesSchema.safeParse({
          requestId: request.requestId,
          displacedLaunch: {
            env: launch.env,
            terminalSecretValues: [...launch.terminalSecretValues],
            ...(hostPreferences.pipelinesGlobalInstructions !== undefined && {
              pipelinesGlobalInstructions:
                hostPreferences.pipelinesGlobalInstructions,
            }),
          },
        });
        if (!values.success) return failed(UNANSWERED);
        const launchKey = randomUUID();
        this.displacedLaunches.set(launchKey, {
          home: launch.home,
          admissionSessionId: launch.admissionSessionId,
          readLaunchSecretEnv: launch.readLaunchSecretEnv,
          terminalSecretValues: launch.terminalSecretValues,
          openAgentActionTools: launch.openAgentActionTools,
          cwd: action.cwd,
          claudeConfigDir: effectiveClaudeConfigDir(
            launch.claudeConfigDir,
            action.cwd,
            launch.home,
          ),
        });
        return settled(
          {
            kind: 'claude.displacedLaunch.admit',
            outcome: {
              kind: 'admitted',
              launchKey,
              localMemoryEnabled: hostPreferences.localMemoryEnabled,
              agentActions: launch.openAgentActionTools !== undefined,
            },
          },
          values.data,
        );
      }
      case 'owner.claude.displacedLaunch.secrets': {
        const admitted = this.displacedLaunches.get(action.launchKey);
        if (admitted === undefined) return failed(FOREIGN_LAUNCH);
        try {
          const { env, values } = await readLaunchSecretValues(admitted);
          for (const value of values) this.launchSecretValues.add(value);
          return settled(
            { kind: 'claude.displacedLaunch.secrets' },
            { requestId: request.requestId, env: { ...env } },
          );
        } catch (error) {
          if (error instanceof AgentStepGitHubPatUnavailableError)
            return failed(error.message);
          throw error;
        }
      }
      case 'owner.claude.displacedLaunch.openTools': {
        const admitted = this.displacedLaunches.get(action.launchKey);
        if (admitted?.openAgentActionTools === undefined)
          return failed(FOREIGN_LAUNCH);
        if (!(await insideRunFolder(action.cwd, state)))
          return failed(OUTSIDE_RUN);
        const route = await admitted.openAgentActionTools(action.cwd, () => [
          ...this.run.secretValues,
          ...this.launchSecretValues,
        ]);
        const mcpServers = toolJson.safeParse(route.mcpServers).data;
        if (mcpServers === undefined || !isJsonRecord(mcpServers)) {
          route.close();
          return failed(UNANSWERED);
        }
        const toolsKey = randomUUID();
        this.displacedRoutes.set(toolsKey, () => route.close());
        return settled(
          { kind: 'claude.displacedLaunch.openTools', toolsKey },
          {
            requestId: request.requestId,
            ledgerSubprocessTools: {
              mcpServers,
              allowedTools: [...route.allowedTools],
              secretValues: [...route.secretValues],
            },
          },
        );
      }
      case 'owner.claude.displacedLaunch.closeTools': {
        const close = this.displacedRoutes.get(action.toolsKey);
        this.displacedRoutes.delete(action.toolsKey);
        close?.();
        return settled({ kind: 'claude.displacedLaunch.closeTools' });
      }
      case 'owner.model.agentAlias': {
        const resolution = await resolveDesktopPipelineAgentModelAlias(
          action.agentId,
          action.projectId === undefined
            ? scope
            : {
                projectId: action.projectId,
                ...(executionContext !== undefined && { executionContext }),
              },
        );
        if (resolution && action.projectId === undefined)
          this.turns?.noteAliasModel(resolution.base);
        const answer = WorkerPipelineOwnerResultSchema.safeParse(
          JSON.parse(
            JSON.stringify({ kind: 'model.agentAlias', alias: resolution }),
          ),
        );
        return answer.success ? settled(answer.data) : failed(UNANSWERED);
      }
      case 'owner.plan.create': {
        if (projectId === undefined || worktreeId === undefined)
          return settled({ kind: 'plan.create', planId: null });
        const kept = this.plans.values().next();
        if (action.initial === true && !kept.done)
          return settled({ kind: 'plan.create', planId: kept.value });
        const plan = await this.planWriter.createTrackedPlan({
          projectId,
          worktreeId,
          source: 'pipeline',
          content: action.content,
          reviewStatus: 'approved',
          linkedExecutionId: this.run.executionId,
        });
        this.plans.add(plan.id);
        return settled({ kind: 'plan.create', planId: plan.id });
      }
      case 'owner.plan.update': {
        if (
          projectId === undefined ||
          worktreeId === undefined ||
          (action.planId !== state.planId && !this.plans.has(action.planId))
        )
          return failed(FOREIGN_PLAN);
        const approve = action.approve && action.content !== undefined;
        await this.planWriter.updateTrackedPlan({
          projectId,
          worktreeId,
          planId: action.planId,
          linkedExecutionId: this.run.executionId,
          ...(action.content !== undefined && { content: action.content }),
          ...(approve && {
            source: 'pipeline',
            reviewStatus: 'approved',
            approvedAt: new Date().toISOString(),
            dismissedAt: null,
          }),
        });
        return settled({ kind: 'plan.update' });
      }
      case 'owner.mcp.bind': {
        const routeRef = await this.mcp.bind({
          marketplaceId: action.marketplaceId,
          pluginName: action.pluginName,
          serverName: action.serverName,
          contentHash: action.contentHash,
        });
        return settled({ kind: 'mcp.bind', routeRef });
      }
      case 'owner.mcp.authorize': {
        const granted = await this.mcp.authorize(action.routeRef, signal);
        if ('refused' in granted)
          return settled({
            kind: 'mcp.authorize',
            grantId: null,
            refused: granted.refused,
          });
        return settled(
          { kind: 'mcp.authorize', grantId: granted.grantId },
          {
            requestId: request.requestId,
            mcpAuthorization: { authorization: granted.authorization },
          },
        );
      }
      case 'owner.mcp.rejected': {
        await this.mcp.rejected(action.grantId);
        return settled({ kind: 'mcp.rejected' });
      }
      case 'owner.codex.pluginRefs': {
        const selections = normalizePluginSelections(action.selections);
        const warnings: string[] = [];
        const refs = await resolveEffectivePluginSelectionRefs(
          selections,
          warnings,
          projectId,
        );
        const answer = WorkerPipelineOwnerResultSchema.safeParse(
          JSON.parse(
            JSON.stringify({
              kind: 'codex.pluginRefs',
              selections: {
                collectionIds: [],
                skillRefs: refs.skillRefs,
                pluginRefs: refs.pluginRefs,
                mcpServerRefs: refs.mcpServerRefs,
              },
              warnings: refs.warnings,
            }),
          ),
        );
        return answer.success ? settled(answer.data) : failed(UNANSWERED);
      }
      case 'owner.precommit.failure': {
        const { executionsDir, executionId } = this.run;
        if (
          action.nested !== true ||
          request.childExecutionId !== null ||
          executionsDir === undefined ||
          projectId === undefined ||
          worktreeId === undefined
        )
          return settled({ kind: 'precommit.failure', recorded: false });
        for (const { repoPath } of action.repositories)
          if (
            repoPath === undefined ||
            !(await insideRunFolder(repoPath, state))
          )
            return failed('This step folder is outside the workflow run.');
        const { getMainWindow } = await import('../lib/main-window-focus');
        const recorded = await fireNestedDaemonCommitHook({
          executionsDir,
          executionId,
          requestId: request.requestId,
          scope: { projectId, worktreeId },
          results: action.repositories.map((repository) => ({
            ...repository,
            status: 'failed',
            failurePhase: 'commit',
          })),
          getWindow: getMainWindow,
        });
        return settled({ kind: 'precommit.failure', recorded });
      }
      case 'owner.codex.plugins': {
        const routeSessionId = this.ownRoute(action.routeSessionId);
        if (routeSessionId === undefined) return failed(FOREIGN_ROUTE);
        try {
          const { result, mcpServers } = await this.codexPlugins.open(
            action,
            routeSessionId,
            {
              executionId: request.childExecutionId ?? this.run.executionId,
              ...(projectId !== undefined && { projectId }),
              ...(worktreeId !== undefined && { worktreeId }),
            },
            signal,
          );
          const answer = WorkerPipelineOwnerResultSchema.safeParse(result);
          const servers = toolJson.safeParse(
            JSON.parse(JSON.stringify(mcpServers)),
          ).data;
          if (
            !answer.success ||
            servers === undefined ||
            !isJsonRecord(servers)
          ) {
            this.codexPlugins.release(routeSessionId);
            return failed(UNANSWERED);
          }
          return settled(answer.data, {
            requestId: request.requestId,
            codexPlugins: { mcpServers: servers },
          });
        } catch (error) {
          return failed(
            error instanceof Error && error.message
              ? error.message.slice(0, WORKER_PIPELINE_ERROR_MAX_LENGTH)
              : UNANSWERED,
          );
        }
      }
      case 'owner.pipeline.botModeStep': {
        const answer = await answerBotModeStep(
          action.step,
          action.origins,
          executionContext,
        );
        return settled({
          kind: 'pipeline.botModeStep',
          allowed: answer.allowed,
          ...(!answer.allowed && { message: answer.message }),
          ...(!answer.allowed &&
            answer.block !== undefined && { block: answer.block }),
        });
      }
      case 'owner.pipeline.childWorkflow': {
        try {
          return settled(
            await this.children.answer(action.question, request, state),
          );
        } catch (error) {
          return failed(
            (error instanceof Error && error.message
              ? error.message
              : UNANSWERED
            ).slice(0, WORKER_PIPELINE_ERROR_MAX_LENGTH),
          );
        }
      }
      default:
        return failed(NOT_THIS_RUN);
    }
  }

  private async turnRefusal(
    action: PipelineOwnerTurnStart,
    request: Pick<WorkerPipelineHostRequest, 'jobId' | 'stepId'>,
    state: PipelineOwnerRunScope,
  ): Promise<string | null> {
    const folders = [
      state.folder,
      ...(this.run.appTurns
        ? [
            getGlobalExecutionWorkspaceDir(
              this.run.appTurns.runtime.executionsDir,
              this.run.executionId,
            ),
          ]
        : []),
    ];
    const inside = await Promise.all(
      folders.map((folder) =>
        insideRunFolder(action.cwd, { ...state, folder }),
      ),
    );
    if (
      !inside.includes(true) ||
      (typeof action.policyRoot === 'string' &&
        !(await insideRunFolder(action.policyRoot, state)))
    )
      return OUTSIDE_RUN;
    if (action.ledgerAttemptKey === undefined) return null;
    const open = this.attempts.get(action.ledgerAttemptKey);
    const physicalJobId =
      action.childId === undefined
        ? request.jobId
        : `${request.jobId}:${action.childId}`;
    return open?.stepId === request.stepId &&
      open.physicalJobId === physicalJobId
      ? null
      : 'This Ledger attempt is not open.';
  }

  private isAdmittedDisplacedLaunch(asked: {
    readonly cwd: string;
    readonly claudeConfigDir?: string;
    readonly home?: string;
    readonly sessionId?: string;
  }): boolean {
    return [...this.displacedLaunches.values()].some(
      ({ cwd, claudeConfigDir, home, admissionSessionId }) =>
        cwd === asked.cwd &&
        claudeConfigDir === asked.claudeConfigDir &&
        home === asked.home &&
        admissionSessionId === asked.sessionId,
    );
  }

  private releaseAgentActions(attemptKey: string): void {
    const toolsKey = this.agentActionsByAttempt.get(attemptKey);
    if (toolsKey === undefined) return;
    this.agentActionsByAttempt.delete(attemptKey);
    this.agentActions.delete(toolsKey);
  }

  async close(finalState: ExecutionState | null): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.ended.abort();
    await Promise.allSettled([this.turns?.close(), ...this.inFlight]);
    this.mcp.close();
    this.codexPlugins.close();
    for (const routeSessionId of this.routes)
      getCodexGatewayProxyService().unregisterRoutesForSession(routeSessionId);
    this.routes.clear();
    this.agentActions.clear();
    this.agentActionsByAttempt.clear();
    for (const close of this.displacedRoutes.values()) close();
    this.displacedRoutes.clear();
    this.displacedLaunches.clear();
    this.launchSecretValues.clear();
    for (const open of this.attempts.values())
      open.attempt.close(attemptOutcome(open, finalState));
    this.attempts.clear();
    this.children.close();
  }
}

function attemptOutcome(
  open: OpenAttempt,
  finalState: ExecutionState | null,
): PipelineLedgerAttemptOutcome {
  if (finalState?.status !== 'paused' || open.childExecutionId !== null)
    return { kind: 'settled' };
  return pipelineLedgerAttemptOutcome(
    finalState.jobs[open.physicalJobId]?.steps[open.stepId],
  );
}
