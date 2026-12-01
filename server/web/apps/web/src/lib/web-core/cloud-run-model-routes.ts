// ---------------------------------------------------------------------------
// Model routes for cloud runs (CAN-6375, plan CP-68).
//
// A cloud run's model step asks its owner, the web core, for a route with
// `owner.model.routing` (or `owner.model.invocation`), and gives it back with
// `owner.model.release`. The web core answers as desktop's Electron main does
// (`pipeline-owner-requests.ts`), with one difference (P9): the answer names
// the route by a non-secret `routeId`, never a URL or key, since nothing
// secret crosses the relay. The runner resolves the id with the AI Credits
// session its bootstrap activation carries (`pipelineRunnerOwnerRoutes`).
//
// - **The session.** One AI Credits session per run, `pipeline-run:<id>`,
//   with `llm-proxy` and `mcp-proxy` scopes and the run's credit ceiling.
//   Each runner incarnation gets its own key for it (a rotation of the same
//   session), so spend and the ceiling carry across incarnations. The proxy
//   bills it to the run's owner (`resolveVerifiedWorkOwner`).
// - **Routes.** Each answer records the route under the run with the step it
//   is for, read from the request's `routeSessionId`: a model step asks with
//   `jobId` and `stepId` `_run`, so only the session id names the step and
//   attempt. The LLM proxy reads the route id from the step's requests
//   (`x-canopy-pipeline-route`) and tags its usage with the run, job, step
//   and attempt.
// - **No route.** A model the run's catalog doesn't hold for the step's
//   harness, one the owner's policy blocks, or a run without an AI Credits
//   session answers `override: null`: the step has no route and pauses as an
//   authentication failure. Exhausting the session's ceiling answers the
//   step's calls with `session_budget_exhausted`, which pauses it as
//   `credits_depleted`.
//
// A run's requests are answered one at a time, in the order they arrive, as
// the host raises them.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_DEFAULT_STEP_MODEL,
  cloudModelGatewayIdOf,
  type CloudModelContext,
} from '@canopy/pipeline-interop/cloud-model-preflight';
import { coworkSessions } from '@/hosted/registry';
import type { ServerPorts } from '@/lib/hosted-ports/server';
import { loggerFor } from '@/lib/logger';
import type { CloudOwnerAnswers } from './cloud-run-plans';
import { cloudRunAiCreditsSessionId } from './cloud-run-session-id';
import { webCoreCauseLogField } from './log-cause';

/** Where a route's usage is attributed: the step and attempt it was for. */
export interface CloudRunRouteAttribution {
  readonly operationId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
}

/** One route the web core issued to a run's model step. */
export interface CloudRunModelRoute extends CloudRunRouteAttribution {
  readonly routeId: string;
  /** The run's AI Credits session: only its key may use the route. */
  readonly sessionId: string;
  readonly routeSessionId: string;
  readonly provider: 'claude' | 'codex';
  readonly model: string;
}

/** The routes the web core issued; `web_core_cloud_run_model_routes` in production. */
export interface CloudRunModelRouteStore {
  record(route: CloudRunModelRoute): Promise<void>;
  /** Releases the routes a step's route session holds. */
  release(operationId: string, routeSessionId: string): Promise<void>;
  /** A route's attribution, while its session holds it unreleased; else null. */
  attribution(
    sessionId: string,
    routeId: string,
  ): Promise<CloudRunRouteAttribution | null>;
}

/** A new route id: `route_` and 32 URL-safe characters, never a credential. */
export function newCloudRunRouteId(): string {
  return `route_${randomBytes(24).toString('base64url')}`;
}

const STEP_SESSION_PART = /^[A-Za-z0-9_.-]{1,512}$/;
const COUNT = /^\d{1,9}$/;

/**
 * The job, step and attempt a step's route session names. The step runner's
 * is `pipeline:<run>:<job>[:<child>]:<step>:<attempt>:<iteration>:<recovery>`
 * and the Codex runner's `pipeline:<run>:<job>[:<child>]:<step>:<attempt>`;
 * anything else, such as a session the owner minted, names no step.
 */
export function cloudRunRouteStepOf(
  executionId: string,
  routeSessionId: string,
): { jobId: string; stepId: string; attempt: number } | null {
  const prefix = `pipeline:${executionId}:`;
  if (!routeSessionId.startsWith(prefix)) return null;
  const parts = routeSessionId.slice(prefix.length).split(':');
  if (!parts.every((part) => STEP_SESSION_PART.test(part))) return null;
  const counted = (from: number): boolean =>
    parts.slice(from).every((part) => COUNT.test(part));
  // The step runner's form ends in three counts, the Codex runner's in one.
  const tail =
    (parts.length === 5 || parts.length === 6) && counted(parts.length - 3)
      ? 3
      : (parts.length === 3 || parts.length === 4) && counted(parts.length - 1)
        ? 1
        : null;
  if (tail === null) return null;
  const jobId = parts[0];
  const stepId = parts[parts.length - tail - 1];
  const attempt = Number(parts[parts.length - tail]);
  if (jobId === undefined || stepId === undefined) return null;
  return { jobId, stepId, attempt };
}

/** What a run's model answers read. */
export interface CloudRunModelRouting {
  /** The run's operation id, which is its execution id on its runner. */
  readonly executionId: string;
  /**
   * Whether the runner incarnation holds an AI Credits session. Without one
   * no route can resolve, so none is issued.
   */
  readonly aiCredits: boolean;
  /**
   * The run owner's cloud catalog and model policy, read on each request
   * (`WEB_CORE_CLOUD_RUN_MODEL_SOURCE`), so a policy change reaches the next
   * step.
   */
  readonly models: () => Promise<CloudModelContext>;
  /**
   * Whether an execution is a child run recorded under this run (CAN-6868):
   * a child's steps route under its own id. Without it, only the run's own
   * sessions are answered.
   */
  readonly childOf?: (executionId: string) => Promise<boolean>;
}

const log = loggerFor('web-core');

const FOREIGN_ROUTE = 'This route session belongs to another workflow run.';
const UNANSWERED = "The cloud couldn't route this workflow step's model.";

function failure(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

function owner(value: WorkerPipelineOwnerResult): WorkerPipelineHostResult {
  return { status: 'owner', value };
}

/**
 * The model a step runs on its route: the one it names, or the default a
 * step that names none runs (`CLOUD_DEFAULT_STEP_MODEL`), as the catalog's
 * gateway id (a desktop id or alias such as `sonnet` maps to its pinned
 * one, as preflight maps it), when the run's catalog holds it for the
 * step's harness and the owner's policy allows it. Null otherwise.
 */
export function cloudRunRoutedModel(
  models: CloudModelContext,
  harness: 'claude' | 'codex',
  model: string | undefined,
): string | null {
  const modelId = cloudModelGatewayIdOf(model ?? CLOUD_DEFAULT_STEP_MODEL);
  const chosen = models.catalog.find(
    (option) =>
      option.modelId === modelId &&
      option.harness === harness &&
      !models.isBlocked(option.modelId),
  );
  return chosen?.modelId ?? null;
}

/**
 * The web core's answers to one run's `owner.model.invocation`, `routing`
 * and `release`. Use one per run. Never throws: a store failure settles as a
 * redacted failure, which the step treats as no route.
 */
export function cloudRunModelAnswers(
  run: CloudRunModelRouting,
  routes: CloudRunModelRouteStore,
): CloudOwnerAnswers {
  const executionId = run.executionId.toLowerCase();
  const sessionId = cloudRunAiCreditsSessionId(executionId);
  /**
   * The execution whose route sessions a request may use: the run's, or a
   * child run recorded under it (CAN-6868). Null for any other.
   */
  const sessionOwnerOf = async (
    request: WorkerPipelineHostRequest,
  ): Promise<string | null> => {
    // A child's request names the child beside its run (CAN-6868).
    const requested = (
      request.childExecutionId ?? request.executionId
    ).toLowerCase();
    if (requested === executionId) return executionId;
    return (await run.childOf?.(requested)) === true ? requested : null;
  };
  // The run's requests, one at a time in arrival order.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (
    answer: () => Promise<WorkerPipelineHostResult>,
  ): Promise<WorkerPipelineHostResult> => {
    const result = queue.then(answer).catch(() => failure(UNANSWERED));
    queue = result;
    return result;
  };

  /**
   * Issues a route for the step a request names, or null when the step has
   * no route. A session of another run is refused.
   */
  const issue = async (
    request: WorkerPipelineHostRequest,
    harness: 'claude' | 'codex',
    model: string | undefined,
    requested: string | undefined,
  ): Promise<{ routeId: string; model: string } | null | 'foreign'> => {
    // A child's step routes under the child's own id, on the run's session.
    const target = await sessionOwnerOf(request);
    if (target === null) return 'foreign';
    // The step's own session, or one the owner mints, as desktop does.
    const routeSessionId =
      requested ?? `pipeline:${target}:owner:${randomUUID()}`;
    if (!routeSessionId.startsWith(`pipeline:${target}:`)) return 'foreign';
    if (!run.aiCredits) return null;
    const routed = cloudRunRoutedModel(await run.models(), harness, model);
    if (routed === null) return null;
    const step = cloudRunRouteStepOf(target, routeSessionId) ?? {
      jobId: request.jobId,
      stepId: request.stepId,
      attempt: request.attempt,
    };
    const routeId = newCloudRunRouteId();
    await routes.record({
      routeId,
      sessionId,
      routeSessionId,
      operationId: target,
      ...step,
      provider: harness,
      model: routed,
    });
    return { routeId, model: routed };
  };

  return {
    'owner.model.routing': (request) =>
      serial(async () => {
        const action = request.request;
        if (action.action !== 'owner.model.routing') return failure(UNANSWERED);
        const route = await issue(
          request,
          action.provider,
          action.model,
          action.routeSessionId,
        );
        if (route === 'foreign') return failure(FOREIGN_ROUTE);
        return owner({
          kind: 'model.routing',
          override:
            route === null
              ? null
              : {
                  provider: action.provider,
                  model: route.model,
                  modelGatewayRouted: false,
                  accountProxyRouted: false,
                  routeId: route.routeId,
                },
        });
      }),
    'owner.model.invocation': (request) =>
      serial(async () => {
        const action = request.request;
        if (action.action !== 'owner.model.invocation')
          return failure(UNANSWERED);
        const route = await issue(
          request,
          action.harness,
          action.model,
          action.routeSessionId,
        );
        if (route === 'foreign') return failure(FOREIGN_ROUTE);
        // Without a route the step runs its harness unrouted, so it has no
        // credentials and pauses as an authentication failure.
        return owner({
          kind: 'model.invocation',
          source: 'ai-gateway',
          harness: action.harness,
          runtimeModel: route?.model ?? action.model ?? '',
          aiCreditsRouted: route !== null,
          modelGatewayRouted: false,
          accountProxyRouted: false,
          ...(route !== null ? { routeId: route.routeId } : {}),
        });
      }),
    'owner.model.release': (request) =>
      serial(async () => {
        const action = request.request;
        if (action.action !== 'owner.model.release') return failure(UNANSWERED);
        // A peer cannot release a route this run did not issue.
        const target = await sessionOwnerOf(request);
        if (
          target !== null &&
          action.routeSessionId.startsWith(`pipeline:${target}:`)
        )
          await routes.release(target, action.routeSessionId);
        return owner({ kind: 'model.release' });
      }),
  };
}

// ---------------------------------------------------------------------------
// The run owner's model policy (CP-68 part 2).
//
// The step runner checks a model step's model against the organization
// model policy before it runs it (`owner.model.policy`), and reports a model
// it refused (`owner.model.policyRefusal`). The web core answers both from
// the run owner's policy and gateway enforcement, as cloud chats and cloud
// run preflight apply them (`cloudRunModelCheck`), so a model blocked after
// the run started is refused at step time. Mod admission
// (`owner.claude.modAdmission`) is answered on the runner and never raised
// to the web core (CAN-6161); if it ever is, Mods are off for the run.
// ---------------------------------------------------------------------------

/** The run owner's model policy, as the policy answers read it. */
export interface CloudRunModelPolicy {
  /** Whether the owner's organization enforces a model policy or its gateway. */
  readonly active: boolean;
  /** Whether the policy blocks a catalog (gateway) model id. */
  readonly isBlocked: (modelId: string) => boolean;
}

/** A model the step runner refused for the run owner's policy. */
export interface CloudRunModelRefusal {
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly modelId: string;
}

export interface CloudRunModelPolicyRun {
  readonly executionId: string;
  /** The run owner's policy, read on each request, so a change reaches the next step. */
  readonly policy: () => Promise<CloudRunModelPolicy>;
  /** Records a refusal, as desktop's session diagnostic does. */
  readonly recordRefusal?: (refusal: CloudRunModelRefusal) => void;
}

const POLICY_UNREADABLE =
  "The cloud couldn't check the organization model policy.";

/** The web core's diagnostic for a refused model: a structured warning. */
function logModelRefusal(refusal: CloudRunModelRefusal): void {
  log.warn('cloud run model refused by policy', {
    kind: 'model_policy_refused',
    ...refusal,
  });
}

/**
 * The web core's answers to one run's `owner.model.policy`,
 * `owner.model.policyRefusal` and `owner.claude.modAdmission`. Never
 * throws: a policy that can't be read settles as a redacted failure, which
 * the step runner treats as it treats desktop's.
 */
export function cloudRunModelPolicyAnswers(
  run: CloudRunModelPolicyRun,
): CloudOwnerAnswers {
  const recordRefusal = run.recordRefusal ?? logModelRefusal;
  return {
    'owner.model.policy': async (request) => {
      const action = request.request;
      if (action.action !== 'owner.model.policy') return failure(UNANSWERED);
      try {
        const policy = await run.policy();
        const answer =
          action.check === 'blocked' && action.modelId !== undefined
            ? policy.isBlocked(cloudModelGatewayIdOf(action.modelId))
            : policy.active;
        return owner({ kind: 'model.policy', answer });
      } catch (error) {
        // The step sees only a redacted failure and no caller logs this one.
        log.warn('cloud run model policy unreadable', {
          executionId: run.executionId,
          // A `CoreApiError` message quotes Core's response: never logged.
          error: webCoreCauseLogField(error),
        });
        return failure(POLICY_UNREADABLE);
      }
    },
    'owner.model.policyRefusal': async (request) => {
      const action = request.request;
      if (action.action !== 'owner.model.policyRefusal')
        return failure(UNANSWERED);
      try {
        recordRefusal({
          executionId: run.executionId.toLowerCase(),
          jobId: request.jobId,
          stepId: request.stepId,
          modelId: action.modelId,
        });
      } catch {
        // A diagnostic never fails the step.
      }
      return owner({ kind: 'model.policyRefusal' });
    },
    'owner.claude.modAdmission': async () =>
      owner({ kind: 'claude.modAdmission', context: null }),
  };
}

// ---------------------------------------------------------------------------
// The run's AI Credits session.
// ---------------------------------------------------------------------------

/** What the runner incarnation's activation carries (`aiCredits`). */
export interface CloudRunAiCreditsSession {
  readonly proxyOrigin: string;
  /** The session key. Hand it only to the activation, never to a record or log. */
  readonly token: string;
  readonly ceilingCredits: number;
  readonly expiresAt: string;
}

export interface CloudRunAiCreditsSessionInput {
  readonly operationId: string;
  /** The incarnation's lease epoch: each one gets its own key. */
  readonly leaseEpoch: number;
  /** The person whose AI Credits account holds the session: the run's initiator. */
  readonly billingUserExternalId: string;
  /**
   * The incarnation's credential lifetime: the key lasts as long. Both are
   * the credential's own, so a resend for the incarnation asks the same mint.
   */
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  /** The run's spend cap; the session default until CP-52 sets one per run. */
  readonly ceilingCredits?: number;
  /** The web origin whose LLM proxy the steps call; `BETTER_AUTH_URL`'s by default. */
  readonly proxyOrigin?: string;
  readonly now?: Date;
}

/** The session mint, as the cowork session endpoint runs it. */
export type CloudRunSessionMint = ServerPorts['coworkSessions']['mint'];

/** The web origin the deployment serves, from `BETTER_AUTH_URL`. */
export function cloudRunProxyOrigin(): string | null {
  const configured = process.env.BETTER_AUTH_URL;
  if (!configured) return null;
  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

/**
 * Mints the incarnation's key for the run's AI Credits session, or null when
 * the run can't have one: no proxy origin, or no funded AI Credits for its
 * owner. A run without one gets no model routes. A resend for the same
 * incarnation answers the same key (the mint's versioned idempotency).
 */
export async function mintCloudRunAiCreditsSession(
  input: CloudRunAiCreditsSessionInput,
  mint: CloudRunSessionMint = productionSessionMint,
): Promise<CloudRunAiCreditsSession | null> {
  const proxyOrigin = input.proxyOrigin ?? cloudRunProxyOrigin();
  if (proxyOrigin === null) return null;
  const now = input.now ?? new Date();
  if (input.expiresAt.getTime() <= now.getTime()) return null;
  // From the credential's lifetime, never the clock: the mint's replay
  // compares every field, so a resend must ask for the same TTL. A replay
  // answers the first key with its own expiry.
  const ttlSeconds = Math.floor(
    (input.expiresAt.getTime() - input.issuedAt.getTime()) / 1_000,
  );
  if (ttlSeconds <= 0) return null;
  const operationId = input.operationId.toLowerCase();
  // `hpt1_` and 59 hex characters: the mint's replayable key format.
  const idempotencyKey = `hpt1_${createHash('sha256')
    .update(`cloud-run-ai-credits\0${operationId}\0${input.leaseEpoch}`)
    .digest('hex')
    .slice(0, 59)}`;
  const minted = await mint(
    {
      userExternalId: input.billingUserExternalId,
      coreSessionId: cloudRunAiCreditsSessionId(operationId),
      ttlSeconds,
      ...(input.ceilingCredits !== undefined
        ? { ceilingCredits: input.ceilingCredits }
        : {}),
    },
    idempotencyKey,
  );
  return minted === null
    ? null
    : {
        proxyOrigin,
        token: minted.token,
        ceilingCredits: minted.ceilingCredits,
        expiresAt: minted.expiresAt,
      };
}

// A static named import: the entry loads the mint service only on first use,
// and a bundle keeps only the port groups it names (a dynamic import of the
// entry would keep every group, including the root layout's).
const productionSessionMint: CloudRunSessionMint = (body, idempotencyKey) =>
  coworkSessions.mint(body, idempotencyKey);

/** The production store: `web_core_cloud_run_model_routes`. */
export const PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE: CloudRunModelRouteStore = {
  async record(route) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.webCoreCloudRunModelRoute.create({
      data: {
        routeId: route.routeId,
        sessionId: route.sessionId,
        operationId: route.operationId,
        routeSessionId: route.routeSessionId,
        jobId: route.jobId,
        stepId: route.stepId,
        attempt: route.attempt,
        provider: route.provider,
        model: route.model,
      },
    });
  },
  async release(operationId, routeSessionId) {
    const { prisma } = await import('@/lib/prisma');
    await prisma.webCoreCloudRunModelRoute.updateMany({
      where: { operationId, routeSessionId, releasedAt: null },
      data: { releasedAt: new Date() },
    });
  },
  async attribution(sessionId, routeId) {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.webCoreCloudRunModelRoute.findUnique({
      where: { routeId },
      select: {
        sessionId: true,
        operationId: true,
        jobId: true,
        stepId: true,
        attempt: true,
        releasedAt: true,
      },
    });
    return row === null || row.sessionId !== sessionId || row.releasedAt
      ? null
      : {
          operationId: row.operationId,
          jobId: row.jobId,
          stepId: row.stepId,
          attempt: row.attempt,
        };
  },
};
