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

export interface CloudRunChildRecord {
  readonly capabilities: CloudRunCapabilities | null;
  readonly models?: CloudRunChildModelScope | null;
}

export interface CloudRunChildCapabilityPorts {
  childOf(runId: string, executionId: string): Promise<boolean>;
  resolve(document: string): Promise<CloudRunCapabilities | null>;
  scopeOf(executionId: string | null): Promise<CloudRunChildModelScope | null>;
  applyModels(
    document: string,
    choices: CloudRunChildModelScope['choices'],
  ): Promise<string | null>;
  once(
    runId: string,
    childExecutionId: string,
    resolve: () => Promise<CloudRunChildRecord>,
  ): Promise<CloudRunChildRecord>;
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

export interface CloudRunChildCapabilityGuard {
  carriesSecret(value: unknown): boolean;
}

const CARRIES_SECRET =
  "This child workflow carries a secret value of the run, so its plugin collections and model aliases weren't resolved.";
const UNGUARDED =
  "The cloud couldn't check this child workflow for the run's secret values.";

export function cloudRunChildCapabilityAnswer(
  run: {
    readonly operationId: string;
    readonly guard: CloudRunChildCapabilityGuard | null;
  },
  ports: CloudRunChildCapabilityPorts,
): CloudOwnerAnswer {
  return async (request: WorkerPipelineHostRequest) => {
    const body = request.request;
    if (body.action !== 'owner.pipeline.childCapabilities')
      return failure('Not a child capabilities request.');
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

export const CLOUD_RUN_CHILD_CAPABILITIES_OPERATION = {
  name: 'cloud.run.childCapabilities',
  result: z.strictObject({
    capabilities: CloudRunCapabilitiesSchema.nullable(),
    models: CloudRunChildModelScopeSchema.nullable().optional(),
  }),
} as const;

export function cloudRunChildCapabilityPrincipal(runId: string): string {
  return `cloud-run:${runId.toLowerCase()}`;
}

export const CLOUD_RUN_CHILD_CAPABILITIES_TTL_MS =
  10 * 365 * 24 * 60 * 60 * 1000;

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

class CloudRunChildNotRecorded extends Error {}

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
