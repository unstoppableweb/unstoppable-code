import {
  AUTOMATION_MANAGE_NOT_FOUND_MESSAGE,
  type AutomationManageApproveSharedPipelineReviewParams,
  type AutomationManageCreateParams,
  type AutomationManageInstallCapabilityPackageParams,
  type AutomationManageInstallSharedParams,
  type AutomationManageDeleteParams,
  type AutomationManageListParams,
  type AutomationManageMoveScheduleParams,
  type AutomationManageResult,
  type AutomationManageRunNowParams,
  type AutomationStateResult,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

/** The owner request one Automations page call raises. */
export type AutomationManageOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.automation.manage' }
>;
type ManageRequest = AutomationManageOwnerRequest['request'];
type Answer = AutomationManageResult['response'];

/**
 * Electron main as the automation store's owner host (CAN-9910 W611): it
 * answers one Automations page request the daemon admitted, or `null` when
 * no desktop owner serves it now (none attached, one that left or one that
 * missed the deadline). An owner failure throws.
 */
export interface AutomationManageHost {
  raise(
    request: AutomationManageOwnerRequest,
    signal: AbortSignal,
  ): Promise<Answer | null>;
}

/** The store read the daemon admits each request against. */
export interface AutomationManageStore {
  get(signal: AbortSignal): Promise<AutomationStateResult>;
}

function holds(state: AutomationStateResult['state'], id: string): boolean {
  return (
    state?.activities.some(
      (record) =>
        typeof record === 'object' &&
        record !== null &&
        !Array.isArray(record) &&
        record.id === id,
    ) ?? false
  );
}

/** The request main sees: the daemon keeps its own `_meta`. */
function withoutMeta<T extends { _meta?: unknown }>(
  params: T,
): Omit<T, '_meta'> {
  const request = { ...params };
  delete request._meta;
  return request;
}

function ownerUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.automation.manage.ownerUnavailable',
    message: 'Automations are unavailable until the app reconnects.',
    retry: { kind: 'never' },
  });
}

/**
 * The daemon side of `core.automation.manage.*`: each request is read
 * against the daemon's own automation store first. A schedule the store
 * doesn't hold is refused here with the page's own message, and the owner
 * never sees it; any other request reaches the owner with the store
 * revision the daemon read, so main reloads a cache from another revision
 * before it acts. No owner fails closed: nothing runs elsewhere, and a write
 * the owner may have applied is never replayed.
 */
export function createAutomationManageHandlers(
  store: AutomationManageStore,
  host: AutomationManageHost,
): {
  list(
    params: AutomationManageListParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  create(
    params: AutomationManageCreateParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  delete(
    params: AutomationManageDeleteParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  runNow(
    params: AutomationManageRunNowParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  moveSchedule(
    params: AutomationManageMoveScheduleParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  installShared(
    params: AutomationManageInstallSharedParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  installCapabilityPackage(
    params: AutomationManageInstallCapabilityPackageParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
  approveSharedPipelineReview(
    params: AutomationManageApproveSharedPipelineReviewParams,
    signal: AbortSignal,
  ): Promise<AutomationManageResult>;
} {
  const handle = async (
    request: ManageRequest,
    target: string | undefined,
    signal: AbortSignal,
  ): Promise<AutomationManageResult> => {
    const { revision, state } = await store.get(signal);
    if (target !== undefined && !holds(state, target))
      return {
        revision,
        response: { ok: false, error: AUTOMATION_MANAGE_NOT_FOUND_MESSAGE },
      };
    const response = await host.raise(
      { action: 'owner.automation.manage', revision, request },
      signal,
    );
    if (response === null) throw ownerUnavailable();
    return { revision, response };
  };
  return {
    list: (params, signal) =>
      handle({ op: 'list', ...withoutMeta(params) }, undefined, signal),
    // A new schedule has no id the store could hold yet.
    create: (params, signal) =>
      handle({ op: 'create', ...withoutMeta(params) }, undefined, signal),
    // Cancelling a pending usage-limit resume that already went answers
    // main's own "no longer pending", so the daemon doesn't refuse it first.
    delete: (params, signal) =>
      handle(
        { op: 'delete', ...withoutMeta(params) },
        params.pendingUsageLimitResumeOnly === true ? undefined : params.id,
        signal,
      ),
    runNow: (params, signal) =>
      handle({ op: 'runNow', ...withoutMeta(params) }, params.id, signal),
    moveSchedule: (params, signal) =>
      handle({ op: 'moveSchedule', ...withoutMeta(params) }, params.id, signal),
    // CAN-9910 (W622): a fresh copy has no id yet; an update applies only to
    // an installed copy the store holds, refused with the dialog's own
    // message as main refused it.
    installShared: (params, signal) =>
      handle(
        { op: 'installShared', ...withoutMeta(params) },
        params.existingAutomationId,
        signal,
      ),
    // Stage A runs before the automation exists, and a removal may follow a
    // failed save: main checks the request as it always has.
    installCapabilityPackage: (params, signal) =>
      handle(
        { op: 'installCapabilityPackage', ...withoutMeta(params) },
        undefined,
        signal,
      ),
    approveSharedPipelineReview: (params, signal) =>
      handle(
        { op: 'approveSharedPipelineReview', ...withoutMeta(params) },
        params.id,
        signal,
      ),
  };
}
