import { z } from 'zod';
import {
  InstalledItemRefSchema,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import { pruneInstalledItemRefs } from '@canopy/core-runtime/node/chat/history-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { detachedWorkCallback } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5Resource } from '@canopy/desktop-shared/node/w5-commit-log';
import type {
  ChatTabPluginSelections,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import type { McpServerRef } from '@canopy/execution-engine/types/mcp-servers';
import {
  selectsPersonalMcpAccount,
  withPersonalMcpAccount,
} from '@canopy/protocol/mcp-servers';
import { hasLegacyAccountMcpRefs } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  rewriteMcpSelections,
  rewriteMcpTombstones,
  type McpServerRefMatcher,
} from '@canopy/core-runtime/node/catalog/mcp-server-ref-matching';
import {
  inheritedPluginLayersOf,
  pruneMarketplacePluginRefsFromValue,
} from '../plugins/marketplace-plugin-ref-prune';
import { getProjectPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import {
  INLINE_PROJECT_PLUGIN_DEFAULTS_RECONCILE_BOUND,
  projectPluginDefaultsWritten,
  projectPluginLayerChanged,
  projectPluginLayerSettled,
  projectPluginLayerUnsettled,
  reconcileProjectPluginDefaults,
  type ProjectPluginDefaultsReconcileBound,
} from '../plugins/project-plugin-defaults-cache';
import { logMainProcessWarn } from './main-process-logging';
import { w5RecordReadPaths } from './paths';
import { validateId } from './validation';
import {
  checkW5ExpectedRevision,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  withW5Commit,
} from './w5-commit-log-file-store';
import {
  afterW5Commit,
  currentW5CommitScope,
  outsideW5CommitScope,
  w5CommitsSettling,
} from './w5-commit-scope';
import { runW5DecisionOnlyUnit } from './w5-pre-effect-retry';
import {
  createW5SingleDecisionOperation,
  wireW5Decode,
  type W5WireDecisionCall,
} from './w5-single-decision-operation';
import { WORKSPACE_MANIFEST_STORAGE } from './w5-storage';
import { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/workspace-manifest-repository';
import {
  getWorkspaceManifestRepository,
  legacyAccountResolvedView,
  readWorkspaceConfigDetailed,
  updateWorkspaceConfig,
  type WorkspaceConfigUpdateRead,
} from './workspace-persistence';
import { withSelectionRefOwner } from '@canopy/protocol/plugins';

export type WorkspacePluginsSource =
  | 'workspace_settings'
  | 'project_settings'
  | 'recommended_plugins'
  | 'recommended_connectors'
  | 'mcp_server_move'
  | 'mcp_scope_accounts'
  | 'marketplace_removal'
  | 'shared_container_fork';

export type RecommendedPluginSelection =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

export type WorkspacePluginsChange =
  | { kind: 'pruneInstalledItem'; ref: InstalledItemRef }
  | { kind: 'setDefaults'; defaultPluginSelections: ChatTabPluginSelections }
  | {
      kind: 'selectRecommended';
      selections: readonly RecommendedPluginSelection[];
      optOutKeys: readonly string[];
      clearOptOutKeys: readonly string[];
    }
  | {
      kind: 'replaceMcpServerRefs';
      from: readonly McpServerRefMatcher[];
      to: McpServerRef;
    }
  | { kind: 'pruneMarketplace'; marketplaceId: string }
  | {
      kind: 'addMcpAccount';
      ref: { readonly serverId: string; readonly configId: string };
      replaceConfigIds: readonly string[];
      onlyIfNoneSelected: boolean;
      expectedOwner?: {
        readonly organizationId: string;
        readonly projectId?: string;
      };
    }
  | {
      kind: 'applyMcpScopeAccounts';
      apply: (
        config: WorkspaceConfigFile,
        read: WorkspaceConfigUpdateRead,
      ) => Promise<boolean>;
    };

export type WorkspacePluginsUserChange = Extract<
  WorkspacePluginsChange,
  { kind: 'setDefaults' | 'selectRecommended' | 'addMcpAccount' }
>;

export interface WorkspacePluginsUpdateRequest {
  workspaceId: string;
  change: WorkspacePluginsChange;
  source: WorkspacePluginsSource;
  validateCurrent?: () => Promise<void>;
}

export interface WorkspacePluginsUserChangeRequest
  extends
    Omit<WorkspacePluginsUpdateRequest, 'change' | 'validateCurrent'>,
    W5BoundaryOptions {
  change: WorkspacePluginsUserChange;
}

export interface WorkspacePluginsPruneRequest extends Omit<
  WorkspacePluginsUpdateRequest,
  'change' | 'source' | 'validateCurrent'
> {
  change: Extract<WorkspacePluginsChange, { kind: 'pruneMarketplace' }>;
  source: 'marketplace_removal';
  fanOutRequestId?: string;
}

export interface WorkspacePluginsUpdateOutcome {
  workspaceId: string;
  written: boolean;
  defaultPluginSelections?: ChatTabPluginSelections;
  recommendedPluginOptOutKeys?: string[];
  skipped?: 'alreadySelected' | 'ownerChanged' | 'unresolvedSelection';
}

const outcomeSchema = z.object({
  workspaceId: z.string(),
  written: z.boolean(),
  defaultPluginSelections: z.unknown().optional(),
  recommendedPluginOptOutKeys: z.array(z.string()).optional(),
  skipped: z
    .enum(['alreadySelected', 'ownerChanged', 'unresolvedSelection'])
    .optional(),
});

function decodeOutcome(outcome: unknown): WorkspacePluginsUpdateOutcome {
  const { defaultPluginSelections, ...decoded } = outcomeSchema.parse(outcome);
  return {
    ...decoded,
    ...(defaultPluginSelections === undefined
      ? {}
      : {
          defaultPluginSelections: normalizePluginSelections(
            defaultPluginSelections,
          ),
        }),
  };
}

export type WorkspacePluginsRefusal =
  | 'invalid-change'
  | 'not-found'
  | 'configuration-unavailable';

export class WorkspacePluginsRefusedError extends Error {
  constructor(
    readonly reason: WorkspacePluginsRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspacePluginsRefusedError';
  }
}

const SETTINGS_SOURCES: ReadonlySet<WorkspacePluginsSource> =
  new Set<WorkspacePluginsSource>(['workspace_settings', 'project_settings']);

function notFound(workspaceId: string): WorkspacePluginsRefusedError {
  return new WorkspacePluginsRefusedError(
    'not-found',
    `Project ${workspaceId} not found.`,
  );
}

function configurationUnavailable(
  refusal = new WorkspaceConfigUnreadableError(),
): WorkspacePluginsRefusedError {
  return new WorkspacePluginsRefusedError(
    'configuration-unavailable',
    refusal.message,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeDefaultPluginSelections(
  selections: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections {
  if (!selections) {
    return {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
      mcpHttpAuthPreferences: [],
    };
  }

  const seen = new Set<string>();
  const collectionIds: string[] = [];
  for (const id of [
    ...(Array.isArray(selections.collectionIds)
      ? selections.collectionIds
      : []),
    ...(Array.isArray(selections.bundleIds) ? selections.bundleIds : []),
  ]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    collectionIds.push(id);
  }

  return {
    collectionIds,
    skillRefs: Array.isArray(selections.skillRefs)
      ? selections.skillRefs.map((ref) =>
          withSelectionRefOwner(
            { sourceId: ref.sourceId, skillName: ref.skillName },
            ref.owner,
          ),
        )
      : [],
    pluginRefs: Array.isArray(selections.pluginRefs)
      ? selections.pluginRefs.map((ref) =>
          withSelectionRefOwner(
            { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName },
            ref.owner,
          ),
        )
      : [],
    mcpServerRefs: Array.isArray(selections.mcpServerRefs)
      ? selections.mcpServerRefs.map((ref) =>
          withSelectionRefOwner(
            { serverId: ref.serverId, configId: ref.configId },
            ref.owner,
          ),
        )
      : [],
    mcpHttpAuthPreferences: Array.isArray(selections.mcpHttpAuthPreferences)
      ? selections.mcpHttpAuthPreferences.map((preference) => ({
          target: preference.target,
          handler: preference.handler,
        }))
      : [],
  };
}

function addRecommendedSelection(
  selections: ChatTabPluginSelections,
  selection: RecommendedPluginSelection,
): void {
  if (selection.kind === 'skill') {
    const exists = selections.skillRefs.some(
      (ref) =>
        ref.sourceId === selection.sourceId &&
        ref.skillName === selection.skillName,
    );
    if (!exists) {
      selections.skillRefs.push({
        sourceId: selection.sourceId,
        skillName: selection.skillName,
      });
    }
    return;
  }
  const exists = selections.pluginRefs.some(
    (ref) =>
      ref.marketplaceId === selection.marketplaceId &&
      ref.pluginName === selection.pluginName,
  );
  if (!exists) {
    selections.pluginRefs.push({
      marketplaceId: selection.marketplaceId,
      pluginName: selection.pluginName,
    });
  }
}

function sortSelections(selections: ChatTabPluginSelections): void {
  selections.collectionIds.sort();
  selections.skillRefs.sort((left, right) =>
    `${left.sourceId}/${left.skillName}`.localeCompare(
      `${right.sourceId}/${right.skillName}`,
    ),
  );
  selections.pluginRefs.sort((left, right) =>
    `${left.marketplaceId}/${left.pluginName}`.localeCompare(
      `${right.marketplaceId}/${right.pluginName}`,
    ),
  );
}

function sortedOptOutKeys(config: WorkspaceConfigFile): string[] {
  return [...(config.recommendedPluginOptOutKeys ?? [])].sort();
}

function selectRecommended(
  config: WorkspaceConfigFile,
  change: Extract<WorkspacePluginsChange, { kind: 'selectRecommended' }>,
): void {
  const selections = normalizeDefaultPluginSelections(
    config.defaultPluginSelections,
  );
  for (const selection of change.selections) {
    addRecommendedSelection(selections, selection);
  }
  sortSelections(selections);
  const optOuts = new Set(config.recommendedPluginOptOutKeys ?? []);
  for (const key of change.optOutKeys) optOuts.add(key);
  for (const key of change.clearOptOutKeys) optOuts.delete(key);
  const keys = Array.from(optOuts).sort();
  config.defaultPluginSelections = selections;
  config.recommendedPluginOptOutKeys = keys.length > 0 ? keys : undefined;
}

function replaceMcpServerRefs(
  config: WorkspaceConfigFile,
  change: Extract<WorkspacePluginsChange, { kind: 'replaceMcpServerRefs' }>,
): boolean {
  const { from, to } = change;
  const defaults = config.defaultPluginSelections
    ? rewriteMcpSelections(config.defaultPluginSelections, from, to)
    : null;
  const tombstones = config.disabledGlobalPluginSelections
    ? rewriteMcpTombstones(config.disabledGlobalPluginSelections, from, to)
    : null;
  if (defaults) config.defaultPluginSelections = defaults;
  if (tombstones) config.disabledGlobalPluginSelections = tombstones;
  return defaults !== null || tombstones !== null;
}

function applyChange(
  config: WorkspaceConfigFile,
  change: Exclude<
    WorkspacePluginsChange,
    { kind: 'pruneMarketplace' | 'applyMcpScopeAccounts' }
  >,
): boolean {
  switch (change.kind) {
    case 'pruneInstalledItem':
      return pruneInstalledItemRefs(config, change.ref);
    case 'setDefaults':
      config.defaultPluginSelections = change.defaultPluginSelections;
      return true;
    case 'selectRecommended':
      selectRecommended(config, change);
      return true;
    case 'replaceMcpServerRefs':
      return replaceMcpServerRefs(config, change);
    case 'addMcpAccount': {
      const next = mcpAccountAddSelections(config, change);
      if (next !== null) config.defaultPluginSelections = next;
      return next !== null;
    }
  }
}

export function mcpAccountAddOwnerChanged(
  config: WorkspaceConfigFile,
  change: Extract<WorkspacePluginsChange, { kind: 'addMcpAccount' }>,
): boolean {
  const expected = change.expectedOwner;
  return (
    expected !== undefined &&
    (config.owner?.type !== 'organization' ||
      config.owner.organizationId.toLowerCase() !==
        expected.organizationId.toLowerCase() ||
      config.owner.projectId !== expected.projectId)
  );
}

function skipsAddMcpAccount(
  config: WorkspaceConfigFile,
  change: Exclude<WorkspacePluginsChange, { kind: 'pruneMarketplace' }>,
): 'alreadySelected' | 'ownerChanged' | 'unresolvedSelection' | null {
  if (change.kind !== 'addMcpAccount') return null;
  if (mcpAccountAddOwnerChanged(config, change)) return 'ownerChanged';
  if (!change.onlyIfNoneSelected) return null;
  if (
    selectsPersonalMcpAccount(
      config.defaultPluginSelections,
      change.ref.serverId,
    )
  )
    return 'alreadySelected';
  return hasLegacyAccountMcpRefs(config.defaultPluginSelections)
    ? 'unresolvedSelection'
    : null;
}

export type LegacyMcpAccountAdd =
  | { readonly kind: 'daemon' | 'unchanged' }
  | {
      readonly kind: 'skipped';
      readonly skipped: NonNullable<WorkspacePluginsUpdateOutcome['skipped']>;
    }
  | {
      readonly kind: 'save';
      readonly resolved: ChatTabPluginSelections;
      readonly next: ChatTabPluginSelections;
    };

export async function prepareLegacyMcpAccountAdd(
  workspaceId: string,
  change: Extract<WorkspacePluginsChange, { kind: 'addMcpAccount' }>,
): Promise<LegacyMcpAccountAdd> {
  const view = await legacyAccountResolvedView(workspaceId);
  if (view === null) return { kind: 'daemon' };
  const skipped = skipsAddMcpAccount(view.config, change);
  if (skipped !== null) return { kind: 'skipped', skipped };
  const next = mcpAccountAddSelections(view.config, change);
  return next === null
    ? { kind: 'unchanged' }
    : { kind: 'save', resolved: view.resolved, next };
}

export function mcpAccountAddSelections(
  config: WorkspaceConfigFile,
  change: Extract<WorkspacePluginsChange, { kind: 'addMcpAccount' }>,
): ChatTabPluginSelections | null {
  if (skipsAddMcpAccount(config, change) !== null) return null;
  const current =
    config.defaultPluginSelections ??
    normalizeDefaultPluginSelections(undefined);
  const next = withPersonalMcpAccount(
    current,
    change.ref,
    change.replaceConfigIds,
  );
  return next === current ? null : next;
}

function validateChange(change: WorkspacePluginsChange): void {
  const invalid = new WorkspacePluginsRefusedError(
    'invalid-change',
    'Invalid plugins change.',
  );
  switch (change.kind) {
    case 'pruneInstalledItem':
      InstalledItemRefSchema.parse(change.ref);
      return;
    case 'setDefaults': {
      const defaults: unknown = change.defaultPluginSelections;
      if (!isRecord(defaults)) {
        throw new WorkspacePluginsRefusedError(
          'invalid-change',
          'Default plugins must be a set of plugin selections.',
        );
      }
      return;
    }
    case 'selectRecommended':
    case 'replaceMcpServerRefs':
    case 'applyMcpScopeAccounts':
      return;
    case 'addMcpAccount': {
      const ids = [
        change.ref.serverId,
        change.ref.configId,
        ...change.replaceConfigIds,
        ...(change.expectedOwner === undefined
          ? []
          : [
              change.expectedOwner.organizationId,
              ...(change.expectedOwner.projectId === undefined
                ? []
                : [change.expectedOwner.projectId]),
            ]),
      ];
      const { serverId } = change.ref;
      const refIds = [
        serverId,
        change.ref.configId,
        ...change.replaceConfigIds,
      ];
      if (
        !ids.every((id) => typeof id === 'string' && id.trim().length > 0) ||
        !refIds.every((id) => id === id.trim()) ||
        serverId === '.' ||
        serverId === '..' ||
        serverId.startsWith('account:') ||
        /[/\\\0]/.test(serverId) ||
        typeof change.onlyIfNoneSelected !== 'boolean'
      )
        throw invalid;
      return;
    }
    case 'pruneMarketplace':
      if (change.marketplaceId.length === 0) throw invalid;
      return;
    default:
      throw invalid;
  }
}

async function pruneMarketplace(
  workspaceId: string,
  marketplaceId: string,
): Promise<WorkspacePluginsUpdateOutcome> {
  const manifests = getWorkspaceManifestRepository();
  return manifests.serialize(
    workspaceId,
    async (): Promise<WorkspacePluginsUpdateOutcome> => {
      const read = await manifests.read(workspaceId);
      if (read.authority === 'absent') throw notFound(workspaceId);
      if (read.authority === 'unreadable')
        throw configurationUnavailable(
          new WorkspaceConfigUnreadableError(read.error),
        );
      const document = structuredClone(read.document);
      const before = inheritedPluginLayersOf(document);
      const written = pruneMarketplacePluginRefsFromValue(
        document,
        marketplaceId,
      );
      if (written) {
        const after = inheritedPluginLayersOf(document);
        try {
          await manifests.replaceDocument(workspaceId, document, read);
        } finally {
          await afterW5Commit(() =>
            projectPluginDefaultsWritten({
              configPath: w5RecordReadPaths.manifest(workspaceId),
              workspaceId,
              layerChanged: projectPluginLayerChanged(before, after),
            }),
          );
        }
      }
      return { workspaceId, written };
    },
  );
}

async function updatePluginsConfig(
  workspaceId: string,
  change: Exclude<WorkspacePluginsChange, { kind: 'pruneMarketplace' }>,
  validateCurrent?: () => Promise<void>,
): Promise<WorkspacePluginsUpdateOutcome> {
  try {
    return await updateWorkspaceConfig(
      workspaceId,
      async (
        config: WorkspaceConfigFile,
        read: WorkspaceConfigUpdateRead,
      ): Promise<WorkspacePluginsUpdateOutcome> => {
        if (read.authority === 'absent') throw notFound(workspaceId);
        const skipped = skipsAddMcpAccount(config, change);
        const written =
          change.kind === 'applyMcpScopeAccounts'
            ? await change.apply(config, read)
            : applyChange(config, change);
        if (written) await validateCurrent?.();
        return {
          workspaceId,
          written,
          ...(skipped === null ? {} : { skipped }),
          ...(config.defaultPluginSelections
            ? { defaultPluginSelections: config.defaultPluginSelections }
            : {}),
          recommendedPluginOptOutKeys: sortedOptOutKeys(config),
        };
      },
      {
        shouldWrite: (result): boolean => result.written,
        commitAgainstRead: true,
      },
    );
  } catch (error) {
    if (error instanceof WorkspaceConfigUnreadableError) {
      throw configurationUnavailable(error);
    }
    throw error;
  }
}

const isPluginsRefusal = (error: unknown): boolean =>
  error instanceof WorkspacePluginsRefusedError;

const runPluginsDecision =
  createW5SingleDecisionOperation<WorkspacePluginsSource>(isPluginsRefusal);

function pluginsRunner(
  wire: W5WireDecisionCall<never> | undefined,
): typeof runPluginsDecision {
  return wire
    ? createW5SingleDecisionOperation<WorkspacePluginsSource>(
        isPluginsRefusal,
        wire,
      )
    : runPluginsDecision;
}

function userChangeParameters(change: WorkspacePluginsUserChange): unknown {
  if (change.kind === 'addMcpAccount') {
    return {
      kind: change.kind,
      ref: { serverId: change.ref.serverId, configId: change.ref.configId },
      replaceConfigIds: [...change.replaceConfigIds],
      onlyIfNoneSelected: change.onlyIfNoneSelected,
      ...(change.expectedOwner === undefined
        ? {}
        : {
            expectedOwner: {
              organizationId: change.expectedOwner.organizationId,
              projectId: change.expectedOwner.projectId,
            },
          }),
    };
  }
  if (change.kind === 'setDefaults') {
    return {
      kind: change.kind,
      defaultPluginSelections: normalizePluginSelections(
        change.defaultPluginSelections,
      ),
    };
  }
  return {
    kind: change.kind,
    selections: change.selections.map((selection) =>
      selection.kind === 'skill'
        ? {
            kind: selection.kind,
            sourceId: selection.sourceId,
            skillName: selection.skillName,
          }
        : {
            kind: selection.kind,
            marketplaceId: selection.marketplaceId,
            pluginName: selection.pluginName,
          },
    ),
    optOutKeys: [...change.optOutKeys],
    clearOptOutKeys: [...change.clearOptOutKeys],
  };
}

interface ReplayRule {
  defaultPluginSelections: ChatTabPluginSelections | undefined;
  revision: number;
}

interface ReplayedReconcile {
  owed: ReplayRule | null;
}

interface ReconcileHandOff {
  replayed?: ReplayedReconcile;
  owedRefresh?: { receipt: string; entry: OwedRefreshEntry };
}

type ReconcileReader =
  | { kind: 'inline'; handOff: ReconcileHandOff }
  | { kind: 'background'; settling: Settles };

type PluginDefaultsReconcileOutcome = 'decided' | 'undecided' | 'exhausted';

async function reconcilePluginDefaults(
  workspaceId: string,
  reader: ReconcileReader,
  bound?: ProjectPluginDefaultsReconcileBound,
): Promise<PluginDefaultsReconcileOutcome> {
  let decided = false;
  let loadedAt = 0;
  try {
    const result = await reconcileProjectPluginDefaults({
      configPath: w5RecordReadPaths.manifest(workspaceId),
      workspaceId,
      bound,
      serialize: (work) =>
        getWorkspaceManifestRepository().serialize(workspaceId, work),
      committing: () =>
        w5CommitsSettling(w5RecordReadPaths.manifest(workspaceId)),
      load: async () => {
        const read = composeRead(workspaceId, reader);
        loadedAt = read.loadedAt;
        const { config, authority } =
          await readWorkspaceConfigDetailed(workspaceId);
        decided = authority !== 'unreadable';
        if (read.replayRules && authority === 'absent')
          return { removed: true, owed: read.replayRules };
        return {
          defaults: {
            defaultPluginSelections: config.defaultPluginSelections,
            disabledGlobalPluginSelections:
              config.disabledGlobalPluginSelections,
            mcpScopeFills: config.mcpScopeFills,
          },
          cacheable: authority !== 'unreadable',
        };
      },
    });
    if (result === 'exhausted') return 'exhausted';
  } catch (error) {
    projectPluginDefaultsWritten({
      configPath: w5RecordReadPaths.manifest(workspaceId),
      workspaceId,
      layerChanged: false,
    });
    logMainProcessWarn('[workspace-plugins] plugin defaults reconcile failed', {
      workspaceId,
      error,
    });
    return 'undecided';
  }
  if (!decided) return 'undecided';
  settleDecided(workspaceId, reader, loadedAt);
  return 'decided';
}

const inlineReconcileBound = INLINE_PROJECT_PLUGIN_DEFAULTS_RECONCILE_BOUND;

async function reconcilePluginDefaultsInline(
  workspaceId: string,
  handOff: ReconcileHandOff,
): Promise<boolean> {
  const outcome = await reconcilePluginDefaults(
    workspaceId,
    { kind: 'inline', handOff },
    inlineReconcileBound,
  );
  if (outcome === 'exhausted')
    reconcileHandOffInBackground(workspaceId, handOff);
  return outcome === 'decided';
}

export function reconcileManifestPluginDefaults(
  workspaceId: string,
  replayed: boolean,
): Promise<boolean> {
  return reconcilePluginDefaultsInline(
    workspaceId,
    replayed ? { replayed: { owed: null } } : {},
  );
}

export function markDaemonPluginDefaultsUnsettled(
  workspaceId: string,
  layerMayHaveChanged: boolean,
): void {
  projectPluginDefaultsWritten({
    configPath: w5RecordReadPaths.manifest(workspaceId),
    workspaceId,
    layerChanged: layerMayHaveChanged,
  });
  joinOwedReconcile(workspaceId, {});
}

export async function recordWorkspacePluginDefaultsSave(
  workspaceId: string,
): Promise<void> {
  const { recordWorkspaceCrudTelemetry } = await import('./desktop-telemetry');
  recordWorkspaceCrudTelemetry({
    action: 'update',
    workspaceId,
    source: 'default_plugins',
  });
}

export function reconcileWorkspaceRemovalPluginDefaults(
  workspaceId: string,
): void {
  reconcileHandOffInBackground(workspaceId, {});
}

interface OwedRefreshEntry {
  since: number;
}
const refreshPossiblyOwed = new Map<string, OwedRefreshEntry>();

function settleOwedRefresh(
  receipt: string,
  entry: OwedRefreshEntry | undefined,
): void {
  if (refreshPossiblyOwed.get(receipt) === entry)
    refreshPossiblyOwed.delete(receipt);
}

async function runKeyedPluginsChange(input: {
  workspaceId: string;
  source: WorkspacePluginsSource;
  idempotencyKey: string | undefined;
  expectedRevision: number | undefined;
  parameters: () => unknown;
  stage: () => Promise<WorkspacePluginsUpdateOutcome>;
  wire?: W5WireDecisionCall<WorkspacePluginsUpdateOutcome>;
}): Promise<WorkspacePluginsUpdateOutcome> {
  const { workspaceId, expectedRevision, idempotencyKey, wire } = input;
  const resource: W5Resource = { kind: 'workspace', workspaceId };
  const receipt =
    idempotencyKey === undefined
      ? undefined
      : JSON.stringify([
          workspaceId,
          input.source,
          idempotencyKey,
          ...(wire ? [wire.principalId] : []),
        ]);
  let executed = false;
  const outcome = await pluginsRunner(wire)(
    {
      operation: 'core.workspace.plugins.update',
      source: input.source,
      idempotencyKey,
      parameters: input.parameters,
      storage: [WORKSPACE_MANIFEST_STORAGE],
    },
    () => Promise.resolve(),
    wireW5Decode(decodeOutcome, wire),
    async (_admitted, options, save) => {
      executed = true;
      if (receipt !== undefined) refreshPossiblyOwed.delete(receipt);
      let staged = false;
      async function stageWorkspacePlugins(): Promise<WorkspacePluginsUpdateOutcome> {
        await checkW5ExpectedRevision(resource, expectedRevision);
        const result = save(await input.stage());
        staged = true;
        return result;
      }
      try {
        return await withW5Commit(
          {
            ...options,
            locks: [
              {
                kind: 'manifest',
                path: w5RecordReadPaths.manifest(workspaceId),
              },
            ],
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          stageWorkspacePlugins,
        );
      } catch (error) {
        if (
          staged &&
          !(error instanceof W5RevisionConflictError) &&
          !(error instanceof W5FileWriteRefusedError)
        ) {
          const owed: OwedRefreshEntry = {
            since: getProjectPluginDefaultsRevision(workspaceId),
          };
          if (receipt !== undefined) refreshPossiblyOwed.set(receipt, owed);
          if (
            (await reconcilePluginDefaultsInline(workspaceId, {
              owedRefresh:
                receipt === undefined ? undefined : { receipt, entry: owed },
            })) &&
            receipt !== undefined
          )
            settleOwedRefresh(receipt, owed);
        }
        throw error;
      }
    },
  );
  if (executed || receipt === undefined) return outcome;
  const owed = refreshPossiblyOwed.get(receipt);
  if (
    await reconcilePluginDefaultsInline(workspaceId, {
      replayed: {
        owed:
          owed === undefined
            ? null
            : {
                defaultPluginSelections: outcome.defaultPluginSelections,
                revision: owed.since,
              },
      },
      owedRefresh: owed && { receipt, entry: owed },
    })
  )
    settleOwedRefresh(receipt, owed);
  return outcome;
}

async function updateUserChange(
  request: WorkspacePluginsUserChangeRequest,
  wire: W5WireDecisionCall<WorkspacePluginsUpdateOutcome> | undefined,
): Promise<WorkspacePluginsUpdateOutcome> {
  const { workspaceId, change, expectedRevision, idempotencyKey } = request;
  if (idempotencyKey === undefined && expectedRevision === undefined)
    return updatePluginsConfig(workspaceId, change);
  return runKeyedPluginsChange({
    workspaceId,
    source: request.source,
    idempotencyKey,
    expectedRevision,
    parameters: () => ({ workspaceId, change: userChangeParameters(change) }),
    stage: () => updatePluginsConfig(workspaceId, change),
    ...(wire && { wire }),
  });
}

const unkeyedOutcomeUnknown = new Map<string, number>();
let unkeyedFailures = 0;

type Settles = number | null;

function laterSettles(a: Settles, b: Settles): Settles {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

const backgroundReconciles = new Map<string, { rerun?: Settles }>();

interface OwedReconcileRow {
  entry: OwedRefreshEntry;
  joined: number;
  rule?: ReplayRule;
}

interface OwedReconciles {
  plain?: number;
  replay?: number;
  rows: Map<string, OwedReconcileRow>;
}

const owedReconciles = new Map<string, OwedReconciles>();

let reconcileJoins = 0;

function composeRead(
  workspaceId: string,
  reader: ReconcileReader,
): { loadedAt: number; replayRules: ReplayRule[] | null } {
  const owed = owedReconciles.get(workspaceId);
  const loadedAt = reconcileJoins;
  const plain =
    owed?.plain !== undefined ||
    (reader.kind === 'inline'
      ? !reader.handOff.replayed
      : reader.settling !== null || unkeyedOutcomeUnknown.has(workspaceId));
  if (plain) return { loadedAt, replayRules: null };
  const replayRules: ReplayRule[] = [];
  const own = reader.kind === 'inline' && reader.handOff.replayed?.owed;
  if (own) replayRules.push(own);
  for (const [receipt, row] of owed?.rows ?? [])
    if (row.rule && refreshPossiblyOwed.get(receipt) === row.entry)
      replayRules.push(row.rule);
  return { loadedAt, replayRules };
}

function settleDecided(
  workspaceId: string,
  reader: ReconcileReader,
  loadedAt: number,
): void {
  const owed = owedReconciles.get(workspaceId);
  if (owed) {
    if (owed.plain !== undefined && owed.plain <= loadedAt) delete owed.plain;
    if (owed.replay !== undefined && owed.replay <= loadedAt)
      delete owed.replay;
    for (const [receipt, row] of owed.rows) {
      if (row.joined > loadedAt) continue;
      settleOwedRefresh(receipt, row.entry);
      owed.rows.delete(receipt);
    }
    if (
      owed.plain === undefined &&
      owed.replay === undefined &&
      owed.rows.size === 0
    )
      owedReconciles.delete(workspaceId);
  }
  if (
    reader.kind === 'background' &&
    reader.settling !== null &&
    unkeyedOutcomeUnknown.get(workspaceId) === reader.settling
  )
    unkeyedOutcomeUnknown.delete(workspaceId);
  if (
    !owedReconciles.has(workspaceId) &&
    !unkeyedOutcomeUnknown.has(workspaceId)
  )
    projectPluginLayerSettled(w5RecordReadPaths.manifest(workspaceId));
}

function markLayerUnsettled(workspaceId: string): void {
  projectPluginLayerUnsettled(
    w5RecordReadPaths.manifest(workspaceId),
    () => reconcileInBackground(workspaceId, null),
    () => retryHandOffs(workspaceId),
  );
}

function retryHandOffs(workspaceId: string): void {
  if (owedReconciles.has(workspaceId)) reconcileInBackground(workspaceId, null);
}

function reconcileHandOffInBackground(
  workspaceId: string,
  handOff: ReconcileHandOff,
): void {
  joinOwedReconcile(workspaceId, handOff);
  reconcileInBackground(workspaceId, null);
}

function joinOwedReconcile(
  workspaceId: string,
  handOff: ReconcileHandOff,
): void {
  reconcileJoins += 1;
  const joined = reconcileJoins;
  const owed: OwedReconciles = owedReconciles.get(workspaceId) ?? {
    rows: new Map<string, OwedReconcileRow>(),
  };
  owedReconciles.set(workspaceId, owed);
  if (handOff.replayed) owed.replay = joined;
  else owed.plain = joined;
  for (const [receipt, row] of owed.rows)
    if (refreshPossiblyOwed.get(receipt) !== row.entry)
      owed.rows.delete(receipt);
  const { owedRefresh } = handOff;
  if (
    owedRefresh &&
    refreshPossiblyOwed.get(owedRefresh.receipt) === owedRefresh.entry
  )
    owed.rows.set(owedRefresh.receipt, {
      entry: owedRefresh.entry,
      joined,
      rule: handOff.replayed?.owed ?? undefined,
    });
  markLayerUnsettled(workspaceId);
}

async function reconcileOwed(
  workspaceId: string,
  settling: Settles,
): Promise<void> {
  if (
    settling === null &&
    !unkeyedOutcomeUnknown.has(workspaceId) &&
    !owedReconciles.has(workspaceId)
  )
    return;
  await reconcilePluginDefaults(workspaceId, { kind: 'background', settling });
}

function reconcileInBackground(workspaceId: string, settles: Settles): void {
  const running = backgroundReconciles.get(workspaceId);
  if (running) {
    running.rerun =
      running.rerun === undefined
        ? settles
        : laterSettles(running.rerun, settles);
    return;
  }
  const state: { rerun?: Settles } = {};
  backgroundReconciles.set(workspaceId, state);
  detachedWorkCallback(() =>
    outsideW5CommitScope(async (): Promise<void> => {
      let next: Settles | undefined = settles;
      try {
        while (next !== undefined) {
          const settling = next;
          delete state.rerun;
          await reconcileOwed(workspaceId, settling);
          next = state.rerun;
        }
      } catch (error) {
        logMainProcessWarn(
          '[workspace-plugins] background plugin defaults reconcile failed',
          { workspaceId, error },
        );
      } finally {
        backgroundReconciles.delete(workspaceId);
      }
    }),
  )();
}

function refusedBeforeWriting(error: unknown): boolean {
  return (
    error instanceof WorkspacePluginsRefusedError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5RevisionConflictError
  );
}

async function withUnkeyedOutcomeReconcile(
  workspaceId: string,
  unkeyed: boolean,
  run: () => Promise<WorkspacePluginsUpdateOutcome>,
): Promise<WorkspacePluginsUpdateOutcome> {
  if (currentW5CommitScope()) return run();
  const owed = unkeyedOutcomeUnknown.get(workspaceId);
  const handedOff = owedReconciles.has(workspaceId);
  let outcome: WorkspacePluginsUpdateOutcome;
  try {
    outcome = await run();
  } catch (error) {
    if (unkeyed && !refusedBeforeWriting(error)) {
      unkeyedFailures += 1;
      unkeyedOutcomeUnknown.set(workspaceId, unkeyedFailures);
      markLayerUnsettled(workspaceId);
      reconcileInBackground(workspaceId, null);
    }
    throw error;
  }
  if (owed !== undefined || handedOff)
    reconcileInBackground(workspaceId, owed ?? null);
  return outcome;
}

async function updatePruneMarketplace(
  workspaceId: string,
  marketplaceId: string,
  fanOutRequestId: string,
): Promise<WorkspacePluginsUpdateOutcome> {
  return runKeyedPluginsChange({
    workspaceId,
    source: 'marketplace_removal',
    idempotencyKey: JSON.stringify([fanOutRequestId, workspaceId]),
    expectedRevision: undefined,
    parameters: () => ({
      workspaceId,
      change: { kind: 'pruneMarketplace', marketplaceId },
    }),
    stage: () => pruneMarketplace(workspaceId, marketplaceId),
  });
}

export async function updateWorkspacePlugins(
  request: WorkspacePluginsUserChangeRequest,
  wire?: W5WireDecisionCall<WorkspacePluginsUpdateOutcome>,
): Promise<WorkspacePluginsUpdateOutcome>;
export async function updateWorkspacePlugins(
  request: WorkspacePluginsPruneRequest,
): Promise<WorkspacePluginsUpdateOutcome>;
export async function updateWorkspacePlugins(
  request: WorkspacePluginsUpdateRequest,
): Promise<WorkspacePluginsUpdateOutcome>;
export async function updateWorkspacePlugins(
  request: WorkspacePluginsUpdateRequest &
    W5BoundaryOptions & { fanOutRequestId?: unknown },
  wire?: W5WireDecisionCall<WorkspacePluginsUpdateOutcome>,
): Promise<WorkspacePluginsUpdateOutcome> {
  const { workspaceId, change, source } = request;
  validateId(workspaceId, 'workspaceId');
  validateChange(change);

  let run: () => Promise<WorkspacePluginsUpdateOutcome>;
  let unkeyed = true;
  if (change.kind === 'pruneMarketplace') {
    const { fanOutRequestId } = request;
    if (fanOutRequestId === undefined) {
      run = (): Promise<WorkspacePluginsUpdateOutcome> =>
        pruneMarketplace(workspaceId, change.marketplaceId);
    } else {
      if (
        typeof fanOutRequestId !== 'string' ||
        fanOutRequestId.length === 0 ||
        source !== 'marketplace_removal'
      )
        throw new WorkspacePluginsRefusedError(
          'invalid-change',
          'Invalid plugins change.',
        );
      unkeyed = false;
      run = (): Promise<WorkspacePluginsUpdateOutcome> =>
        updatePruneMarketplace(
          workspaceId,
          change.marketplaceId,
          fanOutRequestId,
        );
    }
  } else if (
    change.kind === 'replaceMcpServerRefs' ||
    change.kind === 'pruneInstalledItem' ||
    change.kind === 'applyMcpScopeAccounts'
  ) {
    run = (): Promise<WorkspacePluginsUpdateOutcome> =>
      updatePluginsConfig(workspaceId, change, request.validateCurrent);
  } else {
    unkeyed =
      request.idempotencyKey === undefined &&
      request.expectedRevision === undefined;
    run = (): Promise<WorkspacePluginsUpdateOutcome> =>
      runW5DecisionOnlyUnit('core.workspace.plugins.update', () =>
        updateUserChange({ ...request, change }, wire),
      );
  }
  const outcome = await withUnkeyedOutcomeReconcile(workspaceId, unkeyed, run);

  if (SETTINGS_SOURCES.has(source)) {
    await recordWorkspacePluginDefaultsSave(workspaceId);
  }
  return outcome;
}
