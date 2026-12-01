// ---------------------------------------------------------------------------
// The owner requests a supervised cloud run's runner raises (CAN-6619 part 6,
// plan CP-19): what the web core answers for the run's owner on every runner
// attachment.
//
// - Plans (CAN-6327): the run's plan writes become revisions of the plan it
//   started from, or of the plan it keeps (`cloudRunPlanAnswers`).
// - Models (CAN-6375): routes for the run's model steps through its AI
//   Credits session, read against the owner's cloud catalog
//   (`cloudRunModelAnswers`), and the owner's model policy
//   (`cloudRunModelPolicyAnswers`), both read on each request so a policy
//   change reaches the next step.
// - Ledger (CAN-6422): the run's Feed attempts in its person's Ledger
//   (`cloudRunLedgerAnswers`), with the values the incarnation was handed
//   masked out of every entry.
//
// One set of answers serves an incarnation for its whole life: its plan
// writes stay in order, and its Ledger attempts outlive a relay
// reattachment. A worker that takes the run over builds its own, from the
// staging it restored; one without the staging opens no Ledger attempt (the
// step goes on without Feed tools) rather than write unmasked entries.
// ---------------------------------------------------------------------------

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

/** Plan writes, whose content a shared plan's readers would see. */
const PLAN_WRITES = ['owner.plan.create', 'owner.plan.update'] as const;

const PLAN_CARRIES_SECRET =
  "This plan carries a secret value of the run, so it wasn't kept.";
const PLAN_UNGUARDED =
  "The cloud couldn't check this plan for the run's secret values, so it wasn't kept.";

function planRefused(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

/**
 * Keeps a plan write only when it carries none of the values the
 * incarnation was handed: a plan revision is readable by the plan's team,
 * so a hosted secret a step wrote into it would leave the run. A worker
 * without the incarnation's staging can't check, and keeps none.
 */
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

/**
 * Opens no Ledger attempt whose request carries a value the incarnation was
 * handed: its step and job names become the attempt's actor, which the
 * Ledger's readers see. Without the values nothing opens anyway.
 */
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

/** The person a run belongs to: its initiator. */
const PERSON = /^user:([0-9a-f-]{36})$/i;

/** Where the answers read and write; tests substitute their own. */
export interface CloudRunOwnerAnswerSources {
  readonly plans: CloudRunPlanStore;
  readonly routes: CloudRunModelRouteStore;
  readonly models: CloudRunModelSource;
  /** The run's person's account, by their external id. */
  readonly userOf: (
    externalId: string,
  ) => Promise<{ readonly id: number; readonly externalId: string } | null>;
  /** The Ledger writer; the cloud writer when absent. */
  readonly ledger?: CloudRunLedgerWriter;
  /**
   * Whether an execution is a child run recorded under the run (CAN-6868),
   * whose model routes and Ledger attempts are then answered under its id.
   * None are when absent.
   */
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
  /** The run's recorded start, or null when it can't be read. */
  readonly start: CloudRunStartParams | null;
  /**
   * What the incarnation was handed, or null for an incarnation this worker
   * took over without its staging.
   */
  readonly kept: {
    /** Every value the incarnation was handed, masked out of Ledger entries. */
    readonly guardValues: readonly string[];
    /** Whether the incarnation holds an AI Credits session; null if unknown. */
    readonly aiCredits: boolean | null;
  } | null;
}

/** The answers one incarnation's runner gets for its owner requests. */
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
  // The owner's catalog and policy, read on each request.
  const check = async (): Promise<CloudRunModelCheck> => {
    if (user === null || owner === null)
      throw new Error('The run has no person or owner to read models for.');
    return sources.models(user.id, owner);
  };
  // Whether the incarnation was handed a session is kept with its staging;
  // without it, a run with a person on a deployment that mints sessions is
  // read as having one.
  const aiCredits =
    input.kept?.aiCredits ?? (user !== null && cloudRunProxyOrigin() !== null);
  // A refusal's diagnostic names what the runner sent: logged only once the
  // run's secret values are known not to be in it.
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
          // Without the values to mask, nothing is written.
          account: input.kept === null ? null : user,
          secretValues: input.kept?.guardValues ?? [],
          // The scope is the run's recorded owner, never the runner's word.
          owner: input.start?.owner ?? null,
          ...(childOf === undefined ? {} : { childOf }),
        },
        sources.ledger,
      ).answers,
      input.kept?.guardValues ?? null,
    ),
  };
}
