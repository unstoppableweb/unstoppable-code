import {
  CoreWorkspacePluginsUpdateResultSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreWorkspacePluginSelections,
  type CoreWorkspacePluginsUpdateParams,
  type CoreWorkspacePluginsUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  selectsPersonalMcpAccount,
  withPersonalMcpAccount,
  type McpAccountSelectionRef,
} from '@canopy/protocol/mcp-servers';
import { CanopyOperationError } from '../../../runtime/errors';
import { CoreGuardedRefusedError } from '../../workspace/guarded-wire-errors';
import {
  hasAnyTombstones,
  normalizePluginSelectionTombstones,
} from '../../workspace/plugin-selection-tombstones';
import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import { fingerprintW5File } from '../commit-log/fingerprint';
import { createW5CompositionLocks } from '../composition-operation';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import type {
  WorkspaceManifestRead,
  WorkspaceManifestRepository,
} from '../workspace-manifest-repository';
import {
  hasLegacyAccountMcpRef,
  loadAccountMcpRefMapper,
  withMappedAccountMcpRefs,
  type W5AccountMcpRefMapper,
  type W5AccountMcpRefs,
  type W5WorkspaceCommandHost,
  type W5WorkspaceCommandStorage,
} from './ports';

export interface W5PluginDefaultsSave extends W5BoundaryOptions {
  readonly workspaceId: string;
  readonly defaultPluginSelections: CoreWorkspacePluginSelections;
  readonly pluginDefaultsPreimage: string;
  readonly expectedCloudAccountId?: string;
}

export interface W5PluginDefaultsHost extends W5WorkspaceCommandHost<'workspace_settings'> {
  readonly manifest: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readonly storage: Pick<W5WorkspaceCommandStorage, 'manifest'>;
  readonly normalizeSelections: (value: unknown) => unknown;
  readonly accountMcpRefs?: W5AccountMcpRefs;
}

export function createW5PluginDefaultsCommand(
  host: W5PluginDefaultsHost,
): (
  request: W5PluginDefaultsSave,
) => Promise<CoreWorkspacePluginsUpdateResult> {
  const decision = createW5PluginsDecision<'workspace_settings'>(host);
  return async (request): Promise<CoreWorkspacePluginsUpdateResult> => {
    const { workspaceId } = request;
    host.validateId(workspaceId, 'workspaceId');
    refuseReadOnly(workspaceId);
    const selections = CoreWorkspacePluginSelectionsSchema.parse(
      host.normalizeSelections(request.defaultPluginSelections),
    );
    let written = selections;
    return decision(
      {
        ...request,
        source: 'workspace_settings',
        parameters: {
          workspaceId,
          change: { kind: 'setDefaults', defaultPluginSelections: selections },
        },
        reservedAdmit: async () => {
          const mapper = await loadAccountMcpRefMapper(
            host.accountMcpRefs,
            request.expectedCloudAccountId,
            hasLegacyAccountMcpRef(selections),
          );
          written = CoreWorkspacePluginSelectionsSchema.parse(
            withMappedAccountMcpRefs(selections, mapper),
          );
        },
      },
      ({ document }) => {
        const optOuts = document.recommendedPluginOptOutKeys;
        return {
          result: {
            workspaceId,
            written: true,
            defaultPluginSelections: written,
            recommendedPluginOptOutKeys: Array.isArray(optOuts)
              ? [
                  ...new Set(
                    optOuts
                      .filter(
                        (entry): entry is string => typeof entry === 'string',
                      )
                      .map((entry) => entry.trim())
                      .filter(Boolean),
                  ),
                ].sort()
              : [],
          },
          document: { ...document, defaultPluginSelections: written },
        };
      },
    );
  };
}

function checkPreimage(raw: string, preimage: string): void {
  if (fingerprintW5File(raw) !== preimage)
    throw new CanopyOperationError({
      kind: 'conflict',
      message:
        'The project changed while its chats were being updated. Refresh and try again.',
      details: { reason: 'plugin-defaults-preimage-changed' },
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
}

type ManifestRead = Awaited<ReturnType<WorkspaceManifestRepository['read']>>;

function readable(
  previous: ManifestRead,
  workspaceId: string,
): Extract<ManifestRead, { authority: 'ok' }> {
  if (previous.authority === 'absent')
    throw new CoreGuardedRefusedError(
      'not-found',
      `Project ${workspaceId} not found.`,
    );
  if (previous.authority === 'unreadable')
    throw new CoreGuardedRefusedError(
      'configuration-unavailable',
      'Project configuration is unavailable',
    );
  return previous;
}

function refuseReadOnly(workspaceId: string): void {
  if (workspaceId === 'shared-container-viewer')
    throw new CoreGuardedRefusedError(
      'read-only-scope',
      'Shared-container recipient workspaces are read-only',
    );
}

function createW5PluginsDecision<Source extends string>(
  host: Omit<W5PluginDefaultsHost, 'decision' | 'normalizeSelections'> & {
    readonly decision: W5WorkspaceCommandHost<Source>['decision'];
  },
): (
  request: W5BoundaryOptions & {
    readonly workspaceId: string;
    readonly pluginDefaultsPreimage: string;
    readonly source: Source;
    readonly parameters: unknown;
    readonly beforeDecision?: () => void;
    readonly reservedAdmit?: () => Promise<void>;
  },
  decide: (previous: Extract<ManifestRead, { authority: 'ok' }>) => {
    readonly result: unknown;
    readonly document: Record<string, unknown> | null;
  },
) => Promise<CoreWorkspacePluginsUpdateResult> {
  const run = createW5SingleDecisionOperation(
    host.decision,
    (error) => error instanceof CoreGuardedRefusedError,
  );
  const locks = createW5CompositionLocks(host.paths);
  return (request, decide) => {
    const { workspaceId, expectedRevision } = request;
    const resource = { kind: 'workspace', workspaceId } as const;
    return run(
      {
        operation: 'core.workspace.plugins.update',
        source: request.source,
        idempotencyKey: request.idempotencyKey,
        parameters: () => request.parameters,
        storage: [host.storage.manifest],
        ...(request.reservedAdmit && { reservedAdmit: request.reservedAdmit }),
      },
      () => Promise.resolve(),
      (value) => CoreWorkspacePluginsUpdateResultSchema.parse(value),
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ manifests: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
            beforeDecision: (): void => {
              request.beforeDecision?.();
              options.beforeDecision?.();
            },
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            return host.manifest.serialize(workspaceId, async () => {
              const previous = readable(
                await host.manifest.read(workspaceId),
                workspaceId,
              );
              checkPreimage(previous.raw, request.pluginDefaultsPreimage);
              const decided = decide(previous);
              const result = save(
                CoreWorkspacePluginsUpdateResultSchema.parse(decided.result),
              );
              if (decided.document !== null)
                await host.manifest.replaceDocument(
                  workspaceId,
                  decided.document,
                  previous,
                );
              return result;
            });
          },
        ),
    );
  };
}

type RecommendedChange = Extract<
  CoreWorkspacePluginsUpdateParams['change'],
  { kind: 'selectRecommended' }
>;

export function createW5RecommendedPluginsCommand(
  host: Omit<W5PluginDefaultsHost, 'decision'> &
    Pick<W5WorkspaceCommandHost<'recommended_plugins'>, 'decision'>,
): (
  request: Omit<W5PluginDefaultsSave, 'defaultPluginSelections'> & {
    readonly change: RecommendedChange;
  },
) => Promise<CoreWorkspacePluginsUpdateResult> {
  const decision = createW5PluginsDecision<'recommended_plugins'>(host);
  return (request) => {
    const { workspaceId, change } = request;
    host.validateId(workspaceId, 'workspaceId');
    refuseReadOnly(workspaceId);
    let mapper: W5AccountMcpRefMapper | null = null;
    return decision(
      {
        ...request,
        source: 'recommended_plugins',
        parameters: { workspaceId, change },
        reservedAdmit: async () => {
          if (!host.accountMcpRefs || !request.expectedCloudAccountId) return;
          const manifest = readable(
            await host.manifest.read(workspaceId),
            workspaceId,
          );
          const current = CoreWorkspacePluginSelectionsSchema.parse(
            host.normalizeSelections(manifest.document.defaultPluginSelections),
          );
          mapper = await loadAccountMcpRefMapper(
            host.accountMcpRefs,
            request.expectedCloudAccountId,
            hasLegacyAccountMcpRef(current) ||
              hasLegacyAccountMcpRef(
                normalizePluginSelectionTombstones(
                  manifest.document.disabledGlobalPluginSelections,
                ),
              ),
          );
        },
      },
      ({ document }) => {
        const current = CoreWorkspacePluginSelectionsSchema.parse(
          host.normalizeSelections(document.defaultPluginSelections),
        );
        const selections = withMappedAccountMcpRefs(current, mapper);
        for (const selection of change.selections) {
          if (selection.kind === 'skill') {
            const { sourceId, skillName } = selection;
            if (
              !selections.skillRefs.some(
                (ref) =>
                  ref.sourceId === sourceId && ref.skillName === skillName,
              )
            )
              selections.skillRefs.push({ sourceId, skillName });
          } else {
            const { marketplaceId, pluginName } = selection;
            if (
              !selections.pluginRefs.some(
                (ref) =>
                  ref.marketplaceId === marketplaceId &&
                  ref.pluginName === pluginName,
              )
            )
              selections.pluginRefs.push({ marketplaceId, pluginName });
          }
        }
        selections.collectionIds.sort();
        selections.skillRefs.sort((a, b) =>
          `${a.sourceId}/${a.skillName}`.localeCompare(
            `${b.sourceId}/${b.skillName}`,
          ),
        );
        selections.pluginRefs.sort((a, b) =>
          `${a.marketplaceId}/${a.pluginName}`.localeCompare(
            `${b.marketplaceId}/${b.pluginName}`,
          ),
        );
        const stored = document.recommendedPluginOptOutKeys;
        const keys = new Set<string>(
          Array.isArray(stored)
            ? stored
                .filter((key): key is string => typeof key === 'string')
                .map((key) => key.trim())
                .filter(Boolean)
            : [],
        );
        for (const key of change.optOutKeys) keys.add(key);
        for (const key of change.clearOptOutKeys) keys.delete(key);
        const recommendedPluginOptOutKeys = [...keys].sort();
        const defaultPluginSelections = { ...EMPTY_DEFAULTS, ...selections };
        const next = { ...document, defaultPluginSelections };
        const exclusions = normalizePluginSelectionTombstones(
          document.disabledGlobalPluginSelections,
        );
        if (
          exclusions &&
          mapper !== null &&
          hasLegacyAccountMcpRef(exclusions)
        ) {
          const mapped = withMappedAccountMcpRefs(exclusions, mapper);
          if (mapped.mcpServerRefs?.length === 0) delete mapped.mcpServerRefs;
          if (hasAnyTombstones(mapped))
            Object.assign(next, { disabledGlobalPluginSelections: mapped });
          else Reflect.deleteProperty(next, 'disabledGlobalPluginSelections');
        }
        if (keys.size) Object.assign(next, { recommendedPluginOptOutKeys });
        else Reflect.deleteProperty(next, 'recommendedPluginOptOutKeys');
        return {
          document: next,
          result: {
            workspaceId,
            written: true,
            defaultPluginSelections,
            recommendedPluginOptOutKeys,
          },
        };
      },
    );
  };
}

export interface W5PluginMcpAccountAdd extends W5BoundaryOptions {
  readonly workspaceId: string;
  readonly ref: { readonly serverId: string; readonly configId: string };
  readonly replaceConfigIds: readonly string[];
  readonly onlyIfNoneSelected: boolean;
  readonly expectedOwner?: {
    readonly organizationId: string;
    readonly projectId?: string;
  };
  readonly pluginDefaultsPreimage: string;
  readonly expectedCloudAccountId?: string;
  readonly signal?: AbortSignal;
}

export type W5PluginMcpAccountHost = Omit<
  W5PluginDefaultsHost,
  'decision' | 'normalizeSelections'
> &
  Pick<W5WorkspaceCommandHost<'recommended_connectors'>, 'decision'> & {
    readonly normalizeConfig: (manifest: WorkspaceManifestRead) => {
      readonly authority: string;
      readonly config: {
        readonly owner?: unknown;
        readonly defaultPluginSelections?: {
          readonly mcpServerRefs?: readonly McpAccountSelectionRef[];
        };
        readonly mcpScopeFills?: unknown;
      };
    };
    readonly accountMcpRefs?: W5AccountMcpRefs;
  };

function mcpAccountAddSkip(
  selections: { readonly mcpServerRefs?: readonly McpAccountSelectionRef[] },
  owner: unknown,
  change: Pick<
    W5PluginMcpAccountAdd,
    'ref' | 'onlyIfNoneSelected' | 'expectedOwner'
  >,
): 'alreadySelected' | 'ownerChanged' | 'unresolvedSelection' | null {
  const expected = change.expectedOwner;
  const bound =
    typeof owner === 'object' && owner !== null
      ? (owner as Record<string, unknown>)
      : {};
  if (
    expected !== undefined &&
    (bound.type !== 'organization' ||
      typeof bound.organizationId !== 'string' ||
      bound.organizationId.toLowerCase() !==
        expected.organizationId.toLowerCase() ||
      bound.projectId !== expected.projectId)
  )
    return 'ownerChanged';
  if (!change.onlyIfNoneSelected) return null;
  if (selectsPersonalMcpAccount(selections, change.ref.serverId))
    return 'alreadySelected';
  return (selections.mcpServerRefs ?? []).some(
    (ref) => ref.owner === undefined && ref.serverId.startsWith('account:'),
  )
    ? 'unresolvedSelection'
    : null;
}

const EMPTY_DEFAULTS = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
  mcpHttpAuthPreferences: [],
};

export function createW5PluginMcpAccountCommand(
  host: W5PluginMcpAccountHost,
): (
  request: W5PluginMcpAccountAdd,
) => Promise<CoreWorkspacePluginsUpdateResult> {
  const decision = createW5PluginsDecision<'recommended_connectors'>(host);
  return (request) => {
    const { workspaceId } = request;
    host.validateId(workspaceId, 'workspaceId');
    refuseReadOnly(workspaceId);
    const change = {
      kind: 'addMcpAccount' as const,
      ref: { serverId: request.ref.serverId, configId: request.ref.configId },
      replaceConfigIds: [...request.replaceConfigIds],
      onlyIfNoneSelected: request.onlyIfNoneSelected,
      ...(request.expectedOwner !== undefined && {
        expectedOwner: {
          organizationId: request.expectedOwner.organizationId,
          projectId: request.expectedOwner.projectId,
        },
      }),
    };
    let mapper: W5AccountMcpRefMapper | null = null;
    return decision(
      {
        workspaceId,
        ...(request.expectedRevision !== undefined && {
          expectedRevision: request.expectedRevision,
        }),
        ...(request.idempotencyKey !== undefined && {
          idempotencyKey: request.idempotencyKey,
        }),
        pluginDefaultsPreimage: request.pluginDefaultsPreimage,
        source: 'recommended_connectors',
        beforeDecision: () => {
          if (request.signal?.aborted)
            throw new CanopyOperationError({
              kind: 'cancelled',
              message: 'The request was cancelled before the project changed.',
              retry: { kind: 'never' },
            });
        },
        parameters: { workspaceId, change },
        reservedAdmit: async () => {
          mapper = null;
          if (
            host.accountMcpRefs === undefined ||
            !request.expectedCloudAccountId?.trim()
          )
            return;
          const involved = await host.manifest.read(workspaceId).then(
            (unlocked) => {
              if (unlocked.authority !== 'ok') return false;
              const detail = host.normalizeConfig(unlocked);
              return (
                detail.authority === 'ok' &&
                hasLegacyAccountMcpRef(detail.config.defaultPluginSelections)
              );
            },
            () => false,
          );
          mapper = await loadAccountMcpRefMapper(
            host.accountMcpRefs,
            request.expectedCloudAccountId,
            involved,
          );
        },
      },
      (previous) => {
        const detail = host.normalizeConfig(previous);
        if (detail.authority !== 'ok')
          throw new CoreGuardedRefusedError(
            'configuration-unavailable',
            'Project configuration is unavailable',
          );
        const { config } = detail;
        const stored = config.defaultPluginSelections ?? EMPTY_DEFAULTS;
        const current = withMappedAccountMcpRefs(stored, mapper);
        const skipped = mcpAccountAddSkip(current, config.owner, change);
        if (skipped !== null)
          return {
            result: { workspaceId, written: false, skipped },
            document: null,
          };
        const next = withPersonalMcpAccount(
          current,
          change.ref,
          change.replaceConfigIds,
        );
        if (next === current)
          return { result: { workspaceId, written: false }, document: null };
        const rest = { ...previous.document };
        delete rest.mcpScopeFills;
        return {
          result: { workspaceId, written: true },
          document: {
            ...rest,
            defaultPluginSelections: next,
            ...(config.mcpScopeFills !== undefined && {
              mcpScopeFills: config.mcpScopeFills,
            }),
          },
        };
      },
    );
  };
}
