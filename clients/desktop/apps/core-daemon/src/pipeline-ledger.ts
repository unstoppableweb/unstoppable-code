import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  pipelineProjectRunRoot,
  readFilesystemScope,
  type FilesystemScopeResolver,
  type PipelineProjectOwners,
} from '@canopy/core-runtime/node';
import { SENTINEL_CHAT_PROJECT_IDS } from '@canopy/core-runtime/node/agent/approvals';
import {
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '@canopy/core-runtime/node/ledger/host-ports';
import { isSafeLedgerContainerId } from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { notifyLedgerSessionEnded } from '@canopy/core-runtime/node/ledger/session-end-sweep-ports';
import type { PipelineOwnerSettlement } from '@canopy/core-runtime/node/pipeline';
import type {
  PipelineHostLaunch,
  PipelineOwnerRunAuthority,
} from '@canopy/core-runtime/node/pipeline/host';
import { buildLedgerToolPrompt } from '@canopy/execution-engine/lib/ledger-tools/prompt';
import {
  headlessLedgerToolAllowed,
  ledgerToolApprovalTarget,
} from '@canopy/execution-engine/node/ledger-tools/headless-approval';
import {
  LedgerChatToolsSession,
  type LedgerChatScope,
  type LedgerChatSettings,
  type LedgerToolsHost,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import {
  LEDGER_GRANTS,
  LedgerErrorDetailsSchema,
  WorkerPipelineHostRequestSchema,
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
  canopyJsonValueSchemaWithin,
  parseLedgerGlobalOwner,
  type LedgerGlobalOwner,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  redactStructuredValue,
  redactValues,
} from '@canopy/protocol/value-redaction';
import { evaluateDaemonApproval } from './agent-claude-turn-approvals';
import type { DaemonApprovalRuleTiersReader } from './approvals';
import type { DaemonLedgerService } from './ledger-host';
import {
  admitPipelinePath,
  verifiedPipelineRoot,
} from './pipeline-launch-roots';
import type { DaemonReviewPublisher } from './pipeline-review-publisher';
import {
  NO_STEP_REVIEWS,
  createPipelineStepReviews,
  type PipelineReviewAttempt,
} from './pipeline-step-reviews';

export interface PipelineLedgerPorts {
  readonly ledger: DaemonLedgerService['pipeline'];
  readonly resolveScope: FilesystemScopeResolver;
  readonly dataRoot: string;
  readonly owners: PipelineProjectOwners;
  readonly recording: () => Promise<boolean>;
  readonly rules: DaemonApprovalRuleTiersReader;
  readonly account: () => Promise<{
    accountId: string;
    organizationIds: readonly string[];
  } | null>;
  readonly reviews?: () => Promise<DaemonReviewPublisher | undefined>;
}

type Attempt = PipelineReviewAttempt & {
  readonly session: LedgerChatToolsSession;
  readonly transitionKey: string;
};

const ledgerJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);
function answer(value: WorkerPipelineOwnerResult): PipelineOwnerSettlement {
  return { result: { status: 'owner', value } };
}
const unavailable = answer({ kind: 'ledger.open', attempt: null });
const refused = answer({
  kind: 'ledger.operation',
  outcome: { kind: 'refused', error: { reason: 'WRITER_UNAVAILABLE' } },
});

type Launch = {
  params: Pick<
    PipelineHostLaunch['params'],
    | 'executionId'
    | 'owner'
    | 'workspaceId'
    | 'worktreeId'
    | 'runScope'
    | 'pipelineId'
  >;
  launch: Pick<
    PipelineHostLaunch['launch'],
    'cwd' | 'repoPath' | 'executionCheckoutRoot' | 'secretEnv' | 'pipeline'
  >;
};

function stepKey(
  request: WorkerPipelineHostRequest,
  attempt = request.attempt,
): string {
  return JSON.stringify([
    request.jobId,
    request.stepId,
    attempt,
    request.iteration,
  ]);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function admittedStep(jobs: unknown, jobId: string, stepId: string): boolean {
  if (!record(jobs) || !Object.prototype.hasOwnProperty.call(jobs, jobId))
    return false;
  const job = jobs[jobId];
  return (
    record(job) &&
    Array.isArray(job.steps) &&
    job.steps.some(
      (step: unknown) =>
        record(step) &&
        step.id === stepId &&
        step.uses === 'builtin/agent-prompt',
    )
  );
}

async function admission(
  ports: PipelineLedgerPorts,
  { params, launch }: Launch,
): Promise<{
  accountId: string | null;
  owner: LedgerGlobalOwner;
  task: LedgerChatScope | null;
} | null> {
  const { workspaceId, worktreeId, runScope } = params;
  const parsed = parseLedgerGlobalOwner(params.owner);
  if (!parsed.ok) return null;
  const { owner } = parsed;
  const account = await ports.account();
  const organizationId =
    owner.kind === 'organization' ? owner.organizationId : undefined;
  if (organizationId && !account?.organizationIds.includes(organizationId))
    return null;
  const accountId = account?.accountId ?? null;
  if (runScope === 'global') {
    return workspaceId === null && worktreeId === null
      ? { accountId, owner, task: null }
      : null;
  }
  if (
    !workspaceId ||
    !isSafeLedgerContainerId(workspaceId) ||
    workspaceId === APP_ADVISOR_PROJECT_ID ||
    workspaceId === PIPELINE_EDITOR_PROJECT_ID ||
    SENTINEL_CHAT_PROJECT_IDS.has(workspaceId)
  )
    return null;
  if (runScope === 'directory' && !worktreeId) {
    const project = await pipelineProjectRunRoot({
      workspaceId,
      owner: params.owner,
      paths: [
        launch.cwd,
        ...(launch.repoPath === undefined ? [] : [launch.repoPath]),
      ],
      dataRoot: ports.dataRoot,
      resolveScope: ports.resolveScope,
      owners: ports.owners,
    });
    if (project.kind === 'refused') return null;
    if (project.kind === 'project') return { accountId, owner, task: null };
  }
  const scope = {
    workspaceId,
    ...(worktreeId && { worktreeId }),
    ...(organizationId && { organizationId }),
  };
  const dependencies = await ports.resolveScope(scope, 'roots');
  if (dependencies.organizationId !== organizationId) return null;
  const catalog = await readFilesystemScope(scope, dependencies, 'roots');
  if (!worktreeId)
    return runScope === 'directory' ? { accountId, owner, task: null } : null;
  if (
    runScope !== 'worktree' ||
    !isSafeLedgerContainerId(worktreeId) ||
    !catalog.containerCreatedAt ||
    catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.kind === 'standalone'
  )
    return null;
  const task: LedgerChatScope = {
    container: { kind: 'code_worktree', workspaceId, worktreeId },
    containerCreatedAt: catalog.containerCreatedAt,
  };
  return { accountId, owner, task };
}

export async function preparePipelineLedger(
  ports: PipelineLedgerPorts,
  start: Launch,
): Promise<PipelineOwnerRunAuthority['ledger']> {
  const { params, launch } = start;
  const admitted = await admission(ports, start).catch(() => null);
  if (!admitted) return undefined;
  const { accountId, owner, task } = admitted;
  const { executionId, workspaceId, worktreeId } = params;
  const projectId = workspaceId ?? 'pipeline';
  const jobs = launch.pipeline.jobs;
  const folder = launch.executionCheckoutRoot ?? launch.cwd;
  const secrets = Object.values(launch.secretEnv ?? {})
    .flatMap(runSecretRedactionValues)
    .filter((value) => value.length >= 6);
  if (
    [executionId, workspaceId, worktreeId].some(
      (id) => id && redactValues(id, secrets) !== id,
    )
  )
    return undefined;
  const { ledger } = ports;
  const attempts = new Map<string, Attempt>();
  const opened = new Map<string, string | null>();
  let disposed = false;

  const stillAdmitted = async (): Promise<boolean> =>
    !disposed && isDeepStrictEqual(admitted, await admission(ports, start));

  const reviews =
    ports.reviews && owner.kind === 'personal' && workspaceId && accountId
      ? createPipelineStepReviews({
          executionId,
          projectId,
          accountId,
          dataRoot: ports.dataRoot,
          rules: (project) => ports.rules(project),
          bind: ports.reviews,
          admitted: async () => {
            if (!(await stillAdmitted())) return false;
            const project = await ports.resolveScope(
              { workspaceId, ...(worktreeId && { worktreeId }) },
              'roots',
            );
            return project.organizationId === undefined && !disposed;
          },
          redact: (value) =>
            disposed ? null : { value: redactStructuredValue(value, secrets) },
        })
      : undefined;

  async function current(): Promise<boolean> {
    if (
      !ledger.enabled() ||
      !(await ports.recording()) ||
      !(await stillAdmitted())
    )
      return false;
    if (task) {
      const bound = await ledger.scopes.find(
        task.container,
        task.containerCreatedAt,
      );
      if (bound && bound.accountId !== accountId) return false;
    }
    return !disposed;
  }

  function close(key: string, attempt: Attempt, paused: boolean): void {
    attempts.delete(key);
    attempt.ended.abort();
    attempt.session.dispose();
    if (!paused && workspaceId && worktreeId) {
      void notifyLedgerSessionEnded({
        target: { projectId: workspaceId, worktreeId },
        actor: { kind: 'pipeline_agent', originKey: attempt.agentSessionId },
        recipient: { kind: 'user' },
        reason: 'pipeline_step_finished',
        transitionKey: attempt.transitionKey,
        transitionAt: new Date().toISOString(),
      }).catch(() => undefined);
    }
  }

  async function settle(
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ): Promise<PipelineOwnerSettlement | undefined> {
    WorkerPipelineHostRequestSchema.parse(request);
    const action = request.request;
    if (
      disposed ||
      signal.aborted ||
      request.executionId !== executionId ||
      request.owner !== params.owner ||
      request.childExecutionId !== null
    )
      return undefined;
    const step = stepKey(request);
    if (action.action === 'owner.ledger.open') {
      const predecessor = action.predecessorAgentSessionId;
      if (
        opened.has(step) ||
        !admittedStep(jobs, request.jobId, request.stepId) ||
        action.logicalJobId !== request.jobId ||
        (predecessor !== undefined &&
          predecessor !== opened.get(stepKey(request, request.attempt - 1))) ||
        action.physicalJobId !== request.jobId ||
        action.stepId !== request.stepId ||
        action.attempt !== request.attempt ||
        action.iteration !== request.iteration ||
        action.attempt < 1 ||
        action.resumedAgentSessionId !== undefined ||
        action.checkpointId !== undefined ||
        (action.pipelineId !== undefined &&
          action.pipelineId !== params.pipelineId) ||
        action.harness === 'opencode' ||
        (action.harness === 'claude' && action.permissionPreset === 'plan') ||
        !headlessLedgerToolAllowed(
          action.permissionPreset,
          'search_ledger_entries',
        ) ||
        redactValues(step, secrets) !== step
      )
        return unavailable;
      const agentSessionId = randomUUID();
      opened.set(step, agentSessionId);
      if (!(await current()) || signal.aborted) return unavailable;
      const scope = await ledger.local(() =>
        task
          ? ledger.scopes.resolve(task.container, task.containerCreatedAt)
          : ledger.scopes.resolveGlobal(owner),
      );
      if (
        scope.accountId !== accountId ||
        !(await current()) ||
        signal.aborted ||
        opened.get(step) !== agentSessionId
      )
        return unavailable;
      const createdAt = async (): Promise<string | null> => {
        if (scope.container.kind !== 'global') return scope.containerCreatedAt;
        const found = await ledger.scopes.findGlobal(
          scope.container.owner,
          accountId,
        );
        return found?.containerCreatedAt ?? null;
      };
      const host: LedgerToolsHost = {
        dispatcher: () => ledger.dispatcher,
        agentDispatcher: (dispatcher) => dispatcher,
        registry: () => ledger.registry,
        caller: (principalId) => ({
          principalId,
          clientInstanceId: 'pipeline-host',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'daemon',
          grants: [LEDGER_GRANTS.read, LEDGER_GRANTS.write],
        }),
        systemPrompt: () =>
          buildLedgerToolPrompt(action.harness, {
            pipelineAgent: true,
            globalScope: scope.container.kind === 'global',
            planModeException: false,
          }),
        isFlagEnabled: ledger.enabled,
        isRecordingEnabled: current,
        workspaceType: () => null,
        containerCreatedAt: createdAt,
        chatTitle: () => Promise.resolve(null),
        databaseMayExist: () => Promise.resolve(true),
      };
      const key = randomUUID();
      const ended = new AbortController();
      const name = action.pipelineName?.trim()
        ? `${action.stepName} · ${action.pipelineName.trim()}`
        : action.stepName;
      const displayName =
        action.attempt > 1 ? `${name} (attempt ${action.attempt})` : name;
      const session = new LedgerChatToolsSession({
        host,
        scope,
        harness: action.harness,
        target: {
          projectId,
          worktreeId: worktreeId ?? executionId,
          chatId: `pipeline:${executionId}`,
        },
        readSettings: (): LedgerChatSettings => ({
          model: action.model ? redactValues(action.model, secrets) : null,
          thinkingEffort: action.thinkingEffort
            ? redactValues(action.thinkingEffort, secrets)
            : null,
          planMode: action.permissionPreset === 'plan',
          mode: action.permissionPreset,
        }),
        pipelineAgent: {
          executionId,
          agentSessionId,
          physicalJobId: action.physicalJobId,
          logicalJobId: redactValues(action.logicalJobId, secrets),
          stepId: action.stepId,
          attempt: action.attempt,
          iteration: action.iteration,
          ...(action.predecessorAgentSessionId && {
            predecessorAgentSessionId: action.predecessorAgentSessionId,
          }),
          displayName: redactValues(displayName, secrets),
          secretValues: secrets,
          isLive: (): boolean => !ended.signal.aborted && !disposed,
        },
      });
      attempts.set(key, {
        session,
        agentSessionId,
        step,
        reviewStep: JSON.stringify([
          request.jobId,
          request.stepId,
          request.iteration,
        ]),
        ended,
        harness: action.harness,
        preset: action.permissionPreset,
        transitionKey: `pipeline:${executionId}:${action.physicalJobId}:${action.stepId}:${action.attempt}`,
      });
      return answer({
        kind: 'ledger.open',
        attempt: {
          attemptKey: key,
          agentSessionId,
          instructions: redactValues(session.systemPrompt(), secrets),
        },
      });
    }
    if (
      action.action !== 'owner.ledger.operation' &&
      action.action !== 'owner.ledger.close' &&
      action.action !== 'owner.agentActions.open'
    )
      return undefined;
    const attempt = attempts.get(action.attemptKey);
    if (!attempt || attempt.step !== step) return undefined;
    if (action.action === 'owner.agentActions.open')
      return answer(
        reviews && action.cwd
          ? await reviews.open(
              attempt,
              await admitPipelinePath(action.cwd, [
                await verifiedPipelineRoot(folder),
              ]),
            )
          : NO_STEP_REVIEWS,
      );
    if (action.action === 'owner.ledger.close') {
      close(action.attemptKey, attempt, action.outcome.kind === 'paused');
      return answer({ kind: 'ledger.close' });
    }
    if (!action.cwd) return refused;
    const live = AbortSignal.any([signal, attempt.ended.signal]);
    const cwd = await admitPipelinePath(action.cwd, [
      await verifiedPipelineRoot(folder),
    ]);
    const tool =
      action.operation === 'core.ledger.entry.add'
        ? 'add_ledger_entry'
        : action.operation === 'core.ledger.entry.update'
          ? 'update_ledger_entry'
          : 'search_ledger_entries';
    const check = ledgerToolApprovalTarget(attempt.harness, tool);
    const tiers = await ports.rules(projectId);
    if (
      tiers.unreadable.length !== 0 ||
      !headlessLedgerToolAllowed(attempt.preset, tool) ||
      evaluateDaemonApproval(
        { check, workspaceRoot: cwd },
        {
          tiers,
          sessionRules: [
            {
              id: randomUUID(),
              behavior: 'allow',
              target: check,
              createdAt: new Date().toISOString(),
              origin: 'settings',
            },
          ],
        },
      ) !== 'allow' ||
      live.aborted
    )
      return refused;
    try {
      const masked = redactStructuredValue(action.params, secrets);
      if (
        record(action.params) &&
        (!record(masked) ||
          !isDeepStrictEqual(action.params._meta, masked._meta))
      )
        return refused;
      const value = await ledger.local(() =>
        attempt.session.operatePipeline(action.operation, masked, live),
      );
      if (!(await current()) || live.aborted) return refused;
      const result = ledgerJson.parse(redactStructuredValue(value, secrets));
      return answer({
        kind: 'ledger.operation',
        outcome: { kind: 'result', result },
      });
    } catch (error) {
      if (
        !(error instanceof CanopyOperationError) ||
        !(await current()) ||
        live.aborted
      )
        return refused;
      const details = LedgerErrorDetailsSchema.safeParse(
        redactStructuredValue(error.payload.details, secrets),
      );
      return details.success
        ? answer({
            kind: 'ledger.operation',
            outcome: { kind: 'refused', error: details.data },
          })
        : refused;
    }
  }

  return {
    answer: async (request, signal) => {
      if (request.request.action === 'owner.agentActions.call') {
        if (
          request.executionId !== executionId ||
          request.owner !== params.owner ||
          request.childExecutionId !== null
        )
          return undefined;
        const result = await reviews
          ?.call(stepKey(request), request.request, signal)
          .catch(() => undefined);
        return result && answer(result);
      }
      try {
        const remaining = Date.parse(request.deadlineAt) - Date.now();
        if (!(remaining > 0)) throw new Error('Ledger request expired');
        const live = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.min(remaining, 2147483647)),
        ]);
        const result = await settle(request, live);
        if (!disposed && !live.aborted && result) return result;
      } catch {}
      if (request.request.action === 'owner.ledger.open') return unavailable;
      if (request.request.action === 'owner.ledger.operation') return refused;
      return undefined;
    },
    retireStep: (request) => {
      if (
        request.executionId !== executionId ||
        request.childExecutionId !== null
      )
        return;
      const step = stepKey(request);
      opened.set(step, null);
      for (const [key, attempt] of attempts)
        if (attempt.step === step) close(key, attempt, false);
    },
    dispose: () => {
      disposed = true;
      for (const [key, attempt] of attempts) close(key, attempt, false);
      opened.clear();
      secrets.length = 0;
    },
  };
}
