import {
  CoreWorkspacePluginsUpdateResultSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreWorkspacePluginSelections,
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
import type {
  W5WorkspaceCommandHost,
  W5WorkspaceCommandStorage,
} from './ports';

export interface W5PluginDefaultsSave extends W5BoundaryOptions {
  readonly workspaceId: string;
  readonly defaultPluginSelections: CoreWorkspacePluginSelections;
  readonly pluginDefaultsPreimage: string;
}

export interface W5PluginDefaultsHost extends W5WorkspaceCommandHost<'workspace_settings'> {
  readonly manifest: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readonly storage: Pick<W5WorkspaceCommandStorage, 'manifest'>;
  readonly normalizeSelections: (value: unknown) => unknown;
}

/**
 * One manifest decision, with its receipt in the same commit. Main has
 * normalized legacy chats against exactly the preimage it sends. Every
 * stale-file retry rechecks that preimage; a concurrent edit is refused,
 * never applied against defaults those chats did not normalize under.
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
    return decision(
      {
        ...request,
        source: 'workspace_settings',
        parameters: {
          workspaceId,
          change: { kind: 'setDefaults', defaultPluginSelections: selections },
        },
      },
      ({ document }) => {
        const optOuts = document.recommendedPluginOptOutKeys;
        return {
          result: {
            workspaceId,
            written: true,
            defaultPluginSelections: selections,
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
          document: { ...document, defaultPluginSelections: selections },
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
     * in-process add decided on. Main resolves legacy account refs it can
     * before it sends (CAN-9911).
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
      },
      (previous) => {
        const detail = host.normalizeConfig(previous);
        if (detail.authority !== 'ok')
          throw new CoreGuardedRefusedError(
            'configuration-unavailable',
            'Project configuration is unavailable',
          );
        const { config } = detail;
        const current = config.defaultPluginSelections ?? EMPTY_DEFAULTS;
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
