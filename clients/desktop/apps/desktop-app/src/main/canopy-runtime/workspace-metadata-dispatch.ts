import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  CORE_WORKSPACE_METADATA_GRANTS,
  CoreWorkspacePlanDetectionUpdateParamsSchema,
  CoreWorkspacePrivateMemoryUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import type { WorkspaceRepoData } from '@canopy/desktop-shared/types';
import type { WorkspaceMoveRequest } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type { WorkspaceRepositoryCandidate } from '@canopy/core-runtime/node/w5/workspace-metadata/repositories';
import type { W5BoundaryOptions } from '@canopy/core-runtime/node/w5/boundary-operation';
import { WorkspaceMetadataRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type {
  WorkspaceMetadataPatch,
  WorkspaceMetadataUpdateRequest,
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
} from '../lib/workspace-script-hook-settings';
import type { WorktreeUpdateOutcome } from '../lib/worktree-update';
import type { WorkspacePluginsUpdateOutcome } from '../lib/workspace-plugin-defaults';
import type { CoworkSettingsUpdateOutcome } from '../lib/cowork-workspace-crud';
import {
  admitWorkspaceUpdate,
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
import { notifyScriptActionsRepositoryAdd } from '@canopy/core-runtime/node/workspace/script-actions-lifecycle';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache';
import type { DesktopCanopyDispatcher } from './desktop-runtime';

type AddedRepository = WorkspaceRepoData & {
  scriptActionsOperationId?: string;
};

interface ProjectedOutcomes {
  'core.workspace.planDetection.update': void;
  'core.workspace.privateMemory.update': WorkspacePrivateMemoryUpdateOutcome;
  'core.workspace.repository.add': AddedRepository;
  'core.workspace.repository.remove': WorkspaceRepositoryRemoveOutcome;
  'core.workspace.plugins.update': WorkspacePluginsUpdateOutcome;
  'core.workspace.cowork.update': CoworkSettingsUpdateOutcome;
  'core.worktree.update': WorktreeUpdateOutcome;
  'core.worktree.reorder': void;
}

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

function wirePatch(
  patch: WorkspaceMetadataPatch,
): Record<string, unknown> | undefined {
  const { startPage, ...fields } = patch;
  const defined = Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) =>
        key === 'name' && typeof value === 'string'
          ? [key, value.trim()]
          : [key, value],
      ),
  );
  if (startPage === undefined) return defined;
  if (startPage.kind === 'inherit')
    return { ...defined, startPage: { kind: 'inherit' } };
  if (
    startPage.kind === 'set' &&
    (startPage.startPage === null || isProjectStartPage(startPage.startPage))
  )
    return { ...defined, startPage: startPage.startPage };
  return undefined;
}

const CORE_WORKSPACE_NAME_MAX_LENGTH = 256;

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

export async function forwardedMetadataSave<T>(
  files: RoutedFiles,
  send: () => Promise<T>,
): Promise<T> {
  let answer: T;
  try {
    answer = await serializeWorkspaceMutation(send);
  } catch (error) {
    if (mayHaveBeenSaved(error)) afterRoutedSave(files);
    throw error;
  }
  afterRoutedSave(files);
  return answer;
}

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

type RoutedMetadataSource =
  | 'desktop_canopy_client'
  | 'desktop_set_start_page'
  | 'projects_save';

export interface ProjectedWorkspaceMetadataCommands {
  saveMetadata(
    request: WorkspaceMetadataUpdateRequest & { source: RoutedMetadataSource },
  ): Promise<void>;
  admitCoworkPresentation(request: {
    workspaceId: string;
    patch: Pick<WorkspaceMetadataPatch, 'name' | 'color' | 'alwaysShow'>;
  }): () => Promise<void>;
  saveOrder(request: WorkspaceMoveRequest & W5BoundaryOptions): Promise<void>;
  saveWorkspaceOrder(workspaceOrder: readonly string[]): Promise<void>;
  updatePlanDetection(
    request: WorkspacePlanDetectionUpdateRequest,
  ): Promise<void>;
  updatePrivateMemory(
    request: WorkspacePrivateMemoryUpdateRequest,
  ): Promise<WorkspacePrivateMemoryUpdateOutcome>;
  saveRepositoryAdd(
    request: W5BoundaryOptions & {
      workspaceId: string;
      source: 'workspace_settings';
      repository: WorkspaceRepositoryCandidate;
      readonly organizationSynced: boolean;
    },
  ): Promise<AddedRepository>;
  saveRepositoryRemoval(
    request: WorkspaceRepositoryRemoveRequest & {
      readonly organizationSynced: boolean;
      readonly assertCanRemove?: () => void;
    },
  ): Promise<void>;
}

export function projectedWorkspaceMetadataCommands(
  target: WorkspaceMetadataProjectionTarget,
): ProjectedWorkspaceMetadataCommands {
  const caller = withWriteGrant(target.caller);
  const { dispatcher } = target;
  const routeCaller = target.caller;
  function addRepository(
    request: W5BoundaryOptions & {
      workspaceId: string;
      source: 'workspace_settings';
      repository: WorkspaceRepositoryCandidate;
    },
  ): Promise<AddedRepository> {
    const run = (): Promise<AddedRepository> => addWorkspaceRepository(request);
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
    assertCanRemove?: () => void,
  ): Promise<WorkspaceRepositoryRemoveOutcome> {
    const run = (): Promise<WorkspaceRepositoryRemoveOutcome> =>
      removeWorkspaceRepository(request, assertCanRemove);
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
      if (patch === undefined)
        throw new WorkspaceMetadataRefusedError(
          'invalid-patch',
          'Invalid start page',
        );
      if (
        typeof patch.name === 'string' &&
        patch.name.length > CORE_WORKSPACE_NAME_MAX_LENGTH
      )
        throw new WorkspaceMetadataRefusedError(
          'invalid-patch',
          `Project names can be at most ${CORE_WORKSPACE_NAME_MAX_LENGTH} characters.`,
        );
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
    admitCoworkPresentation(request) {
      let send: () => Promise<unknown>;
      try {
        send = admitWorkspaceUpdate(
          {
            workspaceId: request.workspaceId,
            requireKind: 'cowork',
            patch: wirePatch(request.patch) ?? {},
          },
          routeCaller,
        );
      } catch (error) {
        throw asMetadataRefusal(error);
      }
      return () =>
        strictSave(
          [
            { kind: 'index' },
            { kind: 'manifest', workspaceId: request.workspaceId },
          ],
          send,
        );
    },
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
    async saveRepositoryRemoval({
      organizationSynced,
      assertCanRemove,
      ...request
    }) {
      const change = { ...request, organizationSynced };
      return withWorkspaceRepositoryChange(change, routeCaller, async () => {
        const routed = await routedSave(
          [{ kind: 'manifest', workspaceId: request.workspaceId }],
          () => routeWorkspaceRepositoryRemove(change, routeCaller),
        );
        if (!routed) await removeRepository(request, assertCanRemove);
      });
    },
  };
}
