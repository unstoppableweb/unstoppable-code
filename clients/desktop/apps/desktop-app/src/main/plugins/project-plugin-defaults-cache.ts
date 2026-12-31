import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  withoutFilledMcpRefs,
  type McpScopeFillsByAccount,
} from '@canopy/protocol/canopy-core';
import {
  normalizePluginSelectionTombstones,
  pluginSelectionsEqual,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  bumpProjectPluginDefaultsRevision,
  getProjectPluginDefaultsRevision,
} from './plugin-defaults-revision';

export interface ProjectPluginDefaults {
  defaultPluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  mcpScopeFills?: McpScopeFillsByAccount;
  unread?: true;
}

export interface ProjectPluginDefaultsRead {
  defaults: ProjectPluginDefaults;
  cacheable: boolean;
}

export interface ProjectPluginDefaultsRemoved {
  removed: true;
  owed: ReadonlyArray<
    Pick<ProjectPluginDefaults, 'defaultPluginSelections'> & {
      revision: number;
    }
  >;
}

export interface ProjectPluginLayerSource {
  readonly defaultPluginSelections?: unknown;
  readonly disabledGlobalPluginSelections?: unknown;
  readonly mcpScopeFills?: unknown;
}

export function inheritedProjectPluginDefaults(
  layer: ProjectPluginLayerSource,
  accountResolution: 'unattended' | undefined,
): ChatTabPluginSelections | undefined {
  const defaults =
    layer.defaultPluginSelections === undefined
      ? undefined
      : normalizePluginSelections(layer.defaultPluginSelections);
  if (
    accountResolution !== 'unattended' ||
    defaults?.mcpServerRefs === undefined
  )
    return defaults;
  const fills = layer.mcpScopeFills;
  const mcpServerRefs = withoutFilledMcpRefs(
    defaults.mcpServerRefs,
    typeof fills === 'object' && fills !== null ? Object.values(fills) : [],
  );
  return mcpServerRefs === defaults.mcpServerRefs
    ? defaults
    : { ...defaults, mcpServerRefs: [...mcpServerRefs] };
}

const cache = new Map<string, Promise<ProjectPluginDefaults>>();

const served = new Map<string, ProjectPluginDefaults | 'mixed'>();

const advances = new Map<string, number>();

type Unsettled = Map<string, Set<Promise<void>>>;

const readsInFlight: Unsettled = new Map();

function track(
  unsettled: Unsettled,
  configPath: string,
  work: Promise<unknown>,
): void {
  const settled = work.then(
    (): void => undefined,
    (): void => undefined,
  );
  const entries = unsettled.get(configPath) ?? new Set<Promise<void>>();
  unsettled.set(configPath, entries);
  entries.add(settled);
  void settled.then((): void => {
    entries.delete(settled);
    if (entries.size === 0 && unsettled.get(configPath) === entries)
      unsettled.delete(configPath);
  });
}

function forget(configPath: string, entry: Promise<unknown>): void {
  if (cache.get(configPath) === entry) cache.delete(configPath);
}

function recordServed(
  configPath: string,
  defaults: ProjectPluginDefaults | 'mixed',
): void {
  const previous = served.get(configPath);
  served.set(
    configPath,
    previous === undefined ||
      (previous !== 'mixed' &&
        defaults !== 'mixed' &&
        !projectPluginLayerChanged(previous, defaults))
      ? defaults
      : 'mixed',
  );
}

const unsettled = new Map<
  string,
  { reconcile: () => void; readable?: () => void }
>();

export function projectPluginLayerUnsettled(
  configPath: string,
  reconcile: () => void,
  readable?: () => void,
): void {
  unsettled.set(configPath, { reconcile, readable });
  cache.delete(configPath);
}

export function projectPluginLayerSettled(configPath: string): void {
  unsettled.delete(configPath);
}

export function readThroughProjectPluginDefaults(
  configPath: string,
  load: () => Promise<ProjectPluginDefaultsRead>,
): Promise<ProjectPluginDefaults> {
  const requests = unsettled.get(configPath);
  const cached = requests ? undefined : cache.get(configPath);
  if (cached) return cached;
  const startedAt = advances.get(configPath) ?? 0;
  const record = (defaults: ProjectPluginDefaults | 'mixed'): void => {
    if ((advances.get(configPath) ?? 0) === startedAt)
      recordServed(configPath, defaults);
  };
  const pending = load().then(({ defaults, cacheable }) => {
    const before = served.get(configPath);
    record(defaults);
    if (requests && cacheable) {
      if (
        before !== undefined &&
        (before === 'mixed' || projectPluginLayerChanged(before, defaults))
      )
        requests.reconcile();
      else requests.readable?.();
    }
    if (!cacheable) forget(configPath, pending);
    return defaults;
  });
  if (!requests) cache.set(configPath, pending);
  track(
    readsInFlight,
    configPath,
    pending.catch((): void => {
      record('mixed');
      forget(configPath, pending);
    }),
  );
  return pending;
}

function tombstonesAsSelections(value: unknown): ChatTabPluginSelections {
  const tombstones = normalizePluginSelectionTombstones(value);
  return {
    collectionIds: tombstones?.collectionIds ?? [],
    skillRefs: tombstones?.skillRefs ?? [],
    pluginRefs: tombstones?.pluginRefs ?? [],
    mcpServerRefs: tombstones?.mcpServerRefs ?? [],
  };
}

export function projectPluginLayerChanged(
  before: ProjectPluginLayerSource,
  after: ProjectPluginLayerSource,
): boolean {
  return (
    !pluginSelectionsEqual(
      normalizePluginSelections(before.defaultPluginSelections),
      normalizePluginSelections(after.defaultPluginSelections),
    ) ||
    !pluginSelectionsEqual(
      normalizePluginSelections(
        inheritedProjectPluginDefaults(before, 'unattended'),
      ),
      normalizePluginSelections(
        inheritedProjectPluginDefaults(after, 'unattended'),
      ),
    ) ||
    !pluginSelectionsEqual(
      tombstonesAsSelections(before.disabledGlobalPluginSelections),
      tombstonesAsSelections(after.disabledGlobalPluginSelections),
    )
  );
}

const configWrittenListeners = new Set<(workspaceId: string) => void>();

export function subscribeWorkspaceConfigWritten(
  listener: (workspaceId: string) => void,
): () => void {
  configWrittenListeners.add(listener);
  return () => configWrittenListeners.delete(listener);
}

export function projectPluginDefaultsWritten(write: {
  configPath: string;
  workspaceId: string;
  layerChanged: boolean;
}): void {
  cache.delete(write.configPath);
  for (const listener of Array.from(configWrittenListeners))
    listener(write.workspaceId);
  if (!write.layerChanged) return;
  served.delete(write.configPath);
  advances.set(write.configPath, (advances.get(write.configPath) ?? 0) + 1);
  bumpProjectPluginDefaultsRevision(write.workspaceId);
}

export interface ProjectPluginDefaultsReconcileBound {
  passes: number;
  deadlineMs: number;
}

export const INLINE_PROJECT_PLUGIN_DEFAULTS_RECONCILE_BOUND: ProjectPluginDefaultsReconcileBound =
  { passes: 4, deadlineMs: 5_000 };

export type ProjectPluginDefaultsReconcileResult = 'compared' | 'exhausted';

export async function reconcileProjectPluginDefaults(write: {
  configPath: string;
  workspaceId: string;
  load: () => Promise<ProjectPluginDefaultsRead | ProjectPluginDefaultsRemoved>;
  serialize: (work: () => Promise<void>) => Promise<void>;
  committing: () => readonly Promise<void>[];
  bound?: ProjectPluginDefaultsReconcileBound;
}): Promise<ProjectPluginDefaultsReconcileResult> {
  const { configPath, workspaceId, bound } = write;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline =
    bound &&
    new Promise<void>((resolveDeadline) => {
      timer = setTimeout(() => {
        expired = true;
        resolveDeadline();
      }, bound.deadlineMs);
    });
  const withinBound = async (work: Promise<unknown>): Promise<boolean> => {
    await (deadline ? Promise.race([work, deadline]) : work);
    return !expired;
  };
  try {
    for (let pass = 1; !bound || pass <= bound.passes; pass += 1) {
      if (
        !(await withinBound(
          Promise.all([
            ...Array.from(readsInFlight.get(configPath) ?? []),
            ...write.committing(),
          ]),
        ))
      )
        return 'exhausted';
      let abandoned = false;
      let decided = false;
      const queued = write.serialize(async (): Promise<void> => {
        if (abandoned || write.committing().length > 0) return;
        const revision = getProjectPluginDefaultsRevision(workspaceId);
        let read: ProjectPluginDefaultsRead | ProjectPluginDefaultsRemoved;
        try {
          read = await write.load();
        } catch (error) {
          projectPluginDefaultsWritten({
            configPath,
            workspaceId,
            layerChanged: false,
          });
          throw error;
        }
        if (getProjectPluginDefaultsRevision(workspaceId) !== revision) return;
        decided = true;
        compareRead(configPath, workspaceId, revision, read);
      });
      if (!(await withinBound(queued))) {
        abandoned = true;
        queued.catch((): void => undefined);
        return 'exhausted';
      }
      if (decided) return 'compared';
    }
    return 'exhausted';
  } finally {
    clearTimeout(timer);
  }
}

function compareRead(
  configPath: string,
  workspaceId: string,
  revision: number,
  read: ProjectPluginDefaultsRead | ProjectPluginDefaultsRemoved,
): void {
  const lastServed = served.get(configPath);
  if ('removed' in read) {
    if (
      lastServed !== undefined &&
      read.owed.some(
        (owed) =>
          owed.revision === revision &&
          (lastServed === 'mixed' ||
            (projectPluginLayerChanged(lastServed, {}) &&
              !pluginSelectionsEqual(
                normalizePluginSelections(lastServed.defaultPluginSelections),
                normalizePluginSelections(owed.defaultPluginSelections),
              ))),
      )
    )
      projectPluginDefaultsWritten({
        configPath,
        workspaceId,
        layerChanged: true,
      });
    return;
  }
  projectPluginDefaultsWritten({
    configPath,
    workspaceId,
    layerChanged:
      read.cacheable &&
      lastServed !== undefined &&
      (lastServed === 'mixed' ||
        projectPluginLayerChanged(lastServed, read.defaults)),
  });
}
