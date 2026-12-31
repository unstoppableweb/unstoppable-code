import 'server-only';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { loggerFor } from '@/lib/logger';
import { withCloudRunId } from './cloud-run-telemetry';
import { prisma } from '@/lib/prisma';
import {
  PRISMA_CLOUD_RUN_PLAN_STORE,
  cloudRunPlanAnswers,
  type CloudOwnerAnswers,
  type CloudRunPlanStore,
} from './cloud-run-plans';
import {
  PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE,
  cloudRunModelAnswers,
  cloudRunModelPolicyAnswers,
  cloudRunProxyOrigin,
  type CloudRunModelRefusal,
  type CloudRunModelRouteStore,
} from './cloud-run-model-routes';
import {
  WEB_CORE_CLOUD_RUN_MODEL_SOURCE,
  type CloudRunModelCheck,
  type CloudRunModelSource,
} from './cloud-run-models';
import {
  cloudRunLedgerAnswers,
  type CloudRunLedgerWriter,
} from './cloud-run-ledger';
import type { CloudRunStartParams } from './cloud-run-service';
import { createCloudRunRedactionGuard } from './cloud-run-redaction';
import { isCloudRunChild } from './cloud-run-children';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';

const PLAN_WRITES = ['owner.plan.create', 'owner.plan.update'] as const;

const PLAN_CARRIES_SECRET =
  "This plan carries a secret value of the run, so it wasn't kept.";
const PLAN_UNGUARDED =
  "The cloud couldn't check this plan for the run's secret values, so it wasn't kept.";

function planRefused(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

function guardedPlanAnswers(
  answers: CloudOwnerAnswers,
  guardValues: readonly string[] | null,
): CloudOwnerAnswers {
  const guard =
    guardValues === null ? null : createCloudRunRedactionGuard(guardValues);
  const guarded: Record<string, CloudOwnerAnswers[keyof CloudOwnerAnswers]> =
    {};
  for (const action of PLAN_WRITES) {
    const answer = answers[action];
    if (answer === undefined) continue;
    guarded[action] = async (request: WorkerPipelineHostRequest) => {
      if (guard === null) return planRefused(PLAN_UNGUARDED);
      if (guard.carriesSecret(request.request))
        return planRefused(PLAN_CARRIES_SECRET);
      return answer(request);
    };
  }
  return { ...answers, ...guarded };
}

const log = withCloudRunId(loggerFor('cloud-run-supervisor'));

function guardedLedgerAnswers(
  answers: CloudOwnerAnswers,
  guardValues: readonly string[] | null,
): CloudOwnerAnswers {
  const open = answers['owner.ledger.open'];
  if (open === undefined || guardValues === null) return answers;
  const guard = createCloudRunRedactionGuard(guardValues);
  return {
    ...answers,
    'owner.ledger.open': async (request: WorkerPipelineHostRequest) =>
      guard.carriesSecret(request.request)
        ? { status: 'owner', value: { kind: 'ledger.open', attempt: null } }
        : open(request),
  };
}

const PERSON = /^user:([0-9a-f-]{36})$/i;

export interface CloudRunOwnerAnswerSources {
  readonly plans: CloudRunPlanStore;
  readonly routes: CloudRunModelRouteStore;
  readonly models: CloudRunModelSource;
  readonly userOf: (
    externalId: string,
  ) => Promise<{ readonly id: number; readonly externalId: string } | null>;
  readonly ledger?: CloudRunLedgerWriter;
  readonly childOf?: (runId: string, executionId: string) => Promise<boolean>;
}

export const PRISMA_CLOUD_RUN_OWNER_ANSWER_SOURCES: CloudRunOwnerAnswerSources =
  {
    plans: PRISMA_CLOUD_RUN_PLAN_STORE,
    routes: PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE,
    models: WEB_CORE_CLOUD_RUN_MODEL_SOURCE,
    childOf: (runId, executionId) => isCloudRunChild(runId, executionId),
    userOf: async (externalId) =>
      prisma.user.findUnique({
        where: { externalId },
        select: { id: true, externalId: true },
      }),
  };

export interface CloudRunOwnerAnswerInput {
  readonly operationId: string;
  readonly initiatorId: string | null;
  readonly start: CloudRunStartParams | null;
  readonly kept: {
    readonly guardValues: readonly string[];
    readonly aiCredits: boolean | null;
  } | null;
}

export async function cloudRunSupervisorOwnerAnswers(
  input: CloudRunOwnerAnswerInput,
  sources: CloudRunOwnerAnswerSources = PRISMA_CLOUD_RUN_OWNER_ANSWER_SOURCES,
): Promise<CloudOwnerAnswers> {
  const executionId = input.operationId;
  const childOf =
    sources.childOf === undefined
      ? undefined
      : (id: string): Promise<boolean> =>
          sources.childOf?.(executionId, id) ?? Promise.resolve(false);
  const person = PERSON.exec(input.initiatorId ?? '')?.[1]?.toLowerCase();
  const user = person === undefined ? null : await sources.userOf(person);
  const owner =
    input.start === null ? null : parseWorkspaceContext(input.start.owner);
  const check = async (): Promise<CloudRunModelCheck> => {
    if (user === null || owner === null)
      throw new Error('The run has no person or owner to read models for.');
    return sources.models(user.id, owner);
  };
  const aiCredits =
    input.kept?.aiCredits ?? (user !== null && cloudRunProxyOrigin() !== null);
  const refusalGuard =
    input.kept === null
      ? null
      : createCloudRunRedactionGuard(input.kept.guardValues);
  const recordRefusal = (refusal: CloudRunModelRefusal): void => {
    const shown = refusalGuard !== null && !refusalGuard.carriesSecret(refusal);
    log.warn('cloud run model refused by policy', {
      kind: 'model_policy_refused',
      runId: refusal.executionId,
      executionId: refusal.executionId,
      ...(shown
        ? {
            jobId: refusal.jobId,
            stepId: refusal.stepId,
            modelId: refusal.modelId,
          }
        : {}),
    });
  };
  return {
    ...guardedPlanAnswers(
      cloudRunPlanAnswers(
        {
          executionId,
          initiatorId: input.initiatorId,
          event: input.start?.event,
        },
        sources.plans,
      ),
      input.kept?.guardValues ?? null,
    ),
    ...cloudRunModelAnswers(
      {
        executionId,
        aiCredits,
        models: async () => (await check()).context,
        ...(childOf === undefined ? {} : { childOf }),
      },
      sources.routes,
    ),
    ...cloudRunModelPolicyAnswers({
      executionId,
      policy: async () => {
        const read = await check();
        return { active: read.policyActive, isBlocked: read.context.isBlocked };
      },
      recordRefusal: (refusal) => recordRefusal(refusal),
    }),
    ...guardedLedgerAnswers(
      cloudRunLedgerAnswers(
        {
          executionId,
          account: input.kept === null ? null : user,
          secretValues: input.kept?.guardValues ?? [],
          owner: input.start?.owner ?? null,
          ...(childOf === undefined ? {} : { childOf }),
        },
        sources.ledger,
      ).answers,
      input.kept?.guardValues ?? null,
    ),
  };
}
