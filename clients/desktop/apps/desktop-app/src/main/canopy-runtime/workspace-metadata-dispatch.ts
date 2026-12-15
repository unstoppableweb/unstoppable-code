import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  CORE_WORKSPACE_METADATA_GRANTS,
  CoreWorkspacePlanDetectionUpdateParamsSchema,
  CoreWorkspacePrivateMemoryUpdateParamsSchema,
  CoreWorkspaceUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import type { WorkspaceRepoData } from '@canopy/desktop-shared/types';
import type { WorkspaceMoveRequest } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type { WorkspaceRepositoryCandidate } from '@canopy/core-runtime/node/w5/workspace-metadata/repositories';
import type { W5BoundaryOptions } from '@canopy/core-runtime/node/w5/boundary-operation';
import {
  WorkspaceMetadataRefusedError,
  type WorkspaceMetadataPatch,
  type WorkspaceMetadataUpdateRequest,
} from '../lib/workspace-metadata';
import type { WorkspaceMetadataRefusal } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import {
  updateWorkspacePrivateMemory,
  type WorkspacePrivateMemoryUpdateOutcome,
  type WorkspacePrivateMemoryUpdateRequest,
} from '../lib/workspace-private-memory';
import {
  addWorkspaceRepository,
  removeWorkspaceRepository,
  type WorkspaceRepositoryRemoveOutcome,
  type WorkspaceRepositoryRemoveRequest,
} from '../lib/workspace-repositories';
import {
  updateWorkspacePlanDetection,
  type WorkspacePlanDetectionUpdateRequest,
  type WorktreeHooksSetPausedOutcome,
} from '../lib/workspace-script-hook-settings';
import type { WorkspaceRetentionUpdateOutcome } from '../lib/workspace-retention';
import type { WorktreeUpdateOutcome } from '../lib/worktree-update';
import type { WorkspacePluginsUpdateOutcome } from '../lib/workspace-plugin-defaults';
import type { CoworkSettingsUpdateOutcome } from '../lib/cowork-workspace-crud';
import {
  mayHaveBeenSaved,
  routeWorkspacePlanDetectionUpdate,
  routeWorkspacePrivateMemoryUpdate,
  routeWorkspaceReorder,
  routeWorkspaceRepositoryAdd,
  routeWorkspaceRepositoryRemove,
  routeWorkspaceUpdate,
  withWorkspaceRepositoryChange,
  workspaceRepositoryAddParams,
  workspaceRepositoryRemoveParams,
} from '../lib/daemon-workspace-metadata-route';
import { recordWorkspaceCrudTelemetry } from '../lib/desktop-telemetry';
import { notifyWorkspaceMemoryBindingChanged } from '../lib/workspace-memory-binding-events';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { notifyScriptActionsRepositoryAdd } from '../services/script-actions-lifecycle';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache';
import type { DesktopCanopyDispatcher } from './desktop-runtime';

/*
 * `core.workspace.update` and `core.workspace.reorder` are no projections:
 * only the daemon decides them (CAN-9912 C1), through `saveMetadata`,
 * `saveOrder` and `saveWorkspaceOrder` below; only the Cowork save's
 * presentation part (`updateCoworkMetadata`) still projects #3.
 *
 * The IPC projections of the registered `core.workspace.*` metadata commands
 * (W7a, CAN-5523). Each dispatches its operation with `core.workspace.write`
 * added for this call, so the dispatcher's grant check and draining apply,
 * and hands the handler the host request today's caller makes (its source,
 * its unkeyed `desktop-host:*` decision, a trusted path) in an in-process
 * projection context. The handler runs that request unchanged, so bytes,
 * results, receipts and errors stay as they were; the dispatcher key minted
 * per call never reaches a receipt. A request the wire cannot express, or a
 * keyed one, keeps its in-process call.
 */

type AddedRepository = WorkspaceRepoData & {
  scriptActionsOperationId?: string;
};

interface ProjectedOutcomes {
  // The caller's own outcome type; the handler never reads it.
  'core.workspace.update': unknown;
  'core.workspace.planDetection.update': void;
  'core.workspace.privateMemory.update': WorkspacePrivateMemoryUpdateOutcome;
  'core.workspace.repository.add': AddedRepository;
  'core.workspace.repository.remove': WorkspaceRepositoryRemoveOutcome;
  // The guarded commands (W7b-1b and 1c, workspace-guarded-dispatch.ts).
  'core.workspace.hooks.update': void;
  'core.workspace.plugins.update': WorkspacePluginsUpdateOutcome;
  'core.workspace.retention.update': WorkspaceRetentionUpdateOutcome;
  'core.workspace.cowork.update': CoworkSettingsUpdateOutcome;
  'core.worktree.update': WorktreeUpdateOutcome;
  'core.worktree.reorder': void;
  'core.worktree.hooks.setPaused': WorktreeHooksSetPausedOutcome;
}

/** The host request one projected call runs, and how it settled. */
export interface WorkspaceMetadataProjection<T> {
  readonly run: () => Promise<T>;
  outcome?: { readonly value: T };
  failure?: { readonly error: unknown };
}

type ProjectionSlots = {
  [Operation in keyof ProjectedOutcomes]?: WorkspaceMetadataProjection<
    ProjectedOutcomes[Operation]
  >;
};

const projections = new AsyncLocalStorage<ProjectionSlots>();

/**
 * The projection the current call carries for `operation`, taken once so a
 * nested call of the same operation runs as a wire call.
 */
export function takeWorkspaceMetadataProjection<
  Operation extends keyof ProjectedOutcomes,
>(
  operation: Operation,
): WorkspaceMetadataProjection<ProjectedOutcomes[Operation]> | undefined {
  const slots = projections.getStore();
  const projection = slots?.[operation];
  if (slots) delete slots[operation];
  return projection;
}

/** Runs a projection's host request and records how it settled. */
export async function runWorkspaceMetadataProjection<T>(
  projection: WorkspaceMetadataProjection<T>,
): Promise<T> {
  let value: T;
  try {
    value = await projection.run();
  } catch (error) {
    projection.failure = { error };
    throw error;
  }
  projection.outcome = { value };
  return value;
}

/**
 * Ends a projected call once its host request answered, where building the
 * wire result would cost a read the IPC caller never uses (#3's workspace
 * projection): the projection's outcome is the answer.
 */
export class WorkspaceMetadataProjectionAnswered extends Error {
  constructor() {
    super('The IPC projection answered from its host request.');
    this.name = 'WorkspaceMetadataProjectionAnswered';
  }
}

export interface WorkspaceMetadataProjectionTarget {
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
  caller: CanopyCallerDescriptor;
}

/**
 * Once the host request settled, it is the answer: its outcome, or its own
 * error whatever the wire mapping made of it. A refusal before the handler
 * (grant, draining) is the dispatcher's.
 */
export async function project<T>(
  slots: ProjectionSlots,
  projection: WorkspaceMetadataProjection<T>,
  dispatch: () => Promise<unknown>,
): Promise<T> {
  try {
    await projections.run(slots, dispatch);
  } catch (error) {
    if (projection.outcome) return projection.outcome.value;
    if (projection.failure)
      markRevisionConflict(error, projection.failure.error);
    if (projection.failure) throw projection.failure.error;
    throw hostError(error);
  }
  if (!projection.outcome)
    throw new Error('The workspace metadata projection did not run.');
  return projection.outcome.value;
}

/**
 * A revision conflict keeps its typed failure on the host error an IPC caller
 * gets, so the renderer can refresh on it (CAN-3798). Only the wire mapping's
 * own payload for this very host error counts, and only a workspace revision
 * conflict to retry after a refresh: every other projected failure keeps
 * today's untyped classification.
 */
function markRevisionConflict(dispatched: unknown, hostFailure: unknown): void {
  if (
    !(dispatched instanceof CanopyOperationError) ||
    dispatched.runtimeCause !== hostFailure
  )
    return;
  const { payload } = dispatched;
  if (
    payload.kind === 'conflict' &&
    payload.code === 'core.workspace.revisionConflict' &&
    payload.retry.kind === 'after_refresh'
  )
    markIpcOperationPayload(hostFailure, payload);
}

function hostError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause instanceof Error
    ? error.runtimeCause
    : error;
}

function withWriteGrant(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  return { ...caller, grants: [CORE_WORKSPACE_METADATA_GRANTS.write] };
}

function revision(request: W5BoundaryOptions): { expectedRevision?: number } {
  return request.expectedRevision === undefined
    ? {}
    : { expectedRevision: request.expectedRevision };
}

/** The wire form of a desktop patch; undefined when it has none. */
function wirePatch(
  patch: WorkspaceMetadataPatch,
): Record<string, unknown> | undefined {
  const { startPage, ...fields } = patch;
  const defined = Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      // The command stores a trimmed name; the wire bounds the sent one.
      .map(([key, value]) =>
        key === 'name' && typeof value === 'string'
          ? [key, value.trim()]
          : [key, value],
      ),
  );
  if (startPage === undefined) return defined;
  if (startPage.kind === 'inherit')
    return { ...defined, startPage: { kind: 'inherit' } };
  // A set is a page or null; anything else (an `inherit` object included)
  // was refused by the in-process command, so it isn't sent as one.
  if (
    startPage.kind === 'set' &&
    (startPage.startPage === null || isProjectStartPage(startPage.startPage))
  )
    return { ...defined, startPage: startPage.startPage };
  return undefined;
}

/** `core.workspace.update`'s name bound (its params and its result). */
const CORE_WORKSPACE_NAME_MAX_LENGTH = 256;

/**
 * After a save the daemon decided (CAN-9912): the files it may have written
 * stop being served from main's read cache, and the desktop structure is
 * scheduled, before the IPC answers, as the in-process commit hooks do. The
 * W5 commit-event bridge still refreshes registries when the event arrives.
 */
function afterRoutedSave(
  files: readonly (
    | { readonly kind: 'index' }
    | { readonly kind: 'manifest'; readonly workspaceId: string }
  )[],
): void {
  markDesktopW5ReadCacheDirty(files);
  scheduleDesktopStructureChanged('structural.workspace-metadata');
}

type RoutedFiles = Parameters<typeof afterRoutedSave>[0];

/**
 * One daemon-only send (CAN-9912 C1): main refreshes after the save, and
 * after one the daemon may have applied, so the refresh it asks for reads
 * past main's cache. A forwarded wire call's errors pass through as the wire
 * mapped them.
 */
export async function forwardedMetadataSave<T>(
  files: RoutedFiles,
  send: () => Promise<T>,
): Promise<T> {
  let answer: T;
  try {
    // In main's workspace mutation queue, as the in-process command was, so
    // a routed save never overtakes a projects:save in flight (re-entrant:
    // the projects save's own sends run inside its turn).
    answer = await serializeWorkspaceMutation(send);
  } catch (error) {
    if (mayHaveBeenSaved(error)) afterRoutedSave(files);
    throw error;
  }
  afterRoutedSave(files);
  return answer;
}

/** An IPC save's send: as forwarded, with its refusals as the IPC knew them. */
async function strictSave(
  files: RoutedFiles,
  send: () => Promise<unknown>,
): Promise<void> {
  try {
    await forwardedMetadataSave(files, send);
  } catch (error) {
    throw asMetadataRefusal(error);
  }
}

const METADATA_REFUSALS: readonly WorkspaceMetadataRefusal[] = [
  'invalid-patch',
  'not-found',
  'unsupported-for-cowork',
  'index-unavailable',
  'configuration-unavailable',
];

/**
 * The daemon's refusal of a metadata save, as the in-process command refused
 * it: only a revision conflict reaches the renderer typed (CAN-3798), and the
 * projects save preserves a workspace by the refusal's reason.
 */
function asMetadataRefusal(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const { code, details, message } = error.payload;
  if (code === 'core.workspace.revisionConflict') return error;
  const reason =
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.reason === 'string'
      ? details.reason
      : undefined;
  const refusal = METADATA_REFUSALS.find((known) => known === reason);
  return refusal === undefined
    ? error
    : new WorkspaceMetadataRefusedError(refusal, message);
}

/**
 * One routed send: main refreshes after a save the daemon took, and after one
 * it may have applied ("may have been saved"), so the refresh the refusal
 * asks for reads past main's cache. A falsy answer kept the save in process.
 */
async function routedSave<T>(
  files: RoutedFiles,
  send: () => Promise<T>,
): Promise<T> {
  try {
    const answer = await send();
    if (answer) afterRoutedSave(files);
    return answer;
  } catch (error) {
    if (mayHaveBeenSaved(error)) afterRoutedSave(files);
    throw error;
  }
}

/** The window saves whose rename or recolor main records (CAN-9912). */
type RoutedMetadataSource =
  | 'desktop_canopy_client'
  | 'desktop_set_start_page'
  | 'projects_save';

export interface ProjectedWorkspaceMetadataCommands {
  /**
   * A window's or Remote Control bridge's own metadata save: only the daemon
   * decides it (CAN-9912 C1, Ruling 19:32). Nothing runs in process; an
   * unreachable daemon refuses it with nothing written.
   */
  saveMetadata(
    request: WorkspaceMetadataUpdateRequest & { source: RoutedMetadataSource },
  ): Promise<void>;
  /**
   * #3 for the name, color and Always show part of a mixed Cowork save,
   * whose `run` writes that part; its Cowork settings project #12 first
   * (W7b-1c, A28'(a)).
   */
  updateCoworkMetadata<T>(
    request: {
      workspaceId: string;
      patch: Pick<WorkspaceMetadataPatch, 'name' | 'color' | 'alwaysShow'>;
    },
    run: () => Promise<T>,
  ): Promise<T>;
  /** A drag move: only the daemon decides it (CAN-9912 C1). */
  saveOrder(request: WorkspaceMoveRequest & W5BoundaryOptions): Promise<void>;
  /**
   * The projects save's whole order (`core.workspace.reorder` schema
   * revision 2): only the daemon decides it (CAN-9912 C1).
   */
  saveWorkspaceOrder(workspaceOrder: readonly string[]): Promise<void>;
  updatePlanDetection(
    request: WorkspacePlanDetectionUpdateRequest,
  ): Promise<void>;
  updatePrivateMemory(
    request: WorkspacePrivateMemoryUpdateRequest,
  ): Promise<WorkspacePrivateMemoryUpdateOutcome>;
  /** A settings add of a trusted folder; the wire names it by a selection. */
  addRepository(
    request: W5BoundaryOptions & {
      workspaceId: string;
      source: 'workspace_settings';
      repository: WorkspaceRepositoryCandidate;
    },
  ): Promise<AddedRepository>;
  /**
   * A window's repository addition: the daemon decides it where selected
   * (CAN-9912), unless the org sync around it keeps the project's
   * repositories on the organization (`organizationSynced`).
   */
  saveRepositoryAdd(
    request: W5BoundaryOptions & {
      workspaceId: string;
      source: 'workspace_settings';
      repository: WorkspaceRepositoryCandidate;
      readonly organizationSynced: boolean;
    },
  ): Promise<AddedRepository>;
  removeRepository(
    request: WorkspaceRepositoryRemoveRequest,
  ): Promise<WorkspaceRepositoryRemoveOutcome>;
  /**
   * A window's repository removal: the daemon decides it where selected
   * (CAN-9912), unless the org sync around it keeps the project's
   * repositories on the organization (`organizationSynced`).
   */
  saveRepositoryRemoval(
    request: WorkspaceRepositoryRemoveRequest & {
      readonly organizationSynced: boolean;
    },
  ): Promise<void>;
}

/** The desktop commands, each projected through its registered operation. */
export function projectedWorkspaceMetadataCommands(
  target: WorkspaceMetadataProjectionTarget,
): ProjectedWorkspaceMetadataCommands {
  const caller = withWriteGrant(target.caller);
  const { dispatcher } = target;
  /** #3 for one workspace's patch, running `run` as its host request. */
  function projectUpdate<T>(
    request: W5BoundaryOptions & {
      workspaceId: string;
      patch: WorkspaceMetadataPatch;
    },
    run: () => Promise<T>,
  ): Promise<T> {
    const idempotencyKey = randomUUID();
    const params = CoreWorkspaceUpdateParamsSchema.safeParse({
      workspaceId: request.workspaceId,
      ...revision(request),
      patch: wirePatch(request.patch),
      _meta: { idempotencyKey },
    });
    if (!params.success) return run();
    const projection: WorkspaceMetadataProjection<T> = { run };
    return project({ 'core.workspace.update': projection }, projection, () =>
      dispatcher.instruction('core.workspace.update', params.data, {
        caller,
        metadata: { idempotencyKey },
      }),
    );
  }
  const routeCaller = target.caller;
  function addRepository(
    request: W5BoundaryOptions & {
      workspaceId: string;
      source: 'workspace_settings';
      repository: WorkspaceRepositoryCandidate;
    },
  ): Promise<AddedRepository> {
    const run = (): Promise<AddedRepository> => addWorkspaceRepository(request);
    // Only this projection can redeem its trusted folder selection (D8).
    const params = workspaceRepositoryAddParams(request, randomUUID());
    if (request.idempotencyKey !== undefined || !params.success) return run();
    const projection: WorkspaceMetadataProjection<AddedRepository> = { run };
    return project(
      { 'core.workspace.repository.add': projection },
      projection,
      () =>
        dispatcher.instruction('core.workspace.repository.add', params.data, {
          caller,
          metadata: { idempotencyKey: randomUUID() },
        }),
    );
  }
  function removeRepository(
    request: WorkspaceRepositoryRemoveRequest,
  ): Promise<WorkspaceRepositoryRemoveOutcome> {
    const run = (): Promise<WorkspaceRepositoryRemoveOutcome> =>
      removeWorkspaceRepository(request);
    const params = workspaceRepositoryRemoveParams(request);
    if (request.idempotencyKey !== undefined || !params.success) return run();
    const projection: WorkspaceMetadataProjection<WorkspaceRepositoryRemoveOutcome> =
      { run };
    return project(
      { 'core.workspace.repository.remove': projection },
      projection,
      () =>
        dispatcher.instruction(
          'core.workspace.repository.remove',
          params.data,
          { caller, metadata: { idempotencyKey: randomUUID() } },
        ),
    );
  }
  return {
    async saveMetadata(request) {
      const patch = wirePatch(request.patch);
      // A start page the wire cannot express is refused before any send,
      // untyped as the in-process command refused it (CAN-3798).
      if (patch === undefined)
        throw new WorkspaceMetadataRefusedError(
          'invalid-patch',
          'Invalid start page',
        );
      // The wire (and the decided result) carry a name of at most 256
      // characters; a longer one is refused before any send.
      if (
        typeof patch.name === 'string' &&
        patch.name.length > CORE_WORKSPACE_NAME_MAX_LENGTH
      )
        throw new WorkspaceMetadataRefusedError(
          'invalid-patch',
          `Project names can be at most ${CORE_WORKSPACE_NAME_MAX_LENGTH} characters.`,
        );
      // A patch with no field changes nothing, as the in-process command
      // answered it: nothing is sent.
      if (Object.keys(patch).length === 0) return;
      await strictSave(
        [
          { kind: 'index' },
          { kind: 'manifest', workspaceId: request.workspaceId },
        ],
        () =>
          routeWorkspaceUpdate(
            {
              workspaceId: request.workspaceId,
              patch,
              ...revision(request),
            },
            routeCaller,
          ),
      );
      // The daemon has no desktop telemetry, so main records a committed
      // rename or recolor; a projects save's view edits never did.
      if (
        request.source !== 'projects_save' &&
        (request.patch.name !== undefined || request.patch.color !== undefined)
      )
        recordWorkspaceCrudTelemetry({
          action: 'update',
          workspaceId: request.workspaceId,
          source: request.source,
        });
    },
    updateCoworkMetadata: projectUpdate,
    async saveOrder(request) {
      await strictSave([{ kind: 'index' }], () =>
        routeWorkspaceReorder(
          {
            visibleWorkspaceIds: [...request.visibleWorkspaceIds],
            activeWorkspaceId: request.activeWorkspaceId,
            overWorkspaceId: request.overWorkspaceId,
            ...revision(request),
          },
          routeCaller,
        ),
      );
    },
    async saveWorkspaceOrder(workspaceOrder) {
      // An empty order names no slot to fill: nothing to save.
      if (workspaceOrder.length === 0) return;
      await strictSave([{ kind: 'index' }], () =>
        routeWorkspaceReorder(
          { workspaceOrder: [...workspaceOrder] },
          routeCaller,
        ),
      );
    },
    async updatePlanDetection(request) {
      if (
        await routedSave(
          [{ kind: 'manifest', workspaceId: request.workspaceId }],
          () =>
            routeWorkspacePlanDetectionUpdate(
              {
                workspaceId: request.workspaceId,
                planDetection: request.planDetection,
                ...revision(request),
                ...(request.idempotencyKey !== undefined && {
                  idempotencyKey: request.idempotencyKey,
                }),
              },
              routeCaller,
            ),
        )
      )
        return;
      const run = (): Promise<void> => updateWorkspacePlanDetection(request);
      const params = CoreWorkspacePlanDetectionUpdateParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        ...revision(request),
        planDetection: request.planDetection,
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<void> = { run };
      return project(
        { 'core.workspace.planDetection.update': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.workspace.planDetection.update',
            params.data,
            { caller, metadata: { idempotencyKey: randomUUID() } },
          ),
      );
    },
    async updatePrivateMemory(request) {
      let routed: WorkspacePrivateMemoryUpdateOutcome | null;
      try {
        routed = await routedSave(
          [
            { kind: 'index' },
            { kind: 'manifest', workspaceId: request.workspaceId },
          ],
          () =>
            routeWorkspacePrivateMemoryUpdate(
              {
                workspaceId: request.workspaceId,
                privateMemory: request.privateMemory,
                ...revision(request),
                ...(request.idempotencyKey !== undefined && {
                  idempotencyKey: request.idempotencyKey,
                }),
              },
              routeCaller,
            ),
        );
      } catch (error) {
        // As the in-process command does whether or not it saved.
        notifyWorkspaceMemoryBindingChanged(request.workspaceId);
        throw error;
      }
      if (routed) {
        notifyWorkspaceMemoryBindingChanged(request.workspaceId);
        return routed;
      }
      const run = (): Promise<WorkspacePrivateMemoryUpdateOutcome> =>
        updateWorkspacePrivateMemory(request);
      const params = CoreWorkspacePrivateMemoryUpdateParamsSchema.safeParse({
        workspaceId: request.workspaceId,
        ...revision(request),
        privateMemory: request.privateMemory,
      });
      if (request.idempotencyKey !== undefined || !params.success) return run();
      const projection: WorkspaceMetadataProjection<WorkspacePrivateMemoryUpdateOutcome> =
        { run };
      return project(
        { 'core.workspace.privateMemory.update': projection },
        projection,
        () =>
          dispatcher.instruction(
            'core.workspace.privateMemory.update',
            params.data,
            { caller, metadata: { idempotencyKey: randomUUID() } },
          ),
      );
    },
    addRepository,
    async saveRepositoryAdd({ organizationSynced, ...request }) {
      const change = { ...request, organizationSynced };
      return withWorkspaceRepositoryChange(change, routeCaller, async () => {
        const routed = await routedSave(
          [{ kind: 'manifest', workspaceId: request.workspaceId }],
          () => routeWorkspaceRepositoryAdd(change, routeCaller),
        );
        if (!routed) return addRepository(request);
        const scriptActionsOperationId = notifyScriptActionsRepositoryAdd(
          request.workspaceId,
          [routed.repository.id],
        );
        return {
          ...routed.repository,
          repoPath: request.repository.repoPath,
          scriptActionsOperationId,
        };
      });
    },
    removeRepository,
    async saveRepositoryRemoval({ organizationSynced, ...request }) {
      const change = { ...request, organizationSynced };
      return withWorkspaceRepositoryChange(change, routeCaller, async () => {
        const routed = await routedSave(
          [{ kind: 'manifest', workspaceId: request.workspaceId }],
          () => routeWorkspaceRepositoryRemove(change, routeCaller),
        );
        if (!routed) await removeRepository(request);
      });
    },
  };
}
