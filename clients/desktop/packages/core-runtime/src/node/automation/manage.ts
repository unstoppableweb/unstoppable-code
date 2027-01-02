import { isDeepStrictEqual } from 'node:util';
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
  type AutomationManageSetEnabledParams,
  type AutomationManageUpdateParams,
  type AutomationEdit,
  type AutomationRunSettle,
  type AutomationRunSettled,
  type AutomationStateCommit,
  type AutomationStateResult,
  type CoreAutomationRunRecord,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { USAGE_RESUME_NOT_PENDING } from '@canopy/protocol/automations';
import {
  AUTOMATION_MANAGE_APP_OPEN_MESSAGE,
  AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE,
  AUTOMATION_MANAGE_OWNER_FAILURE,
  automationManageNeedsDesktop,
  RemoteScheduleRunSchema,
  type AutomationManageNeedsDesktopReason,
  type RemoteScheduleChange,
  type ServedSchedulableWorkflows,
  type SupportedScheduleCreate,
} from '@canopy/protocol/automations/schedule-manage';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  named,
  pairingReach,
  type PairingReach,
  type PairingReachPorts,
} from './paired-schedule';

export type AutomationManageOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.automation.manage' }
>;
type ManageRequest = AutomationManageOwnerRequest['request'];
type Answer = AutomationManageResult['response'];

export interface AutomationManageHost {
  raise(
    request: AutomationManageOwnerRequest,
    signal: AbortSignal,
  ): Promise<Answer | null>;
  presence?(): 'attached' | 'unserved' | 'detached';
  peerHeld?(): Promise<boolean>;
}

export interface AutomationManageStore {
  get(signal: AbortSignal): Promise<AutomationStateResult>;
}

export interface NoOwnerManageStore extends AutomationManageStore {
  commit(
    input: AutomationStateCommit,
    signal: AbortSignal,
    edit: AutomationEdit,
    admit: () => Promise<void>,
  ): Promise<{ revision: string; updatedAt: string }>;
  deleteRuns(activityId: string, signal: AbortSignal): Promise<void>;
  append(run: CoreAutomationRunRecord, signal: AbortSignal): Promise<void>;
  settle(
    settle: AutomationRunSettle,
    signal: AbortSignal,
  ): Promise<AutomationRunSettled>;
}

export interface NoOwnerManageCall {
  readonly store: NoOwnerManageStore;
  readonly read: AutomationStateResult;
  readonly admit: () => Promise<void>;
  readonly detached: () => boolean;
  readonly pairedAction: (action: unknown) => Promise<void>;
  readonly approval: () => Promise<AutomationManageApproval>;
  readonly viewer: AutomationManageViewer;
  readonly signal: AbortSignal;
}

export interface NoOwnerWorkflowListCall extends Pick<
  NoOwnerManageCall,
  'read' | 'viewer' | 'signal'
> {
  readonly projectIds: readonly string[];
  readonly appOpen: boolean;
}

export type AdmittedCreate =
  | { readonly kind: 'admitted'; readonly request: SupportedScheduleCreate }
  | { readonly kind: 'refused'; readonly answer: AutomationManageResult };

export interface NoOwnerManage {
  admitCreate(
    request: AutomationManageCreateParams['request'],
    call: Pick<NoOwnerManageCall, 'read' | 'viewer' | 'signal'>,
  ): Promise<AdmittedCreate>;
  admitStart(
    op: 'setEnabled' | 'runNow',
    id: string,
    call: Pick<NoOwnerManageCall, 'read' | 'viewer' | 'signal'>,
  ): Promise<AutomationManageResult | null>;
  list(
    params: AutomationManageListParams,
    call: NoOwnerManageCall,
  ): Promise<AutomationManageResult>;
  listWorkflows(
    call: NoOwnerWorkflowListCall,
  ): Promise<ServedSchedulableWorkflows>;
  create(
    params: AutomationManageCreateParams,
    call: NoOwnerManageCall,
  ): Promise<AutomationManageResult>;
  delete(
    params: AutomationManageDeleteParams,
    call: NoOwnerManageCall,
  ): Promise<AutomationManageResult>;
  setEnabled(
    params: AutomationManageSetEnabledParams,
    call: NoOwnerManageCall,
  ): Promise<AutomationManageResult>;
  runNow(
    params: AutomationManageRunNowParams,
    call: NoOwnerManageCall,
  ): Promise<AutomationManageResult | null>;
  recordRefusedRun(
    id: string,
    call: Pick<NoOwnerManageCall, 'read' | 'store' | 'signal'>,
  ): Promise<string | null>;
}

export interface AutomationManagePairingAccess {
  readonly deviceId: string;
  readonly workspaceIds: readonly string[];
  readonly refusal: () => CanopyOperationError;
}

export interface AutomationManageApproval {
  readonly deviceId?: string;
  readonly workspaceIds: readonly string[];
  readonly resolve: PairingReachPorts['resolve'];
  readonly reaches: (action: unknown) => Promise<PairingReach>;
}

export interface AutomationManagePairing extends PairingReachPorts {
  readonly access: (
    ctx: CanopyHandlerContext,
  ) => Promise<AutomationManagePairingAccess>;
}

export type ScheduleOwnership = 'ours' | 'theirs' | 'unknown';

export interface AutomationManageWorkflows {
  readonly own: ReadonlySet<string>;
  readonly undecided: boolean;
}

export interface AutomationManageViewer {
  readonly accountId: string;
  readonly executionContext: string;
  readonly owned: (
    activities: readonly unknown[],
    id?: string,
  ) => Promise<ReadonlySet<string>>;
  readonly creates: (
    action: unknown,
    executionContext: unknown,
  ) => Promise<ScheduleOwnership>;
  readonly workflows: (
    pipelineIds: readonly string[],
  ) => Promise<AutomationManageWorkflows>;
  readonly current: () => Promise<boolean>;
}

export interface AutomationManageOwnership {
  readonly viewer: (signal: AbortSignal) => Promise<AutomationManageViewer>;
  readonly changed: () => CanopyOperationError;
}

export interface AutomationManageRemoteGate {
  readonly remoteCaller: (ctx: CanopyHandlerContext) => boolean;
  readonly detached?: {
    readonly host: NoOwnerManage;
    readonly store: NoOwnerManageStore;
  };
  readonly pairing?: AutomationManagePairing;
  readonly ownership?: AutomationManageOwnership;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordsOf(
  { state }: AutomationStateResult,
  id: string,
): readonly unknown[] {
  return (state?.activities ?? []).filter(
    (record) => isRecord(record) && record.id === id,
  );
}

function withoutMeta<T extends { _meta?: unknown }>(
  params: T,
): Omit<T, '_meta'> {
  const request = { ...params };
  delete request._meta;
  return request;
}

function withoutTicket<T extends { callerTicket?: unknown }>(
  params: T,
): Omit<T, 'callerTicket'> {
  const request = { ...params };
  delete request.callerTicket;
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

export async function createRefusedByOwnership(
  viewer: AutomationManageViewer,
  action: unknown,
  executionContext?: unknown,
): Promise<AutomationManageNeedsDesktopReason | null> {
  const verdict = await viewer.creates(action, executionContext);
  if (verdict === 'ours') return null;
  return verdict === 'theirs' ? 'organization' : 'unreadable';
}

function pairedDevicesOnly(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Only a paired device can ask for this list.',
    retry: { kind: 'never' },
  });
}

function unexpectedAnswer(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: 'Automations answered with something unexpected.',
    retry: { kind: 'never' },
  });
}

function identified(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function remoteChange(
  response: Answer,
  op: Exclude<ServedOp, 'list'>,
  requested: string | undefined,
): RemoteScheduleChange {
  if (response.ok === true) {
    const { activity } = response;
    const id =
      requested ??
      identified(response.id) ??
      (isRecord(activity) ? identified(activity.id) : undefined);
    const run =
      op === 'runNow'
        ? RemoteScheduleRunSchema.safeParse(response.run).data
        : undefined;
    return {
      ok: true,
      ...(id !== undefined && { id }),
      ...(run !== undefined && {
        run: {
          id: run.id,
          ...(run.status !== undefined && { status: run.status }),
        },
      }),
    };
  }
  const error =
    response.ok === false
      ? response.error
      : response[AUTOMATION_MANAGE_OWNER_FAILURE];
  if (typeof error !== 'string') throw unexpectedAnswer();
  return {
    ok: false,
    error,
    ...(requested !== undefined && { id: requested }),
  };
}

async function toPairedDevice(
  op: Exclude<ServedOp, 'list'>,
  requested: string | undefined,
  answered: Promise<AutomationManageResult>,
): Promise<AutomationManageResult> {
  const { revision, response } = await answered;
  return { revision, response: { ...remoteChange(response, op, requested) } };
}

type ServedOp = 'list' | 'create' | 'delete' | 'setEnabled' | 'runNow';

interface ServedCall {
  readonly op: ServedOp;
  readonly ctx: CanopyHandlerContext;
  readonly viewer: AutomationManageViewer;
  readonly read?: AutomationStateResult;
  readonly forward:
    | ((confirmViewer: () => Promise<void>) => Promise<AutomationManageResult>)
    | undefined;
  readonly detached: (
    noOwner: NoOwnerManage,
    call: NoOwnerManageCall,
  ) => Promise<AutomationManageResult | null>;
}

interface ChangeCall extends Pick<ServedCall, 'ctx' | 'detached'> {
  readonly op: Exclude<ServedOp, 'list' | 'create'>;
  readonly id: string;
  readonly startsWork: boolean;
  readonly removesWorkflow?: boolean;
  readonly missing?: string;
  readonly forward: () => Promise<AutomationManageResult>;
}

function workflowOf(record: unknown): string | undefined {
  const action = isRecord(record) ? record.action : undefined;
  return isRecord(action) &&
    action.type === 'worktree_pipeline' &&
    (action.pipelineSource ?? 'user') === 'user' &&
    typeof action.pipelineId === 'string'
    ? action.pipelineId
    : undefined;
}

function handsInstallToSibling(record: unknown): boolean {
  return isRecord(record) && record.installedFrom !== undefined;
}

const REMOTE_CALLER = { kind: 'remote_control' } as const;

const UNTYPED_OWNER_LIST_NOT_FORWARDED = undefined;

export function createAutomationManageHandlers(
  store: AutomationManageStore,
  host: AutomationManageHost,
  gate?: AutomationManageRemoteGate,
): {
  list(
    params: AutomationManageListParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  listWorkflows(ctx: CanopyHandlerContext): Promise<ServedSchedulableWorkflows>;
  create(
    params: AutomationManageCreateParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  delete(
    params: AutomationManageDeleteParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  setEnabled(
    params: AutomationManageSetEnabledParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  runNow(
    params: AutomationManageRunNowParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  moveSchedule(
    params: AutomationManageMoveScheduleParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  installShared(
    params: AutomationManageInstallSharedParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  installCapabilityPackage(
    params: AutomationManageInstallCapabilityPackageParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  approveSharedPipelineReview(
    params: AutomationManageApproveSharedPipelineReviewParams,
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageResult>;
  update(
    params: AutomationManageUpdateParams,
    ctx: CanopyHandlerContext,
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

  const remote = (ctx: CanopyHandlerContext): boolean =>
    gate?.remoteCaller(ctx) === true;
  const presence = (): 'attached' | 'unserved' | 'detached' =>
    host.presence?.() ?? 'unserved';
  const peerHeld = async (): Promise<boolean> =>
    host.peerHeld === undefined ? true : host.peerHeld();
  const needsDesktop = (
    reason: Parameters<typeof automationManageNeedsDesktop>[0],
  ): CanopyOperationError =>
    new CanopyOperationError(
      automationManageNeedsDesktop(reason, presence() !== 'detached'),
    );
  const admittedByOpenApp = async <T>(
    admit: (noOwner: NoOwnerManage) => Promise<T>,
  ): Promise<T> => {
    const noOwner = gate?.detached?.host;
    if (noOwner === undefined) throw needsDesktop('unsupported_request');
    try {
      return await admit(noOwner);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE
      )
        throw new CanopyOperationError(
          { ...error.payload, message: AUTOMATION_MANAGE_APP_OPEN_MESSAGE },
          error,
        );
      throw error;
    }
  };
  const readStore = gate?.detached?.store ?? store;

  const projectAccess = async (
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManagePairingAccess> => {
    const pairing = gate?.pairing;
    if (pairing === undefined) throw needsDesktop('unsupported_request');
    const access = await pairing.access(ctx);
    if (access.workspaceIds.length === 0) throw access.refusal();
    return access;
  };

  const paired = async (
    action: unknown,
    ctx: CanopyHandlerContext,
  ): Promise<void> => {
    const pairing = gate?.pairing;
    if (pairing === undefined) throw needsDesktop('unsupported_request');
    const access = await projectAccess(ctx);
    const reach = await pairingReach(
      action,
      pairing,
      access.workspaceIds,
      ctx.signal,
    );
    if (reach === 'unscoped') throw needsDesktop('unsupported_request');
    if (reach === 'unreadable') throw needsDesktop('unreadable');
    if (reach === 'refused') throw access.refusal();
  };

  const pairedToStop = async (
    action: unknown,
    ctx: CanopyHandlerContext,
  ): Promise<void> => {
    if (!isRecord(action) || action.type === 'worktree_pipeline')
      return paired(action, ctx);
    const projects = [
      action.workspaceId,
      action.chatProjectId,
      action.projectId,
    ]
      .map(named)
      .filter((id) => id !== undefined);
    if (projects.length === 0) return;
    const access = await projectAccess(ctx);
    if (
      !projects.every((id) => id !== null && access.workspaceIds.includes(id))
    )
      throw access.refusal();
  };

  const viewerOf = (
    ctx: CanopyHandlerContext,
  ): Promise<AutomationManageViewer> => {
    if (gate?.ownership === undefined)
      return Promise.reject(needsDesktop('unsupported_request'));
    return gate.ownership.viewer(ctx.signal);
  };

  const sameViewer = async (viewer: AutomationManageViewer): Promise<void> => {
    if (!(await viewer.current()))
      throw gate?.ownership?.changed() ?? ownerUnavailable();
  };

  const served = async ({
    op,
    ctx,
    viewer,
    read,
    forward,
    detached,
  }: ServedCall): Promise<AutomationManageResult> => {
    const now = presence();
    if (now === 'attached' && forward !== undefined)
      return forward(() => sameViewer(viewer));
    const noOwner = gate?.detached;
    if (now === 'unserved' || noOwner === undefined) throw ownerUnavailable();
    if (op !== 'list' && (await peerHeld())) throw ownerUnavailable();
    const answer = await detached(noOwner.host, {
      store: noOwner.store,
      read: read ?? (await noOwner.store.get(ctx.signal)),
      signal: ctx.signal,
      detached: () => presence() === 'detached',
      pairedAction: (action) => paired(action, ctx),
      approval: async () => {
        const pairing = gate?.pairing;
        if (pairing === undefined)
          return {
            workspaceIds: [],
            resolve: (): Promise<undefined> => Promise.resolve(undefined),
            reaches: (): Promise<PairingReach> => Promise.resolve('refused'),
          };
        const { deviceId, workspaceIds } = await projectAccess(ctx);
        return {
          deviceId,
          workspaceIds,
          resolve: pairing.resolve,
          reaches: (action): Promise<PairingReach> =>
            pairingReach(action, pairing, workspaceIds, ctx.signal),
        };
      },
      viewer,
      admit: async () => {
        await sameViewer(viewer);
        if (presence() !== 'detached' || (await peerHeld()))
          throw ownerUnavailable();
      },
    });
    if (answer === null) throw ownerUnavailable();
    if (op === 'list') await sameViewer(viewer);
    return answer;
  };

  const changed = async (
    request: ChangeCall,
  ): Promise<AutomationManageResult> => {
    const {
      op,
      id,
      ctx,
      startsWork,
      removesWorkflow = false,
      missing = AUTOMATION_MANAGE_NOT_FOUND_MESSAGE,
      forward,
      detached,
    } = request;
    const { deviceId } = await projectAccess(ctx);
    const viewer = await viewerOf(ctx);
    const read = await readStore.get(ctx.signal);
    const activities = read.state?.activities ?? [];
    if (!(await viewer.owned(activities, id)).has(id))
      return {
        revision: read.revision,
        response: { ok: false, error: missing },
      };
    const records = recordsOf(read, id);
    const check = startsWork ? paired : pairedToStop;
    for (const record of records) {
      const saved: Record<string, unknown> = isRecord(record) ? record : {};
      try {
        await check(saved.action, ctx);
      } catch (error) {
        const noOwner = gate?.detached;
        if (
          noOwner !== undefined &&
          op === 'runNow' &&
          saved.createdByDeviceId === deviceId
        )
          await noOwner.host.recordRefusedRun(id, {
            read,
            store: noOwner.store,
            signal: ctx.signal,
          });
        throw error;
      }
    }
    if (
      removesWorkflow ||
      (op === 'delete' && records.some(handsInstallToSibling))
    ) {
      const owned = await viewer.owned(activities);
      const workflows = new Set(records.map(workflowOf));
      const reachesHidden = activities.some((record) => {
        const workflow = workflowOf(record);
        return (
          workflow !== undefined &&
          workflows.has(workflow) &&
          !(
            isRecord(record) &&
            typeof record.id === 'string' &&
            owned.has(record.id)
          )
        );
      });
      if (reachesHidden) throw needsDesktop('workflow_page');
    }
    return served({
      op,
      ctx,
      viewer,
      read,
      forward: async (confirmViewer) => {
        if (startsWork && op !== 'delete') {
          const refused = await admittedByOpenApp((noOwner) =>
            noOwner.admitStart(op, id, { read, viewer, signal: ctx.signal }),
          );
          if (refused !== null) return refused;
          const latest = await readStore.get(ctx.signal);
          if (!isDeepStrictEqual(recordsOf(latest, id), records))
            return change(request);
        }
        await confirmViewer();
        return forward();
      },
      detached,
    });
  };

  const change = (request: ChangeCall): Promise<AutomationManageResult> =>
    toPairedDevice(request.op, request.id, changed(request));

  const createOwned = async (
    viewer: AutomationManageViewer,
    action: unknown,
    executionContext: unknown,
  ): Promise<void> => {
    if (action === undefined) return;
    const refused = await createRefusedByOwnership(
      viewer,
      action,
      executionContext,
    );
    if (refused !== null) throw needsDesktop(refused);
  };

  const withheld = (ctx: CanopyHandlerContext): void => {
    if (remote(ctx)) throw needsDesktop('unsupported_request');
  };

  return {
    list: async (params, ctx) => {
      const request: ManageRequest = { op: 'list', ...withoutMeta(params) };
      if (!remote(ctx)) return handle(request, undefined, ctx.signal);
      await projectAccess(ctx);
      return served({
        op: 'list',
        ctx,
        viewer: await viewerOf(ctx),
        forward: UNTYPED_OWNER_LIST_NOT_FORWARDED,
        detached: (noOwner, call) => noOwner.list(params, call),
      });
    },
    listWorkflows: async (ctx) => {
      const pairing = gate?.pairing;
      if (!remote(ctx) || pairing === undefined) throw pairedDevicesOnly();
      const { workspaceIds } = await projectAccess(ctx);
      const viewer = await viewerOf(ctx);
      const now = presence();
      const noOwner = gate?.detached;
      if (now === 'unserved' || noOwner === undefined) throw ownerUnavailable();
      const answer = await noOwner.host.listWorkflows({
        read: await noOwner.store.get(ctx.signal),
        viewer,
        signal: ctx.signal,
        projectIds: workspaceIds,
        appOpen: now === 'attached',
      });
      await sameViewer(viewer);
      if (presence() !== now) throw ownerUnavailable();
      const access = await projectAccess(ctx);
      if (
        !answer.taskProjectIds.every((id) => access.workspaceIds.includes(id))
      )
        throw access.refusal();
      return answer;
    },
    create: async (params, ctx) => {
      const request: ManageRequest = { op: 'create', ...withoutMeta(params) };
      if (!remote(ctx)) return handle(request, undefined, ctx.signal);
      const { executionContext, ...asked } = params.request;
      const { action } = asked;
      await paired(action, ctx);
      const viewer = await viewerOf(ctx);
      await createOwned(viewer, action, executionContext);
      return toPairedDevice(
        'create',
        undefined,
        served({
          op: 'create',
          ctx,
          viewer,
          forward: async (confirmViewer) => {
            const read = await readStore.get(ctx.signal);
            const create = await admittedByOpenApp((noOwner) =>
              noOwner.admitCreate(asked, { read, viewer, signal: ctx.signal }),
            );
            if (create.kind === 'refused') return create.answer;
            const { deviceId } = await projectAccess(ctx);
            await confirmViewer();
            return handle(
              {
                op: 'create',
                request: {
                  ...create.request,
                  executionContext: viewer.executionContext,
                },
                caller: {
                  ...REMOTE_CALLER,
                  accountId: viewer.accountId,
                  deviceId,
                },
              },
              undefined,
              ctx.signal,
            );
          },
          detached: (noOwner, call) => noOwner.create(params, call),
        }),
      );
    },
    delete: async (params, ctx) => {
      const request: ManageRequest = { op: 'delete', ...withoutMeta(params) };
      const pendingOnly = params.pendingUsageLimitResumeOnly === true;
      const target = pendingOnly ? undefined : params.id;
      if (!remote(ctx)) return handle(request, target, ctx.signal);
      return change({
        op: 'delete',
        id: params.id,
        ctx,
        startsWork: false,
        removesWorkflow: params.workflow === true,
        ...(pendingOnly && { missing: USAGE_RESUME_NOT_PENDING }),
        forward: () =>
          handle(
            {
              op: 'delete',
              ...withoutTicket(withoutMeta(params)),
              caller: REMOTE_CALLER,
            },
            target,
            ctx.signal,
          ),
        detached: (noOwner, call) => noOwner.delete(params, call),
      });
    },
    setEnabled: async (params, ctx) => {
      const request: ManageRequest = {
        op: 'setEnabled',
        ...withoutMeta(params),
      };
      if (!remote(ctx)) return handle(request, params.id, ctx.signal);
      return change({
        op: 'setEnabled',
        id: params.id,
        ctx,
        startsWork: params.enabled,
        forward: () =>
          handle(
            {
              op: 'setEnabled',
              id: params.id,
              enabled: params.enabled,
              caller: REMOTE_CALLER,
            },
            params.id,
            ctx.signal,
          ),
        detached: (noOwner, call) => noOwner.setEnabled(params, call),
      });
    },
    runNow: async (params, ctx) => {
      const request: ManageRequest = { op: 'runNow', ...withoutMeta(params) };
      if (!remote(ctx)) return handle(request, params.id, ctx.signal);
      return change({
        op: 'runNow',
        id: params.id,
        ctx,
        startsWork: true,
        forward: () => handle(request, params.id, ctx.signal),
        detached: (noOwner, call) => noOwner.runNow(params, call),
      });
    },
    moveSchedule: async (params, ctx) => {
      withheld(ctx);
      return handle(
        { op: 'moveSchedule', ...withoutMeta(params) },
        params.id,
        ctx.signal,
      );
    },
    installShared: async (params, ctx) => {
      withheld(ctx);
      return handle(
        { op: 'installShared', ...withoutMeta(params) },
        params.existingAutomationId,
        ctx.signal,
      );
    },
    installCapabilityPackage: async (params, ctx) => {
      withheld(ctx);
      return handle(
        { op: 'installCapabilityPackage', ...withoutMeta(params) },
        undefined,
        ctx.signal,
      );
    },
    approveSharedPipelineReview: async (params, ctx) => {
      withheld(ctx);
      return handle(
        { op: 'approveSharedPipelineReview', ...withoutMeta(params) },
        params.id,
        ctx.signal,
      );
    },
    update: async (params, ctx) => {
      withheld(ctx);
      return handle(
        { op: 'update', ...withoutMeta(params) },
        params.id,
        ctx.signal,
      );
    },
  };
}
