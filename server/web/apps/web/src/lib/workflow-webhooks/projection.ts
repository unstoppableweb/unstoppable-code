// ---------------------------------------------------------------------------
// One projection for polling and callbacks. A request row becomes the run
// view GET serves (`serializeWorkflowWebhookRun`), and every transition
// writes its lifecycle event, built from the same view, in the same
// transaction as the state change (`applyTransition`). The sequence only
// grows, a terminal state never changes, and an older computer update
// (lower execution revision) is ignored, so a stale or duplicate status
// read can't move a run backward.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  isWorkflowWebhookTerminalState,
  isWorkflowWebhookTransitionAllowed,
  workflowWebhookEventBody,
  workflowWebhookEventFor,
  workflowWebhookRunPath,
  type WorkflowWebhookCallbackDeliveryState,
  type WorkflowWebhookExecutionRef,
  type WorkflowWebhookInputValue,
  type WorkflowWebhookRunError,
  type WorkflowWebhookRunErrorCode,
  type WorkflowWebhookRunState,
  type WorkflowWebhookRunView,
} from '@canopy/protocol/workflow-webhooks';
import { WORKFLOW_WEBHOOK_RUN_ERROR_CODES } from '@canopy/protocol/workflow-webhooks';
import { sealJson, type EnvelopeCodec } from './crypto';
import type {
  BindingTx,
  EventRecord,
  RequestPatch,
  RequestRecord,
} from './store';

const EXECUTION_STATUSES: readonly WorkflowWebhookExecutionRef['status'][] = [
  'pending',
  'running',
  'paused',
  'success',
  'failure',
  'cancelled',
];

function executionStatusOf(
  value: string | null,
): WorkflowWebhookExecutionRef['status'] {
  return EXECUTION_STATUSES.find((status) => status === value) ?? 'pending';
}

function runErrorCodeOf(
  value: string | null,
): WorkflowWebhookRunErrorCode | null {
  return (
    WORKFLOW_WEBHOOK_RUN_ERROR_CODES.find((code) => code === value) ?? null
  );
}

/** Where a run opens in the app: the binding's Manage, with its run. */
export function workflowWebhookAppLink(
  bindingExternalId: string,
  runExternalId: string,
): string {
  const query = new URLSearchParams({
    workflowWebhook: bindingExternalId,
    run: runExternalId,
  });
  return `/account/integrations?${query.toString()}`;
}

export function executionRefOf(
  request: RequestRecord,
  bindingExternalId: string,
): WorkflowWebhookExecutionRef | null {
  if (request.executionId === null) return null;
  return {
    executionId: request.executionId,
    status: executionStatusOf(request.executionStatus),
    appLink: workflowWebhookAppLink(bindingExternalId, request.externalId),
  };
}

function errorOf(request: RequestRecord): WorkflowWebhookRunError | null {
  const code = runErrorCodeOf(request.errorCode);
  return code === null ? null : { code, message: request.errorMessage ?? '' };
}

/** The callback delivery summary of a run's events. */
export interface CallbackSummary {
  readonly state: WorkflowWebhookCallbackDeliveryState;
  readonly attempts: number;
  readonly lastError: string | null;
}

/**
 * Delivery state across a run's events: pending while any is pending,
 * failed when the latest settled one failed, delivered when all were.
 */
export function callbackSummaryOf(
  hasCallback: boolean,
  events: readonly Pick<
    EventRecord,
    'callbackStatus' | 'callbackAttempts' | 'callbackLastError' | 'sequence'
  >[],
): CallbackSummary {
  if (!hasCallback) return { state: 'none', attempts: 0, lastError: null };
  const attempts = events.reduce((sum, e) => sum + e.callbackAttempts, 0);
  const sorted = [...events].sort((a, b) => b.sequence - a.sequence);
  const pending = sorted.find((e) => e.callbackStatus === 'pending');
  const failed = sorted.find((e) => e.callbackStatus === 'failed');
  if (pending !== undefined)
    return { state: 'pending', attempts, lastError: pending.callbackLastError };
  if (failed !== undefined)
    return { state: 'failed', attempts, lastError: failed.callbackLastError };
  return {
    state: events.length === 0 ? 'pending' : 'delivered',
    attempts,
    lastError: null,
  };
}

/** The public run view of one request. */
export function runViewOf(input: {
  readonly request: RequestRecord;
  readonly bindingExternalId: string;
  readonly outputs: Readonly<Record<string, WorkflowWebhookInputValue>> | null;
  readonly callback: CallbackSummary;
}): WorkflowWebhookRunView {
  const { request } = input;
  return {
    runId: request.externalId,
    bindingId: input.bindingExternalId,
    bindingRevision: request.bindingRevision,
    status: request.state,
    queueReason: request.state === 'queued' ? request.queueReason : null,
    pauseReasons: request.pauseReasons,
    sequence: request.sequence,
    createdAt: request.createdAt.toISOString(),
    startedAt: request.startedAt?.toISOString() ?? null,
    finishedAt: request.finishedAt?.toISOString() ?? null,
    deadlineAt: request.deadlineAt.toISOString(),
    execution: executionRefOf(request, input.bindingExternalId),
    outputsState: request.outputsState,
    outputs: request.outputsState === 'exported' ? input.outputs : null,
    error: errorOf(request),
    callback: input.callback,
  };
}

export interface TransitionDeps {
  readonly codec: EnvelopeCodec;
  readonly newId: () => string;
  /** An event is due for delivery as soon as it is written. */
  readonly now: Date;
}

export interface TransitionInput {
  readonly to: WorkflowWebhookRunState;
  readonly patch?: RequestPatch;
  /** The exported values, for the `run.succeeded` event body. */
  readonly outputs?: Readonly<Record<string, WorkflowWebhookInputValue>>;
}

/** A run error patch, bounded. */
export function errorPatch(
  code: WorkflowWebhookRunErrorCode,
  message: string,
): RequestPatch {
  return { errorCode: code, errorMessage: message.slice(0, 500) };
}

/**
 * Moves a request to `to` inside its binding's transaction and writes the
 * transition's event with it. A transition the state machine forbids (a
 * terminal run, a run going back to queued) changes nothing and returns the
 * row unchanged with `applied: false`. A same-state patch (a pause reason
 * changing, a new execution revision) updates the row without an event.
 * Settling a run frees the binding's slot if it held it.
 */
export async function applyTransition(
  tx: BindingTx,
  bindingExternalId: string,
  request: RequestRecord,
  input: TransitionInput,
  deps: TransitionDeps,
): Promise<{ readonly request: RequestRecord; readonly applied: boolean }> {
  const from = request.state;
  if (from !== input.to && !isWorkflowWebhookTransitionAllowed(from, input.to))
    return { request, applied: false };
  if (from === input.to && isWorkflowWebhookTerminalState(from))
    return { request, applied: false };
  // A run that reconciled before its first status starts here: the caller
  // hears `run.started`, never a resume of something that never ran.
  const transitionEvent = workflowWebhookEventFor(from, input.to);
  const type =
    transitionEvent === 'run.resumed' && request.startedAt === null
      ? 'run.started'
      : transitionEvent;
  const sequence = type === null ? request.sequence : request.sequence + 1;
  const terminal = isWorkflowWebhookTerminalState(input.to);
  const patch: RequestPatch = {
    ...input.patch,
    state: input.to,
    sequence,
    ...(input.to === 'queued' ? {} : { queueReason: null }),
    ...(terminal ? { finishedAt: deps.now, nextPollAt: null } : {}),
    ...(terminal &&
    request.outputsState === 'pending' &&
    input.patch?.outputsState === undefined
      ? { outputsState: 'none' as const }
      : {}),
  };
  const next = await tx.updateRequest(request.id, patch);
  if (terminal) {
    const binding = await tx.binding();
    if (binding.activeRequestId === request.id)
      await tx.updateBinding({ activeRequestId: null });
  }
  if (type !== null) {
    const eventId = deps.newId();
    const view = runViewOf({
      request: next,
      bindingExternalId,
      outputs: input.outputs ?? null,
      callback: { state: 'none', attempts: 0, lastError: null },
    });
    const body = workflowWebhookEventBody(
      type,
      eventId,
      view,
      deps.now.toISOString(),
    );
    const hasCallback = next.callbackUrl !== null;
    await tx.insertEvent({
      externalId: eventId,
      requestId: request.id,
      sequence,
      type,
      body: sealJson(deps.codec, 'event-body', eventId, body),
      callbackStatus: hasCallback ? 'pending' : 'none',
      callbackNextAt: hasCallback ? deps.now : null,
      createdAt: deps.now,
    });
  }
  return { request: next, applied: true };
}

/** The canonical status URL of a run. */
export function statusUrlOf(runExternalId: string): string {
  return workflowWebhookRunPath(runExternalId);
}
