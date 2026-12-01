import 'server-only';
import { z } from 'zod';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunCapabilitiesSchema,
  cloudRunCapabilityLaunch,
  type CloudRunCapabilities,
} from './cloud-run-capabilities';
import {
  CloudRunChildModelScopeSchema,
  childModelScope,
  type CloudRunChildModelScope,
} from './cloud-run-child-models';
import type { CloudOwnerAnswer } from './cloud-run-plans';
import { WebCoreError, webCoreRefusalMessage } from './operations';

/*
 * A same-target child's own plugin collections and model aliases (CAN-6868
 * follow-up 3, part 2): the web core's answer to
 * `owner.pipeline.childCapabilities`.
 *
 * - The request comes before the child is recorded (its check runs before
 *   it starts), so it is checked against the execution whose step starts
 *   it: the run, or a child recorded under it.
 * - The child's definition is resolved as the run's person under the run's
 *   owner, as a start resolves its run's (`resolveChildCapabilities`), and
 *   refused as a start's is.
 * - The first answer for a child is recorded by its id within the run until
 *   the run is purged, so a resume on another incarnation gets the same
 *   collections, whose bundles are kept by digest.
 * - Nothing that carries a value the incarnation was handed is resolved or
 *   kept: the request and the resolved capabilities are checked against the
 *   incarnation's values first, and without them nothing is answered.
 * - Each answer delivers the collections' bundles to the runner that asked
 *   (`worker.pipeline.capabilities.import`, which only adds), before the
 *   child's steps can name them.
 * - The child's cloud models (CAN-7044): its record keeps its model scope,
 *   the part of its parent's choices under the step that starts it (the
 *   run's from its start, a child's from that child's record), and each
 *   answer carries the child's definition with those choices applied, or
 *   refuses the child when one of its model steps has none.
 */

/** What is recorded for a child: its collections and aliases, and its models. */
export interface CloudRunChildRecord {
  readonly capabilities: CloudRunCapabilities | null;
  /** Absent in a record kept before CAN-7044, whose child had no choices. */
  readonly models?: CloudRunChildModelScope | null;
}

/** What the answer reads and writes; the run service and records in production. */
export interface CloudRunChildCapabilityPorts {
  /** Whether `executionId` is a child run recorded under the run. */
  childOf(runId: string, executionId: string): Promise<boolean>;
  /**
   * The definition's collections and aliases, as the run's person under the
   * run's owner; null when it declares none. Refusals throw `WebCoreError`.
   */
  resolve(document: string): Promise<CloudRunCapabilities | null>;
  /**
   * The model scope of the execution whose step starts a child: the run's
   * own (`null`), or a child recorded under it; null when it can't be read.
   */
  scopeOf(executionId: string | null): Promise<CloudRunChildModelScope | null>;
  /**
   * The child's definition with `choices` applied, as JSON; null when no
   * step's model changes. A child whose model steps have no choice is
   * refused with a `WebCoreError`.
   */
  applyModels(
    document: string,
    choices: CloudRunChildModelScope['choices'],
  ): Promise<string | null>;
  /** Runs `resolve` once for the child within the run, else answers its record. */
  once(
    runId: string,
    childExecutionId: string,
    resolve: () => Promise<CloudRunChildRecord>,
  ): Promise<CloudRunChildRecord>;
  /** Installs the capabilities' bundles on the runner that asked. */
  deliver(capabilities: CloudRunCapabilities): Promise<void>;
}

class CloudRunChildCarriesSecret extends Error {}

function failure(message: string): WorkerPipelineHostResult {
  return {
    status: 'failure',
    failureReason: 'validation_failed',
    message,
    outputs: {},
  };
}

/** Checks a value against what the incarnation was handed. */
export interface CloudRunChildCapabilityGuard {
  carriesSecret(value: unknown): boolean;
}

const CARRIES_SECRET =
  "This child workflow carries a secret value of the run, so its plugin collections and model aliases weren't resolved.";
const UNGUARDED =
  "The cloud couldn't check this child workflow for the run's secret values.";

/** The answer for one run's incarnation. */
export function cloudRunChildCapabilityAnswer(
  run: {
    readonly operationId: string;
    /** The incarnation's values; null when its staging couldn't be read. */
    readonly guard: CloudRunChildCapabilityGuard | null;
  },
  ports: CloudRunChildCapabilityPorts,
): CloudOwnerAnswer {
  return async (request: WorkerPipelineHostRequest) => {
    const body = request.request;
    if (body.action !== 'owner.pipeline.childCapabilities')
      return failure('Not a child capabilities request.');
    // The step that starts the child is the run's, or a recorded child's.
    if (
      request.executionId.toLowerCase() !== run.operationId.toLowerCase() ||
      (request.childExecutionId !== null &&
        !(await ports.childOf(run.operationId, request.childExecutionId)))
    )
      return failure('This step belongs to another workflow run.');
    const { guard } = run;
    if (guard === null) return failure(UNGUARDED);
    if (guard.carriesSecret(body)) return failure(CARRIES_SECRET);
    let record: CloudRunChildRecord;
    let document: string | null;
    // The first answer applies the child's models before it resolves its
    // collections and aliases, so a replaced inline alias's copy resolves
    // too; every later one applies the recorded choices again.
    let applied: { readonly document: string | null } | undefined;
    try {
      record = await ports.once(
        run.operationId,
        body.childExecutionId,
        async () => {
          const parent = await ports.scopeOf(request.childExecutionId);
          const models =
            parent === null
              ? null
              : childModelScope(
                  parent,
                  { jobId: request.jobId, stepId: request.stepId },
                  body.document,
                );
          const replaced = await ports.applyModels(
            body.document,
            models?.choices ?? [],
          );
          applied = { document: replaced };
          const resolved = await ports.resolve(replaced ?? body.document);
          // Refused before it is kept: a refusal records nothing.
          if (resolved !== null && guard.carriesSecret(resolved))
            throw new CloudRunChildCarriesSecret();
          return { capabilities: resolved, models };
        },
      );
      document =
        applied !== undefined
          ? applied.document
          : await ports.applyModels(
              body.document,
              record.models?.choices ?? [],
            );
    } catch (error) {
      if (error instanceof CloudRunChildCarriesSecret)
        return failure(CARRIES_SECRET);
      // A typed refusal reaches the step; anything else is redacted by the
      // settlement.
      if (error instanceof WebCoreError && error.payload.kind !== 'unavailable')
        return failure(webCoreRefusalMessage(error.payload).slice(0, 1_024));
      throw error;
    }
    const { capabilities } = record;
    if (capabilities !== null) await ports.deliver(capabilities);
    return {
      status: 'owner',
      value: {
        kind: 'pipeline.childCapabilities',
        ...cloudRunCapabilityLaunch(capabilities ?? undefined),
        ...(document === null ? {} : { document }),
      },
    };
  };
}

/**
 * The record of a child's answer, as the idempotency store keeps it: always
 * an object, since the store reads a bare null as a claim still pending.
 */
export const CLOUD_RUN_CHILD_CAPABILITIES_OPERATION = {
  name: 'cloud.run.childCapabilities',
  result: z.strictObject({
    capabilities: CloudRunCapabilitiesSchema.nullable(),
    models: CloudRunChildModelScopeSchema.nullable().optional(),
  }),
} as const;

/** The principal a run's child answers are recorded under. */
export function cloudRunChildCapabilityPrincipal(runId: string): string {
  return `cloud-run:${runId.toLowerCase()}`;
}

/**
 * How long a child's answer is kept: until its run is purged, which deletes
 * it (`cloud-run-retention-store.ts`), however long the run stays paused.
 */
export const CLOUD_RUN_CHILD_CAPABILITIES_TTL_MS =
  10 * 365 * 24 * 60 * 60 * 1000;

/** The keyed store a child's answer is recorded in: `withIdempotency`'s shape. */
export type CloudRunChildCapabilityKeyedStore = (
  session: { readonly principalId: string },
  operation: typeof CLOUD_RUN_CHILD_CAPABILITIES_OPERATION,
  key: string,
  params: unknown,
  run: () => Promise<
    z.output<typeof CLOUD_RUN_CHILD_CAPABILITIES_OPERATION.result>
  >,
  claimTtlMs: number | undefined,
  outcomeTtlMs: number,
) => Promise<z.output<typeof CLOUD_RUN_CHILD_CAPABILITIES_OPERATION.result>>;

/**
 * Records a child's answer once within its run, in `store`, for `ttlMs`:
 * wrapped in an object, so an answer of no capabilities replays too.
 */
export function cloudRunChildCapabilityRecord(
  store: CloudRunChildCapabilityKeyedStore,
  ttlMs: number,
): CloudRunChildCapabilityPorts['once'] {
  return async (runId, childExecutionId, resolve) => {
    const recorded = await store(
      { principalId: cloudRunChildCapabilityPrincipal(runId) },
      CLOUD_RUN_CHILD_CAPABILITIES_OPERATION,
      `child-capabilities:${childExecutionId.toLowerCase()}`,
      { childExecutionId: childExecutionId.toLowerCase() },
      async () => {
        const record = await resolve();
        return {
          capabilities: record.capabilities,
          models: record.models ?? null,
        };
      },
      undefined,
      ttlMs,
    );
    return {
      capabilities: recorded.capabilities,
      models: recorded.models ?? null,
    };
  };
}

/**
 * The production record: the web core's idempotency store, scoped to the
 * run, kept until the run is purged, so a run paused for any time resumes
 * its child with what it started with.
 */
export async function onceCloudRunChildCapabilities(
  runId: string,
  childExecutionId: string,
  resolve: () => Promise<CloudRunChildRecord>,
): Promise<CloudRunChildRecord> {
  const { withIdempotency } = await import('./idempotency');
  return cloudRunChildCapabilityRecord(
    withIdempotency,
    CLOUD_RUN_CHILD_CAPABILITIES_TTL_MS,
  )(runId, childExecutionId, resolve);
}

/** A child's record was never kept: its scope can't be read. */
class CloudRunChildNotRecorded extends Error {}

/**
 * A recorded child's model scope (CAN-7044), read from its record without
 * keeping one: null when the child has none, as before it was answered.
 */
export async function recordedCloudRunChildScope(
  once: CloudRunChildCapabilityPorts['once'],
  runId: string,
  childExecutionId: string,
): Promise<CloudRunChildModelScope | null> {
  try {
    return (
      (
        await once(runId, childExecutionId, () =>
          Promise.reject(new CloudRunChildNotRecorded()),
        )
      ).models ?? null
    );
  } catch (error) {
    if (error instanceof CloudRunChildNotRecorded) return null;
    throw error;
  }
}
