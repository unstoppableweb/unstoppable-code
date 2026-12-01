// ---------------------------------------------------------------------------
// A cloud run's child workflows on other targets (CAN-6868 part 3b).
//
// A cloud runner's host raises a `run-pipeline` step whose target is another
// worktree or the global scope as the `run-pipeline` host request (part 3a).
// The web core starts the child as a run of its own, as the run's person, so
// its target and definition are checked as any start's are
// (`CloudRunService.startChild`), and the supervisor places it in a sandbox
// for its target. The request settles with the child's end. A withdrawn
// request (the step cancelled, its deadline, its run checkpointed) cancels
// the child. A resend after a handoff finds the same child by its id.
// ---------------------------------------------------------------------------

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

/**
 * Asks a checkpoint of an incarnation's runner with the incarnation marked
 * as checkpointing (CAN-6868): the requests its steps withdraw meanwhile
 * keep their delegated children for the step that resumes. A checkpoint
 * that fails clears the mark, so a later withdrawal ends its child.
 */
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

/** How often a waiting step reads its child run. */
export const CLOUD_RUN_DELEGATED_CHILD_POLL_MS = 5_000;

/** A delegated child's start, as its run's step asked for it. */
export interface CloudRunDelegatedChildStart {
  /** The supervised run the request came from. */
  readonly runExecutionId: string;
  /** The execution whose step started it: the run, or one of its children. */
  readonly parentExecutionId: string;
  /** That step, which names the cloud models chosen for the child (CAN-7044). */
  readonly step: { readonly jobId: string; readonly stepId: string };
  readonly request: Extract<
    WorkerPipelineHostRequest['request'],
    { action: 'run-pipeline' }
  >;
}

/** A delegated child, by the request that started it. */
export interface CloudRunDelegatedChildRef {
  readonly childExecutionId: string;
  readonly parentExecutionId: string;
  readonly runExecutionId: string;
}

/** What the answer reads and writes; the run service and records in production. */
export interface CloudRunDelegatedChildPorts {
  /**
   * Starts the child as the run's person; a refusal throws its typed
   * failure, whose message the step shows.
   */
  start(
    person: CloudHostPerson,
    start: CloudRunDelegatedChildStart,
  ): Promise<void>;
  /** The child run's status, or null when it isn't recorded. */
  status(childExecutionId: string): Promise<OperationStatus | null>;
  /**
   * Cancels the child run, only when it is a delegated child of the
   * request's execution raised by the run's host: an id the runner names
   * for another run cancels nothing.
   */
  cancel(child: CloudRunDelegatedChildRef): Promise<void>;
  sleep(ms: number, signal: AbortSignal | undefined): Promise<void>;
  now(): number;
}

/** The run a request belongs to, as the web core recorded it. */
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

/** A refusal the start port raises with a message the person may read. */
export class CloudRunDelegatedChildRefusal extends Error {}

/**
 * A typed refusal's message: the web core's (`WebCoreError`) or the start
 * port's own. Anything else, or a refusal worth trying again, is null: it
 * is thrown on, so the host request's settlement redacts it.
 */
function refusalOf(error: unknown): string | null {
  if (error instanceof CloudRunDelegatedChildRefusal)
    return error.message.slice(0, 1_024);
  if (error instanceof WebCoreError && error.payload.kind !== 'unavailable')
    return webCoreRefusalMessage(error.payload).slice(0, 1_024);
  return null;
}

/** How many times a child's cancel is tried before the run's end sees it. */
const CANCEL_ATTEMPTS = 3;

/**
 * Cancels the child, trying again on a failure. One that still fails is
 * left to its own supervisor, which ends a delegated child whose parent or
 * host run ended (`cloud-run-supervisor-records.ts`).
 */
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

/**
 * The web core's answer to `run-pipeline`: starts the child, waits for its
 * end, and settles with it.
 */
export function cloudRunDelegatedChildAction(
  run: CloudRunDelegatedChildRun,
  ports: CloudRunDelegatedChildPorts,
  options: {
    /**
     * Whether the run's runner is being checkpointed (a rollover, a park
     * or a pause): its steps' requests are withdrawn then, and the step
     * that resumes raises the same child again.
     */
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
      // A start that failed after it admitted the child (a read after its
      // admission) leaves no child running for a step that settled. The
      // cancel reaches only a child of this request's step and run.
      await cancelChild(ports, child);
      const refusal = refusalOf(error);
      if (refusal === null) throw error;
      return failure(refusal);
    }
    // A start that lands after its run or its parent ended was seen by
    // neither's end: it ends here.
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
        // Withdrawn: the child ends with the step that started it. A stream
        // that ended (a reattach, a handoff), or a withdrawal while the run
        // is checkpointed, leaves it running: the step's request comes
        // again, on this runner or the next, and waits on the same child.
        if (
          signal.reason === CLOUD_HOST_REQUEST_WITHDRAWN &&
          options.checkpointing?.() !== true
        )
          await cancelChild(ports, child);
        return failure('The child workflow was cancelled with its step.');
      }
      // A read that fails is read again until the step's deadline.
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

/** The session a run's person starts and resolves its children with. */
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

/** The production ports: the run service, the run records and the run reads. */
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
      // The step's execution is the run's, or a child recorded under it;
      // a child's request can come before its record, so the check waits.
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
      // The cloud models chosen for it when its tree's run started
      // (CAN-7044): its parent's, under the step that starts it.
      const parentStart = CloudRunStartParamsSchema.safeParse(
        parent.startParams,
      );
      // A run's, or a delegated child's, start is a whole run start; a child
      // in its parent's host keeps its scope in its record.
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
        // The listener goes with the timer, so a long wait leaves none.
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
