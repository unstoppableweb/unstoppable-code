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

export interface CloudRunRouteAttribution {
  readonly operationId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
}

export interface CloudRunModelRoute extends CloudRunRouteAttribution {
  readonly routeId: string;
  readonly sessionId: string;
  readonly routeSessionId: string;
  readonly provider: 'claude' | 'codex';
  readonly model: string;
}

export interface CloudRunModelRouteStore {
  record(route: CloudRunModelRoute): Promise<void>;
  release(operationId: string, routeSessionId: string): Promise<void>;
  attribution(
    sessionId: string,
    routeId: string,
  ): Promise<CloudRunRouteAttribution | null>;
}

export function newCloudRunRouteId(): string {
  return `route_${randomBytes(24).toString('base64url')}`;
}

const STEP_SESSION_PART = /^[A-Za-z0-9_.-]{1,512}$/;
const COUNT = /^\d{1,9}$/;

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

export interface CloudRunModelRouting {
  readonly executionId: string;
  readonly aiCredits: boolean;
  readonly models: () => Promise<CloudModelContext>;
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

export function cloudRunModelAnswers(
  run: CloudRunModelRouting,
  routes: CloudRunModelRouteStore,
): CloudOwnerAnswers {
  const executionId = run.executionId.toLowerCase();
  const sessionId = cloudRunAiCreditsSessionId(executionId);
  const sessionOwnerOf = async (
    request: WorkerPipelineHostRequest,
  ): Promise<string | null> => {
    const requested = (
      request.childExecutionId ?? request.executionId
    ).toLowerCase();
    if (requested === executionId) return executionId;
    return (await run.childOf?.(requested)) === true ? requested : null;
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (
    answer: () => Promise<WorkerPipelineHostResult>,
  ): Promise<WorkerPipelineHostResult> => {
    const result = queue.then(answer).catch(() => failure(UNANSWERED));
    queue = result;
    return result;
  };

  const issue = async (
    request: WorkerPipelineHostRequest,
    harness: 'claude' | 'codex',
    model: string | undefined,
    requested: string | undefined,
  ): Promise<{ routeId: string; model: string } | null | 'foreign'> => {
    const target = await sessionOwnerOf(request);
    if (target === null) return 'foreign';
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

export interface CloudRunModelPolicy {
  readonly active: boolean;
  readonly isBlocked: (modelId: string) => boolean;
}

export interface CloudRunModelRefusal {
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly modelId: string;
}

export interface CloudRunModelPolicyRun {
  readonly executionId: string;
  readonly policy: () => Promise<CloudRunModelPolicy>;
  readonly recordRefusal?: (refusal: CloudRunModelRefusal) => void;
}

const POLICY_UNREADABLE =
  "The cloud couldn't check the organization model policy.";

function logModelRefusal(refusal: CloudRunModelRefusal): void {
  log.warn('cloud run model refused by policy', {
    kind: 'model_policy_refused',
    ...refusal,
  });
}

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
        log.warn('cloud run model policy unreadable', {
          executionId: run.executionId,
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
      } catch {}
      return owner({ kind: 'model.policyRefusal' });
    },
    'owner.claude.modAdmission': async () =>
      owner({ kind: 'claude.modAdmission', context: null }),
  };
}

export interface CloudRunAiCreditsSession {
  readonly proxyOrigin: string;
  readonly token: string;
  readonly ceilingCredits: number;
  readonly expiresAt: string;
}

export interface CloudRunAiCreditsSessionInput {
  readonly operationId: string;
  readonly leaseEpoch: number;
  readonly billingUserExternalId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly ceilingCredits?: number;
  readonly proxyOrigin?: string;
  readonly now?: Date;
}

export type CloudRunSessionMint = ServerPorts['coworkSessions']['mint'];

export function cloudRunProxyOrigin(): string | null {
  const configured = process.env.BETTER_AUTH_URL;
  if (!configured) return null;
  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

export async function mintCloudRunAiCreditsSession(
  input: CloudRunAiCreditsSessionInput,
  mint: CloudRunSessionMint = productionSessionMint,
): Promise<CloudRunAiCreditsSession | null> {
  const proxyOrigin = input.proxyOrigin ?? cloudRunProxyOrigin();
  if (proxyOrigin === null) return null;
  const now = input.now ?? new Date();
  if (input.expiresAt.getTime() <= now.getTime()) return null;
  const ttlSeconds = Math.floor(
    (input.expiresAt.getTime() - input.issuedAt.getTime()) / 1_000,
  );
  if (ttlSeconds <= 0) return null;
  const operationId = input.operationId.toLowerCase();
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

const productionSessionMint: CloudRunSessionMint = (body, idempotencyKey) =>
  coworkSessions.mint(body, idempotencyKey);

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
