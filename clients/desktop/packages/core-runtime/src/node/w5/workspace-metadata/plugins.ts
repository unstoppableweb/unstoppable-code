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
  /**
   * The account main is signed in as (CAN-10590): legacy account refs in the
   * selections are resolved from that account's list. Absent, none are.
   */
  readonly expectedCloudAccountId?: string;
}

export interface W5PluginDefaultsHost extends W5WorkspaceCommandHost<'workspace_settings'> {
  readonly manifest: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readonly storage: Pick<W5WorkspaceCommandStorage, 'manifest'>;
  readonly normalizeSelections: (value: unknown) => unknown;
  /** Absent, legacy account refs are saved as they came (CAN-10590). */
  readonly accountMcpRefs?: W5AccountMcpRefs;
}

/**
 * One manifest decision, with its receipt in the same commit. Main has
 * normalized legacy chats against exactly the preimage it sends. Every
 * stale-file retry rechecks that preimage; a concurrent edit is refused,
 * never applied against defaults those chats did not normalize under.
 * With the caller's account, legacy account refs are resolved from its list
 * under the reservation, before the commit (CAN-10590): the keyed parameters
 * stay the selections as sent, so a same-key retry replays whatever the list
 * answers then.
 */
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

/**
 * Main normalized the project's chats against exactly this manifest
 * (CAN-9912). Every stale-file retry rechecks it; a concurrent edit is
 * refused, never applied against defaults those chats did not normalize
 * under.
 */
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

/**
 * One decision over a manifest's plugin defaults, with its receipt in the
 * same commit: `decide` runs under the manifest's serialization, after the
 * preimage check, and returns the result plus the document to write (null
 * writes nothing).
 */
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
    /** Runs in the commit queue right before the decision is submitted. */
    readonly beforeDecision?: () => void;
    /**
     * Under the reservation, before the commit and its locks; a replay never
     * runs it, a stale-file retry runs it again.
     */
    readonly reservedAdmit?: () => Promise<void>;
  },
  decide: (previous: Extract<ManifestRead, { authority: 'ok' }>) => {
    /** Parsed as the result schema before it is saved. */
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
        // The preimage, like expectedRevision, is an admission precondition,
        // not intent: a same-key retry replays before rechecking either.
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

/** Merge only the selected refs and opt-out delta in one fenced manifest decision. */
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
        // Main's write maps the exclusions' legacy account refs as well, so
        // they keep matching the defaults they turn off.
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
  /**
   * The account main is signed in as (CAN-10590): legacy account refs in the
   * stored defaults are resolved from that account's list before deciding.
   * Absent, such a project is skipped as `unresolvedSelection`.
   */
  readonly expectedCloudAccountId?: string;
  /**
   * Aborted when the caller's connection closes. Main holds its signed-in
   * account fence only while the call is open, so a decision still queued
   * then writes nothing (CAN-9911).
   */
  readonly signal?: AbortSignal;
}

export type W5PluginMcpAccountHost = Omit<
  W5PluginDefaultsHost,
  'decision' | 'normalizeSelections'
> &
  Pick<W5WorkspaceCommandHost<'recommended_connectors'>, 'decision'> & {
    /**
     * Electron main's manifest read (`normalizeWorkspaceConfig`): the
     * canonical owner and the normalized, owned default selections main's
     * in-process add decided on. It maps no legacy account ref: with the
     * caller's account, `accountMcpRefs` does (CAN-10590); an older app
     * resolves the ones it can before it sends (CAN-9911).
     */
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
    /** Absent, legacy account refs stay unresolved (CAN-10590). */
    readonly accountMcpRefs?: W5AccountMcpRefs;
  };

/**
 * Why an add writes nothing, as Electron main's `skipsAddMcpAccount` decides
 * for its in-process host: the project is no longer the organization project
 * read, or (with `onlyIfNoneSelected`) already picks one of the person's
 * accounts of the server or holds a legacy `account:<connectionId>` ref that
 * may be one.
 */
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

/** Electron main's empty defaults (`normalizeDefaultPluginSelections`). */
const EMPTY_DEFAULTS = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
  mcpHttpAuthPreferences: [],
};

/**
 * `addMcpAccount` (CAN-9911): adds one of the person's accounts of a
 * connector to the project's defaults and drops their other accounts of it,
 * with main's three skips (the project changed owner, already picks one of
 * their accounts, or holds an unresolved legacy account ref). Main has
 * normalized the project's chats against the preimage it sends. Only the MCP
 * refs change; every other stored field is kept as it is.
 *
 * With the caller's account (CAN-10590), an unlocked read under the
 * reservation finds stored legacy account refs, and the account's list is
 * read once, outside the commit's locks. The decision then maps the locked
 * read's refs with it, before its skips, and writes the mapped defaults with
 * the account added. Without the list, or with a legacy ref the unlocked
 * read did not see, the add is still skipped as `unresolvedSelection`.
 */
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
        // Main's fence is held only while the call is open: checked in the
        // commit queue, right before the decision is submitted.
        beforeDecision: () => {
          if (request.signal?.aborted)
            throw new CanopyOperationError({
              kind: 'cancelled',
              message: 'The request was cancelled before the project changed.',
              retry: { kind: 'never' },
            });
        },
        // Main's keyed parameters for the same change.
        parameters: { workspaceId, change },
        reservedAdmit: async () => {
          mapper = null;
          if (
            host.accountMcpRefs === undefined ||
            !request.expectedCloudAccountId?.trim()
          )
            return;
          // The decision's own locked read refuses what this one can't read.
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
        // As main's write: the normalized selections and the fills they own.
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
