import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { AUTOMATION_MANAGE_OWNER_FAILURE } from '@canopy/protocol/automations/schedule-manage';
import {
  AutomationManageAnswerSchema,
  AutomationManageApproveSharedPipelineReviewParamsSchema,
  AutomationManageCreateParamsSchema,
  AutomationManageInstallCapabilityPackageParamsSchema,
  AutomationManageInstallSharedParamsSchema,
  AutomationManageMoveScheduleParamsSchema,
  AutomationManageUpdateParamsSchema,
  type AutomationManageApproveSharedPipelineReviewParams,
  type AutomationManageDeleteParams,
  type AutomationManageInstallCapabilityPackageParams,
  type AutomationManageInstallSharedParams,
  type AutomationManageMoveScheduleParams,
  type AutomationManageUpdateParams,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import type {
  ApproveAutomationSharedPipelineReviewRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  AutomationScheduleMoveResponse,
  AutomationsListResponse,
  AutomationUpdatePatch,
  AutomationUpdateRequest,
  InstallAutomationCapabilityPackageRequest,
  InstallAutomationPipelinesResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  PreviewAutomationPipelinesResponse,
} from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';
import type { SharedAutomationInstaller } from './shared-automation-install';

function asJson(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function toAutomationManageCreateRequest(
  request: unknown,
): Record<string, CanopyJsonValue> {
  return AutomationManageCreateParamsSchema.shape.request.parse(
    asJson(request),
  );
}

const UPDATE_TOO_LARGE =
  'This schedule is too large to save. Shorten it and try again.';

const UPDATE_FIELDS: Readonly<Record<keyof AutomationUpdatePatch, true>> = {
  name: true,
  schedule: true,
  action: true,
  enabled: true,
  ifCommand: true,
  installedFrom: true,
  targetRequirement: true,
  dependencies: true,
  artifactRepublish: true,
  reviewedRevision: true,
  reviewedWorkflowText: true,
};

function automationManageUpdatePatch(
  request: AutomationUpdateRequest,
): AutomationManageUpdateParams['patch'] {
  const patch = Object.fromEntries(
    Object.entries(request).filter(([field]) =>
      Object.prototype.hasOwnProperty.call(UPDATE_FIELDS, field),
    ),
  );
  const parsed = AutomationManageUpdateParamsSchema.shape.patch.safeParse(
    asJson(patch),
  );
  if (!parsed.success) throw new Error(UPDATE_TOO_LARGE);
  return parsed.data;
}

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
  return {
    [AUTOMATION_MANAGE_OWNER_FAILURE]:
      'The automations list is too large to show.',
  };
}

export function automationManageOwnerFailure(
  error: unknown,
): Record<string, CanopyJsonValue> {
  const message =
    error instanceof Error && error.message ? error.message : String(error);
  return { [AUTOMATION_MANAGE_OWNER_FAILURE]: message.slice(0, 4_000) };
}

export type AutomationManageTicketOp =
  | 'create'
  | 'delete'
  | 'setEnabled'
  | 'installShared'
  | 'approveSharedPipelineReview'
  | 'update';
const tickets = new Map<
  string,
  {
    readonly op: AutomationManageTicketOp;
    readonly caller: SharedAutomationInstaller;
    readonly target: string | undefined;
  }
>();

export async function withAutomationManageTicket<T>(
  op: AutomationManageTicketOp,
  caller: SharedAutomationInstaller,
  run: (ticket: string) => Promise<T>,
  target?: string,
): Promise<T> {
  const ticket = randomUUID();
  tickets.set(ticket, { op, caller, target });
  try {
    return await run(ticket);
  } finally {
    tickets.delete(ticket);
  }
}

export function takeAutomationManageCaller(
  op: AutomationManageTicketOp,
  ticket: string | undefined,
  target?: string,
): SharedAutomationInstaller | undefined {
  if (ticket === undefined) return undefined;
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  return entry?.op === op && entry.target === target ? entry.caller : undefined;
}

const updateAnswers = new Map<string, Promise<AutomationMutationResponse>>();

export function runAutomationManageUpdate(
  id: string,
  callerTicket: string,
  work: (
    caller: SharedAutomationInstaller,
  ) => Promise<AutomationMutationResponse>,
): Promise<AutomationMutationResponse> | undefined {
  const caller = takeAutomationManageCaller('update', callerTicket, id);
  if (!caller) return undefined;
  const answer = work(caller);
  updateAnswers.set(callerTicket, answer);
  return answer;
}

export function sendAutomationManageUpdate(
  request: AutomationUpdateRequest,
  caller: SharedAutomationInstaller,
  send: (
    params: Omit<AutomationManageUpdateParams, '_meta'>,
  ) => Promise<unknown>,
): Promise<AutomationMutationResponse> {
  const { composerOwner, expectedUpdatedAt } = request;
  return withAutomationManageTicket(
    'update',
    {
      ...caller,
      ...(composerOwner !== undefined && { composerOwner }),
      ...(expectedUpdatedAt !== undefined && { expectedUpdatedAt }),
    },
    async (callerTicket) => {
      const params = {
        id: request.id,
        patch: automationManageUpdatePatch(request),
        callerTicket,
      };
      try {
        return readAutomationManageMutation(await send(params));
      } catch (error) {
        tickets.delete(callerTicket);
        const answer = updateAnswers.get(callerTicket);
        if (answer === undefined) throw error;
        return await answer;
      } finally {
        updateAnswers.delete(callerTicket);
      }
    },
    request.id,
  );
}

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

const CAPABILITY_PACKAGE_RESULT = 'result';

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

function throwOwnerFailure(response: unknown): void {
  if (
    isRecord(response) &&
    typeof response[AUTOMATION_MANAGE_OWNER_FAILURE] === 'string'
  )
    throw new CanopyOperationError({
      kind: 'internal',
      message: response[AUTOMATION_MANAGE_OWNER_FAILURE],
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

export function readAutomationManageList(
  response: unknown,
): AutomationsListResponse {
  throwOwnerFailure(response);
  if (!isListResponse(response)) throw unexpected();
  return response;
}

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
      isOptional(value.activity, isRecord) &&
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

export function readAutomationManageInstallShared(
  response: unknown,
): InstallSharedAutomationResponse {
  throwOwnerFailure(response);
  if (!isInstallSharedResponse(response)) throw unexpected();
  return response;
}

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

export function readAutomationManageMove(
  response: unknown,
): AutomationScheduleMoveResponse {
  throwOwnerFailure(response);
  if (!isMoveResponse(response)) throw unexpected();
  return response;
}
