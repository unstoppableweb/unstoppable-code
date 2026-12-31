import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  AutomationManageAnswerSchema,
  AutomationManageApproveSharedPipelineReviewParamsSchema,
  AutomationManageCreateParamsSchema,
  AutomationManageInstallCapabilityPackageParamsSchema,
  AutomationManageInstallSharedParamsSchema,
  AutomationManageMoveScheduleParamsSchema,
  type AutomationManageApproveSharedPipelineReviewParams,
  type AutomationManageDeleteParams,
  type AutomationManageInstallCapabilityPackageParams,
  type AutomationManageInstallSharedParams,
  type AutomationManageMoveScheduleParams,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import type {
  ApproveAutomationSharedPipelineReviewRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  AutomationScheduleMoveResponse,
  AutomationsListResponse,
  InstallAutomationCapabilityPackageRequest,
  InstallAutomationPipelinesResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  PreviewAutomationPipelinesResponse,
} from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';
import type { SharedAutomationInstaller } from './shared-automation-install';

/*
 * CAN-9910 (W611): the transport-free half of the Automations page's
 * core-daemon route (`core.automation.manage.*`): caller tickets, the JSON
 * the daemon carries, and the checks on what comes back.
 */

/** A plain IPC value as JSON: undefined fields drop, as over IPC. */
function asJson(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** The form's create request as the daemon carries it, within its bounds. */
export function toAutomationManageCreateRequest(
  request: unknown,
): Record<string, CanopyJsonValue> {
  return AutomationManageCreateParamsSchema.shape.request.parse(
    asJson(request),
  );
}

/** The key main's owner answers with when its own step threw. */
const OWNER_FAILURE = 'ownerFailure';

/**
 * Main's answer to the daemon, within the bounds the stream carries. A step
 * that threw answers its message, so the page shows it as before rather
 * than the daemon's redacted error; a change too large to send back still
 * answers that it landed (the windows reread it from the change push).
 */
export function toAutomationManageAnswer(
  answer: unknown,
): Record<string, CanopyJsonValue> {
  const parsed = AutomationManageAnswerSchema.safeParse(asJson(answer ?? {}));
  if (parsed.success) return parsed.data;
  if (isRecord(answer) && answer.ok === true) return { ok: true };
  if (isRecord(answer) && answer.ok === false)
    return {
      ok: false,
      error:
        typeof answer.error === 'string'
          ? answer.error.slice(0, 4_000)
          : 'The change could not be saved.',
    };
  return { [OWNER_FAILURE]: 'The automations list is too large to show.' };
}

/** What main answers when its own step threw: the step's message. */
export function automationManageOwnerFailure(
  error: unknown,
): Record<string, CanopyJsonValue> {
  const message =
    error instanceof Error && error.message ? error.message : String(error);
  return { [OWNER_FAILURE]: message.slice(0, 4_000) };
}

// ------------------------------------------------------------ caller tickets

/**
 * Who asked for a create, delete, shared install or review approval stays
 * in main: the daemon carries only a single-use ticket for it, which the
 * owner side takes back while the call is open. A ticket names its
 * operation, so one minted for a create never authors a delete.
 */
export type AutomationManageTicketOp =
  | 'create'
  | 'delete'
  | 'installShared'
  | 'approveSharedPipelineReview';
const tickets = new Map<
  string,
  {
    readonly op: AutomationManageTicketOp;
    readonly caller: SharedAutomationInstaller;
  }
>();

export async function withAutomationManageTicket<T>(
  op: AutomationManageTicketOp,
  caller: SharedAutomationInstaller,
  run: (ticket: string) => Promise<T>,
): Promise<T> {
  const ticket = randomUUID();
  tickets.set(ticket, { op, caller });
  try {
    return await run(ticket);
  } finally {
    tickets.delete(ticket);
  }
}

/** The caller a ticket names, once, for the operation it was minted for. */
export function takeAutomationManageCaller(
  op: AutomationManageTicketOp,
  ticket: string,
): SharedAutomationInstaller | undefined {
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  return entry?.op === op ? entry.caller : undefined;
}

// -------------------------------------------------------------- params

/** A delete's wire params: the flags it set, and its ticket. */
export function automationManageDeleteParams(
  request: AutomationDeleteRequest,
  callerTicket: string,
): Omit<AutomationManageDeleteParams, '_meta'> {
  return {
    id: request.id,
    ...(request.pendingUsageLimitResumeOnly !== undefined && {
      pendingUsageLimitResumeOnly: request.pendingUsageLimitResumeOnly,
    }),
    ...(request.keepPipeline !== undefined && {
      keepPipeline: request.keepPipeline,
    }),
    ...(request.workflow !== undefined && { workflow: request.workflow }),
    callerTicket,
  };
}

/** A move's wire params: its choices as JSON, which main checks again. */
export function automationManageMoveParams(request: {
  readonly id: string;
  readonly to: 'cloud' | 'local';
  readonly destination?: unknown;
  readonly models?: unknown;
}): Omit<AutomationManageMoveScheduleParams, '_meta'> {
  const destination =
    AutomationManageMoveScheduleParamsSchema.shape.destination.parse(
      asJson(request.destination),
    );
  const models = AutomationManageMoveScheduleParamsSchema.shape.models.parse(
    asJson(request.models),
  );
  return {
    id: request.id,
    to: request.to,
    ...(destination !== undefined && { destination }),
    ...(models !== undefined && { models }),
  };
}

/**
 * CAN-9910 (W622): a shared install's wire params: the dialog's request as
 * JSON, the installed copy it updates (for the daemon's store check), and
 * its ticket.
 */
export function automationManageInstallSharedParams(
  request: InstallSharedAutomationRequest,
  callerTicket: string,
): Omit<AutomationManageInstallSharedParams, '_meta'> {
  return {
    request: AutomationManageInstallSharedParamsSchema.shape.request.parse(
      asJson(request),
    ),
    ...(request.existingAutomationId !== undefined && {
      existingAutomationId: request.existingAutomationId,
    }),
    callerTicket,
  };
}

/** A capability package install stage's wire params, as JSON. */
export function automationManageInstallCapabilityPackageParams(
  request: InstallAutomationCapabilityPackageRequest,
): Omit<AutomationManageInstallCapabilityPackageParams, '_meta'> {
  return {
    request:
      AutomationManageInstallCapabilityPackageParamsSchema.shape.request.parse(
        asJson(request),
      ),
  };
}

/** A review approval's wire params: its pin as JSON, and its ticket. */
export function automationManageApproveParams(
  request: ApproveAutomationSharedPipelineReviewRequest,
  callerTicket: string,
): Omit<AutomationManageApproveSharedPipelineReviewParams, '_meta'> {
  return {
    id: request.id,
    installPin:
      AutomationManageApproveSharedPipelineReviewParamsSchema.shape.installPin.parse(
        request.installPin,
      ),
    ...(request.runNow !== undefined && { runNow: request.runNow }),
    callerTicket,
  };
}

/**
 * The key a capability package install answers its stage's result under:
 * absent for Stage B and a removal, which answer nothing.
 */
const CAPABILITY_PACKAGE_RESULT = 'result';

/** Main's answer to a capability package install stage. */
export function toAutomationCapabilityPackageAnswer(
  result:
    | InstallAutomationPipelinesResponse
    | PreviewAutomationPipelinesResponse
    | undefined,
): Record<string, CanopyJsonValue> {
  return toAutomationManageAnswer(
    result === undefined ? {} : { [CAPABILITY_PACKAGE_RESULT]: result },
  );
}

// --------------------------------------------------------- response checks

function isActivityLike(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string';
}

function isOptional(value: unknown, check: (v: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function isMutationResponse(
  value: unknown,
): value is AutomationMutationResponse {
  if (!isRecord(value)) return false;
  if (value.ok === true)
    return (
      isOptional(value.activity, isActivityLike) &&
      isOptional(value.run, isActivityLike) &&
      isOptional(value.created, (v) => typeof v === 'boolean') &&
      isOptional(value.artifactRepublishFailure, isRecord)
    );
  return (
    value.ok === false &&
    typeof value.error === 'string' &&
    value.needs === undefined &&
    isOptional(value.coworkFolderMissing, isRecord)
  );
}

function isMoveResponse(
  value: unknown,
): value is AutomationScheduleMoveResponse {
  if (isMutationResponse(value)) return true;
  if (!isRecord(value) || value.ok !== false || typeof value.error !== 'string')
    return false;
  if (value.needs === 'destination')
    return (
      Array.isArray(value.candidates) &&
      value.candidates.every(
        (candidate) =>
          isRecord(candidate) &&
          isRecord(candidate.destination) &&
          typeof candidate.label === 'string',
      )
    );
  return value.needs === 'models' && isRecord(value.preflight);
}

function isListResponse(value: unknown): value is AutomationsListResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.activities) &&
    value.activities.every(isActivityLike) &&
    Array.isArray(value.recentRuns) &&
    value.recentRuns.every(isActivityLike)
  );
}

/** Main's own step threw: the page gets its message, as it always did. */
function throwOwnerFailure(response: unknown): void {
  if (isRecord(response) && typeof response[OWNER_FAILURE] === 'string')
    throw new CanopyOperationError({
      kind: 'internal',
      message: response[OWNER_FAILURE],
      retry: { kind: 'never' },
    });
}

function unexpected(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: 'Automations answered with something unexpected.',
    retry: { kind: 'never' },
  });
}

/** The page's list, or a refusal: never another shape. */
export function readAutomationManageList(
  response: unknown,
): AutomationsListResponse {
  throwOwnerFailure(response);
  if (!isListResponse(response)) throw unexpected();
  return response;
}

/** A create, delete or Run now answer, or a refusal: never another shape. */
export function readAutomationManageMutation(
  response: unknown,
): AutomationMutationResponse {
  throwOwnerFailure(response);
  if (!isMutationResponse(response)) throw unexpected();
  return response;
}

function isInstallSharedResponse(
  value: unknown,
): value is InstallSharedAutomationResponse {
  if (!isRecord(value)) return false;
  if (value.ok === true)
    return (
      typeof value.automationId === 'string' &&
      (value.outcome === 'installed' || value.outcome === 'updated') &&
      isOptional(
        value.leftOff,
        (leftOff) =>
          isRecord(leftOff) &&
          Array.isArray(leftOff.missingPlugins) &&
          leftOff.missingPlugins.every(isRecord) &&
          typeof leftOff.missingCount === 'number',
      )
    );
  return (
    value.ok === false &&
    typeof value.error === 'string' &&
    isOptional(value.enableRefused, (v) => v === true) &&
    isOptional(
      value.rollbackFailures,
      (v) => Array.isArray(v) && v.every(isRecord),
    )
  );
}

function isPipelinesResponse(
  value: unknown,
): value is
  | InstallAutomationPipelinesResponse
  | PreviewAutomationPipelinesResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.pipelines) &&
    value.pipelines.every(
      (pipeline) =>
        isRecord(pipeline) &&
        typeof pipeline.key === 'string' &&
        typeof pipeline.pipelineContentHash === 'string',
    )
  );
}

/** A shared install's answer, or its refusal: never another shape. */
export function readAutomationManageInstallShared(
  response: unknown,
): InstallSharedAutomationResponse {
  throwOwnerFailure(response);
  if (!isInstallSharedResponse(response)) throw unexpected();
  return response;
}

/**
 * A capability package install stage's answer: Stage A's pipelines (or
 * their preview), or nothing for Stage B and a removal. A failed step
 * throws its message, as the IPC always did.
 */
export function readAutomationManageCapabilityPackage(
  response: unknown,
):
  | InstallAutomationPipelinesResponse
  | PreviewAutomationPipelinesResponse
  | undefined {
  throwOwnerFailure(response);
  if (!isRecord(response)) throw unexpected();
  const result = response[CAPABILITY_PACKAGE_RESULT];
  if (result === undefined) return undefined;
  if (!isPipelinesResponse(result)) throw unexpected();
  return result;
}

/** A move's answer, including the choices it asks for. */
export function readAutomationManageMove(
  response: unknown,
): AutomationScheduleMoveResponse {
  throwOwnerFailure(response);
  if (!isMoveResponse(response)) throw unexpected();
  return response;
}
