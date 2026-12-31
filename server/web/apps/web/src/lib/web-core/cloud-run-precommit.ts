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

export const CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX = 32 * 1024;
const TRUNCATED = '\n\n[Output truncated]';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function precommitOutput(repositories: PrecommitRepositories): string {
  const joined = repositories
    .map((repository) => repository.precommitFailureError)
    .filter((text) => text.length > 0)
    .join('\n\n')
    .replaceAll('\u0000', '')
    .toWellFormed();
  if (joined.length <= CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX) return joined;
  let end = CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX - TRUNCATED.length;
  if (isHighSurrogate(joined.charCodeAt(end - 1))) end -= 1;
  return joined.slice(0, end) + TRUNCATED;
}

type PrecommitRepositories = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.precommit.failure' }
>['repositories'];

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
      error: precommitOutput(input.repositories),
      commitMessage: '',
    },
  };
}

export const CLOUD_RUN_PRECOMMIT_FAILURE_EVENT = 'precommit_failure';

const SOURCE_EVENT_PREFIX = 'precommit:';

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
  readonly record:
    | ((event: WebCoreExecutionEventInput) => Promise<void>)
    | null;
  readonly guard: CloudRunRedactionGuard | null;
  readonly fire?: (failure: {
    readonly sourceEventId: string;
    readonly repositories: PrecommitRepositories;
  }) => Promise<void>;
  readonly now?: () => Date;
}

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
      await input.record({
        sourceEventId,
        type: CLOUD_RUN_PRECOMMIT_FAILURE_EVENT,
        jobId: request.jobId,
        stepId: request.stepId,
        payload,
        occurredAt: now(),
      });
      if (input.fire !== undefined)
        await input
          .fire({ sourceEventId, repositories: action.repositories })
          .catch(() => undefined);
      return answer(true);
    },
  };
}

export interface CloudRunPrecommitLogEntry {
  readonly operationId: string;
  readonly sourceEventId: string;
  readonly payload: unknown;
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

export const CLOUD_RUN_PRECOMMIT_RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CLOUD_RUN_PRECOMMIT_RECONCILE_MAX = 200;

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
