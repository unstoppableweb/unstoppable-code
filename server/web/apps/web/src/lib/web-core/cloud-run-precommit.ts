// ---------------------------------------------------------------------------
// A cloud run's pre-commit failures (CAN-6739, plan CP-30).
//
// A folder or worktree run commits with its brokered GitHub credentials
// (`repositoryActions: 'brokered'`), and its host reports a top-level
// `git-commit-push` step whose pre-commit hook refused a commit as
// `owner.precommit.failure`, as desktop's Electron main fires its
// `worktree:precommit:failure` hook from the stored outputs (CAN-6012 D3).
// The web core records it in the run's event log as a `precommit_failure`
// event, the control plane's signal for the cloud hooks (CP-48) to react to:
//
// - One event per step attempt: a replayed report (a lost answer, a runner
//   that reattached) is a duplicate the log skips.
// - Under the incarnation's lease fence and runner credential, as the run's
//   streamed events are: a superseded runner's report never lands.
// - Never with a value the incarnation was handed: the hook's output can
//   echo a secret, and the event is read by the run's readers. A report that
//   carries one, or one the web core can't check, is answered unrecorded.
//
// A recorded failure of a cloud worktree's run fires that worktree's
// `worktree:precommit:failure` hooks (CAN-6882, `cloud-hooks.ts`), once per
// step attempt: the occurrence is the run and the event's source id. The
// fenced log record is the source of truth: only a failure the run's live
// incarnation recorded fires, its hook event is accepted right after, and
// the supervisor worker's reconciler accepts any recorded failure whose
// event wasn't (`reconcileCloudRunPrecommitHooks`), so none is lost. A run
// a pre-commit hook started never fires them again, so a hook that keeps
// failing its own commit can't loop, and a local worktree's run (CAN-6869)
// leaves them to its desktop.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  OperationOriginSchema,
  type CanopyJsonValue,
  type OperationOrigin,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import type { CloudHookEvent } from './cloud-hooks';
import type { CloudOwnerAnswers } from './cloud-run-plans';
import type { CloudRunRedactionGuard } from './cloud-run-redaction';
import { z } from 'zod';
import {
  CloudRunLocationSchema,
  type CloudRunLocation,
} from './cloud-run-location';
import type { WebCoreExecutionEventInput } from './run-records';

const PRECOMMIT_TRIGGER = 'worktree:precommit:failure';

/**
 * The most hook output a pre-commit event carries: well inside a workflow
 * input's limit (64 KiB), so a hook that passes it on still starts.
 */
export const CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX = 32 * 1024;
const TRUNCATED = '\n\n[Output truncated]';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * The repositories' hook output, joined and kept within the event's bound,
 * in whole characters: JSONB takes neither a lone surrogate nor NUL.
 */
function precommitOutput(repositories: PrecommitRepositories): string {
  const joined = repositories
    .map((repository) => repository.precommitFailureError)
    .filter((text) => text.length > 0)
    .join('\n\n')
    .replaceAll('\u0000', '')
    .toWellFormed();
  if (joined.length <= CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX) return joined;
  let end = CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX - TRUNCATED.length;
  // Never cut a surrogate pair in two.
  if (isHighSurrogate(joined.charCodeAt(end - 1))) end -= 1;
  return joined.slice(0, end) + TRUNCATED;
}

/** A recorded failure's repositories, as the report carried them. */
type PrecommitRepositories = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.precommit.failure' }
>['repositories'];

/**
 * The hook event a run's recorded pre-commit failure fires, or null when it
 * fires none: a run outside a cloud worktree, a local worktree's run, or a
 * run a pre-commit hook started.
 */
export function cloudRunPrecommitHookEvent(input: {
  readonly operationId: string;
  readonly start: { readonly location?: CloudRunLocation | undefined } | null;
  readonly origin: OperationOrigin;
  readonly sourceEventId: string;
  readonly repositories: PrecommitRepositories;
}): CloudHookEvent | null {
  const location = input.start?.location;
  if (location?.kind !== 'worktree' || location.head !== undefined) return null;
  const context = input.origin.context;
  if (
    input.origin.kind === 'hook' &&
    typeof context === 'object' &&
    context !== null &&
    !Array.isArray(context) &&
    context.triggerName === PRECOMMIT_TRIGGER
  )
    return null;
  return {
    worktreeId: location.worktreeId,
    triggerName: PRECOMMIT_TRIGGER,
    occurrenceKey: `precommit:${input.operationId}:${input.sourceEventId}`,
    precommit: {
      // Each repository's hook output, as desktop shows the one it ran in.
      error: precommitOutput(input.repositories),
      commitMessage: '',
    },
  };
}

/** The event type the run's log records a pre-commit failure as. */
export const CLOUD_RUN_PRECOMMIT_FAILURE_EVENT = 'precommit_failure';

const SOURCE_EVENT_PREFIX = 'precommit:';

/** One event per step attempt: its source id names the step, hashed to fit. */
export function cloudRunPrecommitSourceEventId(
  request: Pick<
    WorkerPipelineHostRequest,
    'jobId' | 'stepId' | 'attempt' | 'iteration'
  >,
): string {
  const step = createHash('sha256')
    .update(
      JSON.stringify([
        request.jobId,
        request.stepId,
        request.attempt,
        request.iteration,
      ]),
      'utf8',
    )
    .digest('hex');
  return `${SOURCE_EVENT_PREFIX}${step}`;
}

function answer(recorded: boolean): WorkerPipelineHostResult {
  return {
    status: 'owner',
    value: { kind: 'precommit.failure', recorded },
  };
}

export interface CloudRunPrecommitAnswerInput {
  /**
   * Appends one event to the run's log under the incarnation's fence and
   * credential; null when the incarnation has none to write with.
   */
  readonly record:
    | ((event: WebCoreExecutionEventInput) => Promise<void>)
    | null;
  /** The values the incarnation was handed; null when unknown. */
  readonly guard: CloudRunRedactionGuard | null;
  /**
   * Accepts the run's worktree hook event for a recorded failure
   * (CAN-6882); one it couldn't accept is left to the reconciler.
   */
  readonly fire?: (failure: {
    readonly sourceEventId: string;
    readonly repositories: PrecommitRepositories;
  }) => Promise<void>;
  readonly now?: () => Date;
}

/** The web core's answer to a run's `owner.precommit.failure` requests. */
export function cloudRunPrecommitAnswers(
  input: CloudRunPrecommitAnswerInput,
): CloudOwnerAnswers {
  const now = input.now ?? (() => new Date());
  return {
    'owner.precommit.failure': async (request) => {
      const action = request.request;
      if (action.action !== 'owner.precommit.failure')
        return {
          status: 'failure',
          failureReason: null,
          message: 'This is not a pre-commit report.',
          outputs: {},
        };
      if (
        input.record === null ||
        input.guard === null ||
        input.guard.carriesSecret(action)
      )
        return answer(false);
      const payload: CanopyJsonValue = {
        attempt: request.attempt,
        iteration: request.iteration,
        repositories: action.repositories.map((repository) => ({
          ...repository,
        })),
      };
      const sourceEventId = cloudRunPrecommitSourceEventId(request);
      // Recorded under the incarnation's fence first: a superseded runner's
      // report starts nothing.
      await input.record({
        sourceEventId,
        type: CLOUD_RUN_PRECOMMIT_FAILURE_EVENT,
        jobId: request.jobId,
        stepId: request.stepId,
        payload,
        occurredAt: now(),
      });
      // The reconciler accepts it later if this fails.
      if (input.fire !== undefined)
        await input
          .fire({ sourceEventId, repositories: action.repositories })
          .catch(() => undefined);
      return answer(true);
    },
  };
}

/** A recorded pre-commit failure whose hook event may not be accepted yet. */
export interface CloudRunPrecommitLogEntry {
  readonly operationId: string;
  readonly sourceEventId: string;
  /** The log event's payload. */
  readonly payload: unknown;
  /** The run operation's origin and start, as recorded. */
  readonly origin: unknown;
  readonly startParams: unknown;
}

const LoggedFailureSchema = z.looseObject({
  repositories: z
    .array(
      z.looseObject({
        precommitFailureError: z.string(),
      }),
    )
    .min(1),
});

const LoggedStartSchema = z.looseObject({
  location: CloudRunLocationSchema.optional(),
});

/** How far back the reconciler looks for recorded failures. */
export const CLOUD_RUN_PRECOMMIT_RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The most recorded failures one reconcile accepts. */
export const CLOUD_RUN_PRECOMMIT_RECONCILE_MAX = 200;

/**
 * Accepts the hook events of recorded pre-commit failures that none was
 * accepted for (CAN-6882): an answer that recorded the failure but couldn't
 * accept its event, or a worker that died between the two. Answers how many
 * it accepted.
 */
export async function reconcileCloudRunPrecommitHooks(deps: {
  readonly read: (
    since: Date,
    limit: number,
  ) => Promise<readonly CloudRunPrecommitLogEntry[]>;
  readonly enqueue: (event: CloudHookEvent) => Promise<void>;
  readonly now: Date;
}): Promise<number> {
  const entries = await deps.read(
    new Date(deps.now.getTime() - CLOUD_RUN_PRECOMMIT_RECONCILE_WINDOW_MS),
    CLOUD_RUN_PRECOMMIT_RECONCILE_MAX,
  );
  let accepted = 0;
  for (const entry of entries) {
    const failure = LoggedFailureSchema.safeParse(entry.payload);
    const origin = OperationOriginSchema.safeParse(entry.origin);
    const start = LoggedStartSchema.safeParse(entry.startParams);
    if (!failure.success || !origin.success || !start.success) continue;
    const event = cloudRunPrecommitHookEvent({
      operationId: entry.operationId,
      start: start.data,
      origin: origin.data,
      sourceEventId: entry.sourceEventId,
      repositories: failure.data.repositories.map((repository) => ({
        error: '',
        precommitFailureError: repository.precommitFailureError,
      })),
    });
    if (event === null) continue;
    await deps.enqueue(event);
    accepted += 1;
  }
  return accepted;
}
