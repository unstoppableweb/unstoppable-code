import {
  isIssueTrackerConnection,
  type CanopyJsonValue,
  type IssueTrackerConnection,
} from '@canopy/protocol/canopy-core';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import {
  isProjectStartPage,
  type ProjectStartPage,
} from '@canopy/protocol/start-page';
import type { WorkspaceIndexReadEntry } from '../../workspace/read-formats';
import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import type { W5CommitOptions } from '../commit-scope';
import { createW5CompositionLocks } from '../composition-operation';
import type { W5OutcomeParser } from '../composition-outcome';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import { w5UnreadableMessage } from '../file-store';
import type {
  WorkspaceIndexRepository,
  WorkspaceIndexSnapshot,
} from '../workspace-index-repository';
import { WorkspaceConfigUnreadableError } from '../workspace-manifest-repository';
import type {
  W5SidebarSortMode,
  W5WorkspaceCommandHost,
  W5WorkspaceCommandStorage,
  W5WorkspaceManifestChange,
  W5WorkspaceManifestEditor,
} from './ports';

export type WorkspaceMetadataSource =
  | 'desktop_canopy_client'
  | 'desktop_set_start_page'
  | 'portal'
  | 'projects_save';

export type WorkspaceStartPageChange =
  | { kind: 'set'; startPage: ProjectStartPage | null }
  | { kind: 'inherit' };

export interface WorkspaceMetadataPatch<Section extends string = string> {
  name?: string;
  color?: string;
  pinned?: boolean;
  collapsed?: boolean;
  itemSortMode?: W5SidebarSortMode;
  activitySectionOrder?: readonly Section[];
  alwaysShow?: boolean;
  startPage?: WorkspaceStartPageChange;
  issueTracker?: IssueTrackerConnection | null;
}

export interface CanonicalWorkspaceMetadataPatch<
  Section extends string = string,
> extends Omit<WorkspaceMetadataPatch<Section>, 'startPage'> {
  startPage?: WorkspaceStartPageChange | { kind: 'unrecognized' };
}

const INDEX_FIELDS = [
  'name',
  'color',
  'pinned',
  'collapsed',
  'activitySectionOrder',
] as const satisfies ReadonlyArray<keyof WorkspaceMetadataPatch>;
const MANIFEST_FIELDS = [
  'itemSortMode',
  'alwaysShow',
  'startPage',
  'issueTracker',
] as const satisfies ReadonlyArray<keyof WorkspaceMetadataPatch>;

export interface WorkspaceMetadataUpdateRequest<
  Section extends string = string,
> extends W5BoundaryOptions {
  workspaceId: string;
  patch: WorkspaceMetadataPatch<Section>;
  source: WorkspaceMetadataSource;
  expectedRevision?: number;
  requireKind?: 'cowork';
}

export interface WorkspaceMetadataUpdateOutcome {
  workspaceId: string;
  indexWritten: boolean;
  manifestWritten: boolean;
  workspace?: unknown;
}

export interface WorkspaceMoveRequest {
  visibleWorkspaceIds: readonly string[];
  activeWorkspaceId: string;
  overWorkspaceId: string;
}

export type WorkspaceReorderRequest = W5BoundaryOptions &
  (
    | WorkspaceMoveRequest
    | {
        source: 'projects_save';
        workspaceOrder: readonly string[];
      }
  );

export interface WorkspaceReorderOutcome {
  workspaceIds: string[];
}

export type WorkspaceMetadataRefusal =
  | 'invalid-patch'
  | 'not-found'
  | 'unsupported-for-cowork'
  | 'index-unavailable'
  | 'configuration-unavailable';

export class WorkspaceMetadataRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceMetadataRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceMetadataRefusedError';
  }
}

export type WorkspaceMetadataCommandSource =
  | 'workspace-metadata'
  | 'workspace-reorder';

export interface StagedWorkspaceMetadataUpdate<Section extends string> {
  workspaceId: string;
  source: WorkspaceMetadataSource;
  patch: CanonicalWorkspaceMetadataPatch<Section>;
}

export interface WorkspaceMetadataCommandHost<
  Section extends string,
> extends W5WorkspaceCommandHost<WorkspaceMetadataCommandSource> {
  index: () => WorkspaceIndexRepository<WorkspaceIndexReadEntry<Section>>;
  manifest: W5WorkspaceManifestEditor;
  storage: W5WorkspaceCommandStorage;
  isActivitySectionId: (value: string) => value is Section;
  serializeUpdate: <T>(work: () => Promise<T>) => Promise<T>;
  updateOutcome: W5OutcomeParser<WorkspaceMetadataUpdateOutcome>;
  reorderOutcome: W5OutcomeParser<WorkspaceReorderOutcome>;
  afterUpdateStaged: (
    update: StagedWorkspaceMetadataUpdate<Section>,
  ) => Promise<void>;
  afterUpdate: (outcome: WorkspaceMetadataUpdateOutcome) => Promise<void>;
  afterMoveStaged: () => Promise<void>;
  decidedWorkspace?: (workspaceId: string) => Promise<CanopyJsonValue>;
}

export interface WorkspaceMetadataCommands<Section extends string> {
  update(
    request: WorkspaceMetadataUpdateRequest<Section>,
  ): Promise<WorkspaceMetadataUpdateOutcome>;
  reorder(request: WorkspaceReorderRequest): Promise<WorkspaceReorderOutcome>;
}

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const REORDER_INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't reorder projects because the project list couldn't be read. Try again.";

function indexUnavailable(
  snapshot: WorkspaceIndexSnapshot,
  fallback = INDEX_UNAVAILABLE_MESSAGE,
): WorkspaceMetadataRefusedError {
  return new WorkspaceMetadataRefusedError(
    'index-unavailable',
    w5UnreadableMessage(fallback, snapshot.unserved),
  );
}

function invalid(message: string): WorkspaceMetadataRefusedError {
  return new WorkspaceMetadataRefusedError('invalid-patch', message);
}

function notFound(workspaceId: string): WorkspaceMetadataRefusedError {
  return new WorkspaceMetadataRefusedError(
    'not-found',
    `Project ${workspaceId} not found.`,
  );
}

function configurationUnavailable(
  message = new WorkspaceConfigUnreadableError().message,
): WorkspaceMetadataRefusedError {
  return new WorkspaceMetadataRefusedError(
    'configuration-unavailable',
    message,
  );
}

function canonicalStartPage(
  change: WorkspaceStartPageChange | undefined,
): CanonicalWorkspaceMetadataPatch['startPage'] {
  if (change === undefined) return undefined;
  if (change.kind === 'inherit') return { kind: 'inherit' };
  if (change.kind !== 'set') return { kind: 'unrecognized' };
  if (change.startPage !== null && !isProjectStartPage(change.startPage)) {
    throw invalid('Invalid start page');
  }
  return { kind: 'set', startPage: change.startPage };
}

function manifestChange(
  patch: CanonicalWorkspaceMetadataPatch,
): W5WorkspaceManifestChange {
  const change: W5WorkspaceManifestChange = {};
  if (patch.itemSortMode !== undefined)
    change.itemSortMode = patch.itemSortMode;
  if (patch.alwaysShow !== undefined) change.alwaysShow = patch.alwaysShow;
  const startPage = patch.startPage;
  if (startPage?.kind === 'set') change.startPage = startPage.startPage;
  if (startPage?.kind === 'inherit') change.startPage = undefined;
  if (patch.issueTracker !== undefined)
    change.issueTracker = patch.issueTracker ?? undefined;
  return change;
}

const CODE_PROJECT_NAME_MAX_LENGTH = 256;

function admitCodeProjectPresentation(
  patch: CanonicalWorkspaceMetadataPatch,
): void {
  if (
    patch.color !== undefined &&
    !PROJECT_COLORS.some((c) => c === patch.color)
  ) {
    throw invalid('Invalid project color.');
  }
  if (
    patch.name !== undefined &&
    patch.name.length > CODE_PROJECT_NAME_MAX_LENGTH
  ) {
    throw invalid(
      `Project names can be at most ${CODE_PROJECT_NAME_MAX_LENGTH} characters.`,
    );
  }
}

export function createWorkspaceMetadataCommands<Section extends string>(
  host: WorkspaceMetadataCommandHost<Section>,
): WorkspaceMetadataCommands<Section> {
  type Entry = WorkspaceIndexReadEntry<Section>;
  type Patch = CanonicalWorkspaceMetadataPatch<Section>;

  const run = createW5SingleDecisionOperation<WorkspaceMetadataCommandSource>(
    host.decision,
    (error) => error instanceof WorkspaceMetadataRefusedError,
  );
  const locks = createW5CompositionLocks(host.paths);

  function isActivitySectionOrder(value: unknown): value is Section[] {
    return (
      Array.isArray(value) &&
      value.every(
        (id: unknown) => typeof id === 'string' && host.isActivitySectionId(id),
      ) &&
      new Set(value).size === value.length
    );
  }

  function validatePatch(patch: WorkspaceMetadataPatch<Section>): Patch {
    const name = patch.name?.trim();
    if (name !== undefined && name.length === 0) {
      throw invalid('Project name cannot be empty.');
    }
    const { color, pinned, collapsed, itemSortMode, alwaysShow } = patch;
    if (color !== undefined && typeof color !== 'string') {
      throw invalid('Invalid project color.');
    }
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      throw invalid('Invalid pinned state.');
    }
    if (collapsed !== undefined && typeof collapsed !== 'boolean') {
      throw invalid('Invalid collapsed state.');
    }
    if (
      itemSortMode !== undefined &&
      itemSortMode !== 'last-updated' &&
      itemSortMode !== 'manual'
    ) {
      throw invalid('Invalid sidebar sort mode.');
    }
    const order: unknown = patch.activitySectionOrder;
    if (order !== undefined && !isActivitySectionOrder(order)) {
      throw invalid('Invalid activity section order.');
    }
    if (alwaysShow !== undefined && typeof alwaysShow !== 'boolean') {
      throw invalid('Invalid Always show setting.');
    }
    const startPage = canonicalStartPage(patch.startPage);
    const { issueTracker } = patch;
    if (
      issueTracker !== undefined &&
      issueTracker !== null &&
      !isIssueTrackerConnection(issueTracker)
    ) {
      throw invalid('Invalid issue tracker.');
    }
    return {
      name,
      color,
      pinned,
      collapsed,
      itemSortMode,
      activitySectionOrder: patch.activitySectionOrder,
      alwaysShow,
      startPage,
      issueTracker,
    };
  }

  function applyIndexFields(entry: Entry, patch: Patch): Entry {
    const next: Entry = { ...entry };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.color !== undefined) next.color = patch.color;
    if (patch.collapsed !== undefined) next.collapsed = patch.collapsed;
    if (patch.pinned === true) next.pinned = true;
    if (patch.pinned === false) delete next.pinned;
    if (patch.activitySectionOrder !== undefined && entry.type !== 'cowork') {
      next.activitySectionOrder =
        patch.activitySectionOrder.length > 0
          ? [...patch.activitySectionOrder]
          : undefined;
    }
    return next;
  }

  async function writeWorkspaceMetadata(
    request: {
      workspaceId: string;
      source: WorkspaceMetadataSource;
      patch: Patch;
      expectedRevision: number | undefined;
      requireKind: 'cowork' | undefined;
    },
    options: W5CommitOptions,
    save: (
      outcome: WorkspaceMetadataUpdateOutcome,
    ) => WorkspaceMetadataUpdateOutcome,
  ): Promise<WorkspaceMetadataUpdateOutcome> {
    const { workspaceId, source, patch, expectedRevision, requireKind } =
      request;
    const resource = { kind: 'workspace', workspaceId } as const;
    const decided = async (
      outcome: WorkspaceMetadataUpdateOutcome,
    ): Promise<WorkspaceMetadataUpdateOutcome> =>
      save(
        host.decidedWorkspace
          ? { ...outcome, workspace: await host.decidedWorkspace(workspaceId) }
          : outcome,
      );
    const commitOptions: W5CommitOptions = {
      ...options,
      locks: locks({ index: true, manifests: [workspaceId] }),
      expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
    };
    const writesIndex = INDEX_FIELDS.some(
      (field) => patch[field] !== undefined,
    );
    const writesManifest = MANIFEST_FIELDS.some(
      (field) => patch[field] !== undefined,
    );
    if (!writesIndex && !writesManifest) {
      return host.withCommit(commitOptions, async () => {
        await host.checkExpectedRevision(resource, expectedRevision);
        return decided({
          workspaceId,
          indexWritten: false,
          manifestWritten: false,
        });
      });
    }

    const storage = [
      ...(writesIndex ? [host.storage.index] : []),
      ...(writesManifest ? [host.storage.manifest] : []),
    ];
    async function stageWorkspaceMetadata(): Promise<WorkspaceMetadataUpdateOutcome> {
      await host.checkExpectedRevision(resource, expectedRevision);
      const indexRepository = host.index();
      const snapshot = await indexRepository.read();
      if (snapshot.authority === 'unreadable') throw indexUnavailable(snapshot);
      const entry = snapshot.entries.find(
        (candidate) => candidate.id === workspaceId,
      );
      if (!entry) throw notFound(workspaceId);
      if (requireKind === 'cowork' && entry.type !== 'cowork')
        throw notFound(workspaceId);
      if (patch.startPage !== undefined && entry.type === 'cowork') {
        throw new WorkspaceMetadataRefusedError(
          'unsupported-for-cowork',
          'Cowork start pages are managed through cowork settings',
        );
      }
      if (entry.type !== 'cowork') admitCodeProjectPresentation(patch);

      if (writesManifest || requireKind !== undefined) {
        if ((await host.manifest.readAuthority(workspaceId)) === 'absent')
          throw configurationUnavailable();
        const edit = await host.manifest.edit(workspaceId, (view, read) => {
          if (read.authority === 'absent') throw configurationUnavailable();
          if (requireKind !== undefined && view.type !== requireKind)
            throw notFound(workspaceId);
          if (
            patch.issueTracker !== undefined &&
            view.owner?.type === 'organization'
          )
            throw invalid(
              "An organization's project uses the issue tracker its organization chose.",
            );
          return writesManifest
            ? { result: undefined, change: manifestChange(patch) }
            : { result: undefined };
        });
        if (edit.status === 'unreadable')
          throw configurationUnavailable(edit.message);
      }

      if (writesIndex) {
        await indexRepository.update((latest) => {
          if (latest.authority === 'unreadable') throw indexUnavailable(latest);
          const current = latest.entries;
          const target = current.find(
            (candidate) => candidate.id === workspaceId,
          );
          if (!target) throw notFound(workspaceId);
          return {
            result: undefined,
            entries: current.map((candidate) =>
              candidate === target
                ? applyIndexFields(target, patch)
                : candidate,
            ),
          };
        });
      }

      await host.afterUpdateStaged({ workspaceId, source, patch });
      return decided({
        workspaceId,
        indexWritten: writesIndex,
        manifestWritten: writesManifest,
      });
    }
    return host.decision.admitStorage(storage, () =>
      host.serializeUpdate(() =>
        host.withCommit(commitOptions, stageWorkspaceMetadata),
      ),
    );
  }

  async function update(
    request: WorkspaceMetadataUpdateRequest<Section>,
  ): Promise<WorkspaceMetadataUpdateOutcome> {
    const { workspaceId, source, expectedRevision, idempotencyKey } = request;
    host.validateId(workspaceId, 'workspaceId');
    const patch = validatePatch(request.patch);
    const requireKind = request.requireKind;
    return run(
      {
        operation: 'core.workspace.update',
        source: 'workspace-metadata',
        idempotencyKey,
        parameters: () => ({
          workspaceId,
          source,
          patch,
          ...(requireKind !== undefined && { requireKind }),
        }),
      },
      () => Promise.resolve(patch),
      (outcome) => host.updateOutcome.parse(outcome),
      async (admitted, options, save) => {
        const outcome = await writeWorkspaceMetadata(
          {
            workspaceId,
            source,
            patch: admitted,
            expectedRevision,
            requireKind,
          },
          options,
          save,
        );
        await host.afterUpdate(outcome);
        return outcome;
      },
    );
  }

  function reorderNamedSlots(
    workspaceOrder: readonly string[],
  ): Promise<WorkspaceReorderOutcome> {
    for (const id of workspaceOrder) host.validateId(id, 'workspace id');
    return host.index().update((snapshot) => {
      if (snapshot.authority === 'unreadable') throw indexUnavailable(snapshot);
      const { entries } = snapshot;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const ordered = Array.from(new Set(workspaceOrder)).flatMap((id) => {
        const entry = byId.get(id);
        return entry ? [entry] : [];
      });
      const selected = new Set(ordered.map((entry) => entry.id));
      let position = 0;
      const next = entries.map((entry, order) => ({
        ...(selected.has(entry.id) ? (ordered[position++] ?? entry) : entry),
        order,
      }));
      const result = { workspaceIds: next.map((entry) => entry.id) };
      return next.every((entry, index) => entry.id === entries[index]?.id)
        ? { result }
        : { result, entries: next };
    });
  }

  async function moveVisibleSlot(
    request: WorkspaceMoveRequest,
  ): Promise<WorkspaceReorderOutcome> {
    const { activeWorkspaceId, overWorkspaceId } = request;
    host.validateId(activeWorkspaceId, 'activeWorkspaceId');
    host.validateId(overWorkspaceId, 'overWorkspaceId');
    const visibleIdSet = new Set(request.visibleWorkspaceIds);
    const outcome = await host
      .index()
      .update<WorkspaceReorderOutcome | 'not-found'>((snapshot) => {
        if (snapshot.authority === 'unreadable')
          throw indexUnavailable(snapshot, REORDER_INDEX_UNAVAILABLE_MESSAGE);
        const { entries } = snapshot;
        const visible = entries.filter((entry) => visibleIdSet.has(entry.id));
        const fromIndex = visible.findIndex(
          (entry) => entry.id === activeWorkspaceId,
        );
        const toIndex = visible.findIndex(
          (entry) => entry.id === overWorkspaceId,
        );
        const moved = visible[fromIndex];
        if (fromIndex < 0 || toIndex < 0 || !moved)
          return { result: 'not-found' };

        const reorderedVisible = visible.slice();
        reorderedVisible.splice(fromIndex, 1);
        reorderedVisible.splice(toIndex, 0, moved);
        let visibleIndex = 0;
        const next = entries.map((entry, order) => {
          const replacement = visibleIdSet.has(entry.id)
            ? reorderedVisible[visibleIndex++]
            : entry;
          return { ...(replacement ?? entry), order };
        });
        return {
          result: { workspaceIds: next.map((entry) => entry.id) },
          entries: next,
        };
      });
    if (outcome === 'not-found') {
      throw new WorkspaceMetadataRefusedError(
        'not-found',
        'Project to reorder was not found.',
      );
    }
    await host.afterMoveStaged();
    return outcome;
  }

  async function reorder(
    request: WorkspaceReorderRequest,
  ): Promise<WorkspaceReorderOutcome> {
    const { expectedRevision, idempotencyKey, ...parameters } = request;
    const resource = { kind: 'workspaces' } as const;
    return run(
      {
        operation: 'core.workspace.reorder',
        source: 'workspace-reorder',
        idempotencyKey,
        parameters: () => parameters,
      },
      () => Promise.resolve(),
      (outcome) => host.reorderOutcome.parse(outcome),
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ index: true }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            return save(
              'workspaceOrder' in request
                ? await reorderNamedSlots(request.workspaceOrder)
                : await moveVisibleSlot(request),
            );
          },
        ),
    );
  }

  return { update, reorder };
}
