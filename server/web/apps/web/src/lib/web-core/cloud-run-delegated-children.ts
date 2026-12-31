import 'server-only';
import {
  isTerminalOperationStatus,
  type OperationStatus,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import type { CloudHostPerson } from './cloud-run-host-actions';
import {
  CLOUD_HOST_REQUEST_WITHDRAWN,
  type CloudHostAction,
} from './cloud-runner-host-requests';
import { WebCoreError, webCoreRefusalMessage } from './operations';

const log = loggerFor('web-core');

export async function cloudRunCheckpointing<T>(
  incarnation: { checkpointing: boolean },
  checkpoint: () => Promise<T>,
): Promise<T> {
  incarnation.checkpointing = true;
  try {
    return await checkpoint();
  } catch (error) {
    incarnation.checkpointing = false;
    throw error;
  }
}

export const CLOUD_RUN_DELEGATED_CHILD_POLL_MS = 5_000;

export interface CloudRunDelegatedChildStart {
  readonly runExecutionId: string;
  readonly parentExecutionId: string;
  readonly step: { readonly jobId: string; readonly stepId: string };
  readonly request: Extract<
    WorkerPipelineHostRequest['request'],
    { action: 'run-pipeline' }
  >;
}

export interface CloudRunDelegatedChildRef {
  readonly childExecutionId: string;
  readonly parentExecutionId: string;
  readonly runExecutionId: string;
}

export interface CloudRunDelegatedChildPorts {
  start(
    person: CloudHostPerson,
    start: CloudRunDelegatedChildStart,
  ): Promise<void>;
  status(childExecutionId: string): Promise<OperationStatus | null>;
  cancel(child: CloudRunDelegatedChildRef): Promise<void>;
  sleep(ms: number, signal: AbortSignal | undefined): Promise<void>;
  now(): number;
}

export interface CloudRunDelegatedChildRun {
  readonly executionId: string;
  readonly person: CloudHostPerson | null;
}

function failure(message: string): WorkerPipelineHostResult {
  return {
    status: 'failure',
    failureReason: 'validation_failed',
    message,
    outputs: {},
  };
}

export class CloudRunDelegatedChildRefusal extends Error {}

function refusalOf(error: unknown): string | null {
  if (error instanceof CloudRunDelegatedChildRefusal)
    return error.message.slice(0, 1_024);
  if (error instanceof WebCoreError && error.payload.kind !== 'unavailable')
    return webCoreRefusalMessage(error.payload).slice(0, 1_024);
  return null;
}

const CANCEL_ATTEMPTS = 3;

async function cancelChild(
  ports: CloudRunDelegatedChildPorts,
  child: CloudRunDelegatedChildRef,
): Promise<void> {
  const childId = child.childExecutionId;
  for (let attempt = 1; attempt <= CANCEL_ATTEMPTS; attempt += 1) {
    try {
      await ports.cancel(child);
      return;
    } catch (error) {
      if (attempt === CANCEL_ATTEMPTS)
        log.warn('A delegated child workflow could not be cancelled', {
          childExecutionId: childId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      else await ports.sleep(CANCEL_RETRY_MS * attempt, undefined);
    }
  }
}

const CANCEL_RETRY_MS = 500;

export function cloudRunDelegatedChildAction(
  run: CloudRunDelegatedChildRun,
  ports: CloudRunDelegatedChildPorts,
  options: {
    readonly checkpointing?: () => boolean;
  } = {},
): CloudHostAction {
  return async (request, signal) => {
    const action = request.request;
    if (action.action !== 'run-pipeline')
      return failure('Not a run-pipeline request.');
    const person = run.person;
    if (person === null)
      return {
        status: 'failure',
        failureReason: 'owner_context_unavailable',
        message: "This workflow's owner can't be checked right now.",
        outputs: {},
      };
    const childId = action.childExecutionId;
    const child: CloudRunDelegatedChildRef = {
      childExecutionId: childId,
      parentExecutionId: request.executionId,
      runExecutionId: run.executionId,
    };
    try {
      await ports.start(person, {
        runExecutionId: run.executionId,
        parentExecutionId: request.executionId,
        step: { jobId: request.jobId, stepId: request.stepId },
        request: action,
      });
    } catch (error) {
      await cancelChild(ports, child);
      const refusal = refusalOf(error);
      if (refusal === null) throw error;
      return failure(refusal);
    }
    const ended = await Promise.all(
      [run.executionId, request.executionId].map((id) =>
        ports.status(id).catch(() => null),
      ),
    );
    if (
      ended.some(
        (status) => status !== null && isTerminalOperationStatus(status),
      )
    ) {
      await cancelChild(ports, child);
      return failure('The run that started this child workflow has ended.');
    }
    const deadline = Date.parse(request.deadlineAt);
    for (;;) {
      if (signal?.aborted === true) {
        if (
          signal.reason === CLOUD_HOST_REQUEST_WITHDRAWN &&
          options.checkpointing?.() !== true
        )
          await cancelChild(ports, child);
        return failure('The child workflow was cancelled with its step.');
      }
      const status = await ports.status(childId).catch(() => null);
      if (status !== null && isTerminalOperationStatus(status))
        return status === 'completed'
          ? { status: 'success', outputs: { status: 'success' } }
          : {
              status: 'failure',
              failureReason: null,
              message:
                status === 'cancelled'
                  ? 'Child workflow cancelled'
                  : 'Child workflow failed',
              outputs: {
                status: status === 'cancelled' ? 'cancelled' : 'failure',
              },
            };
      if (ports.now() >= deadline) {
        await cancelChild(ports, child);
        return failure(
          'The child workflow did not end before its step timed out.',
        );
      }
      await ports.sleep(CLOUD_RUN_DELEGATED_CHILD_POLL_MS, signal);
    }
  };
}

export async function cloudRunPersonSession(
  person: CloudHostPerson,
  executionId: string,
) {
  const [
    { cloudRunWebCoreSession },
    { cloudHostAccount },
    { getDefaultBrand },
  ] = await Promise.all([
    import('./in-process'),
    import('./cloud-run-host-ports'),
    import('@/lib/brand'),
  ]);
  return cloudRunWebCoreSession({
    executionId,
    user: cloudHostAccount(person),
    brandId: getDefaultBrand().id,
  });
}

export const PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS: CloudRunDelegatedChildPorts =
  {
    async start(person, start) {
      const [
        { getWebCoreOperation },
        { webCoreCloudRunService, CloudRunStartParamsSchema },
        { onceCloudRunChildCapabilities, recordedCloudRunChildScope },
        { childModelScope, cloudRunModelScopeOf },
      ] = await Promise.all([
        import('./run-records'),
        import('./cloud-run-service'),
        import('./cloud-run-child-capabilities'),
        import('./cloud-run-child-models'),
      ]);
      if (
        start.parentExecutionId.toLowerCase() !==
          start.runExecutionId.toLowerCase() &&
        !(await (
          await import('./cloud-run-children')
        ).isCloudRunChild(start.runExecutionId, start.parentExecutionId))
      )
        throw new CloudRunDelegatedChildRefusal(
          'This step belongs to another workflow run.',
        );
      const parent = await getWebCoreOperation(start.parentExecutionId);
      if (parent === null)
        throw new CloudRunDelegatedChildRefusal(
          "The child's parent run is gone.",
        );
      const root =
        parent.record.rootOperationId === parent.record.operationId
          ? parent
          : await getWebCoreOperation(parent.record.rootOperationId);
      if (root === null)
        throw new CloudRunDelegatedChildRefusal("The child's run is gone.");
      const session = await cloudRunPersonSession(
        person,
        root.record.operationId,
      );
      if (session === null)
        throw new CloudRunDelegatedChildRefusal(
          "This workflow's owner can't be checked right now.",
        );
      const { request } = start;
      const parentStart = CloudRunStartParamsSchema.safeParse(
        parent.startParams,
      );
      const parentScope = parentStart.success
        ? cloudRunModelScopeOf(parentStart.data)
        : await recordedCloudRunChildScope(
            onceCloudRunChildCapabilities,
            start.runExecutionId,
            parent.record.operationId,
          );
      const modelChoices =
        parentScope === null
          ? []
          : childModelScope(parentScope, start.step, request.document).choices;
      await webCoreCloudRunService.startChild(session, {
        root,
        parentOperationId: parent.record.operationId,
        hostOperationId: start.runExecutionId,
        childExecutionId: request.childExecutionId,
        pipelineId: request.pipelineId,
        document: request.document,
        inputs: request.inputs,
        target: request.target,
        kind: 'pipeline',
        ...(modelChoices.length === 0 ? {} : { modelChoices }),
      });
    },
    async status(childExecutionId) {
      const { getWebCoreOperation } = await import('./run-records');
      return (
        (await getWebCoreOperation(childExecutionId))?.record.status ?? null
      );
    },
    async cancel(child) {
      const { webCoreCloudRunReads } = await import('./cloud-run-reads');
      await (
        await webCoreCloudRunReads()
      ).cancelDelegated({
        operationId: child.childExecutionId,
        parentExecutionId: child.parentExecutionId,
        hostExecutionId: child.runExecutionId,
        why: 'step-ended',
      });
    },
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted === true) done();
      }),
    now: () => Date.now(),
  };
