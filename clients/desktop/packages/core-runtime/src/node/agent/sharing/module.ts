import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isValidSharedAgentModelId,
  serializeSharedAgentForHash,
  validateSharedAgentDocument,
} from '@canopy/protocol/agents';
import {
  CORE_AGENT_SHARING_GRANTS,
  CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_SHARING_QUERY_DEFINITIONS,
  CORE_AGENT_SHARING_SCHEMA_REVISIONS,
  CORE_AGENT_SHARING_STREAM_DEFINITIONS,
  CoreAgentSharingCloudDetailSchema,
  CoreAgentSharingCloudPublishPublicShareResponseSchema,
  SHARED_AGENT_READER_VERSION,
  SHARED_AGENT_READER_VERSION_HEADER,
  type CoreAgentSharingCloudDetail,
  type CoreAgentSharingPinnedPluginRef,
  CoreAgentSharingListResultSchema,
  type CanopyCallerDescriptor,
  type CoreAgentShareOwner,
  type CoreAgentSharingCreateParams,
  type CoreAgentSharingDetail,
  type CoreAgentSharingDocument,
  type CoreAgentSharingListParams,
  type CoreAgentSharingListResult,
  type CoreAgentSharingLocalDefinition,
  type CoreAgentSharingPackageCommitResult,
  type CoreAgentSharingShareDetailResult,
  type CoreAgentSharingUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import {
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
} from '@canopy/protocol/plugins';
import { CanopyOperationError } from '../../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../../runtime/types';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import type { AgentDefinitionsStore } from '../definitions/store';
import {
  createAgentSharingHostBridge,
  unpinnedPluginRef,
  type AgentSharingHostBridge,
  type AgentSharingHostPort,
} from './host-bridge';
import {
  AgentSharingHostError,
  AgentSharingOperationError,
  classifyAgentShareFailure,
  toAgentSharingOperationError,
  withAgentShareStage,
} from './share-errors';

const AGENTS_CAPABILITY = 'agents-crud-v1';
const SAFE_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;
const DEFAULT_ANALYSIS_TTL_MS = 10 * 60_000;
const PACKAGE_API_PREFIX = '/api/v1';

/** Every `core.agentSharing.*` operation served by the module. */
export const CORE_AGENT_SHARING_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_AGENT_SHARING_QUERY_DEFINITIONS),
  ...Object.keys(CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_AGENT_SHARING_STREAM_DEFINITIONS),
];

/** Grants held by non-window desktop callers for Agent sharing + host bridge. */
export const CORE_AGENT_SHARING_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [
  CORE_AGENT_SHARING_GRANTS.read,
  CORE_AGENT_SHARING_GRANTS.write,
  CORE_AGENT_SHARING_GRANTS.host,
];

export interface CoreAgentSharingModuleOptions {
  /** Single shared `AgentDefinitionsStore` owning `<dataRoot>/agent-models.json`. */
  readonly store: AgentDefinitionsStore;
  /** Cloud API namespace segment (e.g. `desktop-app` -> `/api/v1/desktop-app/agents`). */
  readonly apiNamespace?: string;
  /** Brand internal name kept for compatibility with daemon composition options. */
  readonly brandInternalName?: string;
  /** User-facing cloud display name for structured share failure copy. */
  readonly cloudDisplayName?: string;
  /** Optional direct host port (used in tests when no hostRequests stream is attached). */
  readonly hostPort?: AgentSharingHostPort;
  /** Timeout for individual host requests in ms. */
  readonly hostRequestTimeoutMs?: number;
  /** TTL for cached package analysis handles in ms. */
  readonly analysisTtlMs?: number;
}

type SharingQueries = typeof CORE_AGENT_SHARING_QUERY_DEFINITIONS;
type SharingInstructions = typeof CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS;
type SharingStreams = typeof CORE_AGENT_SHARING_STREAM_DEFINITIONS;

/** The module's typed handlers, for an in-process dispatcher over them. */
export interface CoreAgentSharingHandlers {
  readonly queries: CanopyDispatcherHandlerMap<SharingQueries>;
  readonly instructions: CanopyDispatcherInstructionHandlerMap<SharingInstructions>;
  readonly streams: CanopyDispatcherStreamHandlerMap<SharingStreams>;
}

export interface CoreAgentSharingModuleResult {
  readonly module: RuntimeModule;
  /** The same handlers as `module`, typed for `createCanopyDispatcher`. */
  readonly handlers: CoreAgentSharingHandlers;
  readonly store: AgentDefinitionsStore;
  readonly hostBridge: AgentSharingHostBridge;
}

function assertSafeId(value: string, label: string): void {
  if (
    !value ||
    value.length > 256 ||
    !SAFE_ID_PATTERN.test(value) ||
    value === '.' ||
    value === '..'
  ) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.agentSharing.invalidRequest',
      message: `Invalid ${label}`,
      retry: { kind: 'never' },
    });
  }
}

function assertAgentModelId(value: string, label: string): void {
  assertSafeId(value, label);
  if (!isValidSharedAgentModelId(value)) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.agentSharing.invalidRequest',
      message: `Invalid ${label}`,
      retry: { kind: 'never' },
    });
  }
}

function sharedAgentQuery(
  params: Pick<
    CoreAgentSharingListParams,
    'limit' | 'cursor' | 'query' | 'createdBy'
  >,
): URLSearchParams {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.query) query.set('q', params.query);
  if (params.createdBy) query.set('createdBy', params.createdBy);
  return query;
}

function packageHeaders(version: number): Record<string, string> {
  return {
    [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
    // CAN-10044: ask for plugin pins; the host bridge drops this for a host
    // that doesn't read them.
    [SHARED_AGENT_READER_VERSION_HEADER]: String(SHARED_AGENT_READER_VERSION),
  };
}

function legacyPackageVersionRequired(error: unknown): number | null {
  if (!(error instanceof AgentSharingHostError)) return null;
  const { detail } = error;
  if (
    detail.kind !== 'cloud' ||
    detail.cloudCode !== 'http-error' ||
    detail.status !== 426 ||
    detail.serverCode !== 'pipeline_package_client_upgrade_required'
  ) {
    return null;
  }
  const required = detail.requiredPackageVersion;
  return typeof required === 'number' &&
    Number.isInteger(required) &&
    required >= 1 &&
    required < PIPELINE_PACKAGE_CLIENT_VERSION
    ? required
    : null;
}

async function withPackageVersionNegotiation<T>(
  request: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
  try {
    return await request(packageHeaders(PIPELINE_PACKAGE_CLIENT_VERSION));
  } catch (error) {
    const required = legacyPackageVersionRequired(error);
    if (required === null) throw error;
    return request(packageHeaders(required));
  }
}

function parseCloudDetailResponse(raw: unknown): CoreAgentSharingCloudDetail {
  const parsed = CoreAgentSharingCloudDetailSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CanopyOperationError({
      kind: 'internal',
      message: 'Cloud returned an invalid shared Agent detail payload.',
      retry: { kind: 'never' },
    });
  }
  return parsed.data;
}

/**
 * CAN-10044 rule G3: a shared Agent as every caller receives it, without
 * plugin pins. When a pin was removed, its hash is the projection's own, the
 * hash the Cloud serves a reader that doesn't read pins, so every hash a
 * caller compares names what it was shown.
 */
function unpinnedDetail(
  detail: CoreAgentSharingCloudDetail,
): CoreAgentSharingDetail {
  const pinned = detail.agent.plugins.some(
    (ref) =>
      (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
      ref.revision !== undefined,
  );
  const agent: CoreAgentSharingDocument = {
    ...detail.agent,
    plugins: detail.agent.plugins.map(unpinnedPluginRef),
  };
  if (!pinned) return { ...detail, agent };
  return {
    ...detail,
    agent,
    contentHash: createHash('sha256')
      .update(serializeSharedAgentForHash(agent))
      .digest('hex'),
  };
}

function parseDetailResponse(raw: unknown): CoreAgentSharingDetail {
  return unpinnedDetail(parseCloudDetailResponse(raw));
}

function parseListResponse(raw: unknown): CoreAgentSharingListResult {
  const parsed = CoreAgentSharingListResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CanopyOperationError({
      kind: 'internal',
      message: 'Cloud returned an invalid shared Agents list payload.',
      retry: { kind: 'never' },
    });
  }
  return parsed.data;
}

export function createCoreAgentSharingModule(
  options: CoreAgentSharingModuleOptions,
): CoreAgentSharingModuleResult {
  const apiNamespace = options.apiNamespace ?? 'desktop-app';
  const apiPrefix = `/api/v1/${apiNamespace}`;
  let cloudDisplayName = options.cloudDisplayName ?? 'Cloud';
  const analysisTtlMs = options.analysisTtlMs ?? DEFAULT_ANALYSIS_TTL_MS;

  const store = options.store;
  const hostBridge = createAgentSharingHostBridge({
    ...(options.hostPort ? { fallbackHostPort: options.hostPort } : {}),
    ...(options.hostRequestTimeoutMs !== undefined
      ? { timeoutMs: options.hostRequestTimeoutMs }
      : {}),
  });
  const host = hostBridge.port;

  interface CachedAnalysis {
    readonly analysisId: string;
    readonly agentModelId: string;
    readonly expiresAtMs: number;
  }
  const activeAnalyses = new Map<string, CachedAnalysis>();

  const PENDING_PACKAGE_IMPORT_TTL_MS = 5 * 60_000;

  interface PendingPackageImport {
    readonly agentId: string;
    readonly existingBeforeImport: CoreAgentSharingLocalDefinition | null;
    readonly resourceContextEnabled: boolean;
    readonly expectedSubscriberClientInstanceId: string | null;
    /**
     * Applies only once the host install has settled: while it runs (up to
     * the bridge's package transfer deadline) the token is never pruned.
     */
    expiresAtMs: number;
    hostInstallActive: boolean;
    rollbackContentHash: string;
    expectedImportedContentHash: string | undefined;
    finalizedAgent: CoreAgentSharingLocalDefinition | undefined;
    rolledBack: boolean;
    rollbackInFlight: Promise<void> | undefined;
  }
  const pendingPackageImports = new Map<string, PendingPackageImport>();

  function pruneExpiredPendingImports(): void {
    const now = Date.now();
    for (const [token, entry] of pendingPackageImports.entries()) {
      if (!entry.hostInstallActive && entry.expiresAtMs <= now) {
        pendingPackageImports.delete(token);
      }
    }
  }

  async function runPendingImportRollback(
    pending: PendingPackageImport,
  ): Promise<void> {
    if (pending.rolledBack) {
      return;
    }
    if (pending.rollbackInFlight) {
      await pending.rollbackInFlight;
      return;
    }
    const task = (async (): Promise<void> => {
      await store.rollbackPackagedImport({
        agentId: pending.agentId,
        existingBeforeImport: pending.existingBeforeImport,
        rollbackContentHash: pending.rollbackContentHash,
        ...(pending.expectedImportedContentHash !== undefined
          ? {
              expectedImportedContentHash: pending.expectedImportedContentHash,
            }
          : {}),
        resourceContextEnabled: pending.resourceContextEnabled,
      });
      pending.rolledBack = true;
    })();
    pending.rollbackInFlight = task;
    try {
      await task;
    } finally {
      if (pending.rollbackInFlight === task) {
        pending.rollbackInFlight = undefined;
      }
    }
  }

  function pruneExpiredAnalyses(): void {
    const now = Date.now();
    for (const [analysisId, entry] of Array.from(activeAnalyses.entries())) {
      if (entry.expiresAtMs <= now) {
        activeAnalyses.delete(analysisId);
      }
    }
  }

  async function fetchSharedAgent(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingDetail> {
    return unpinnedDetail(await fetchPinnedSharedAgent(agentId, signal));
  }

  /** The shared Agent with its plugin pins, for an install only (CAN-10044). */
  async function fetchPinnedSharedAgent(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingCloudDetail> {
    const state = await host.getContextState(signal);
    const raw = await withPackageVersionNegotiation((headers) =>
      host.cloudHttpJson(
        {
          method: 'GET',
          path: `${apiPrefix}/agents/${encodeURIComponent(agentId)}`,
          headers,
        },
        signal,
      ),
    );
    const detail = parseCloudDetailResponse(raw);
    if (state.enabled) {
      await host.assertContextOwner(detail.owner, signal);
      if (state.snapshot !== undefined) {
        await host.assertContextSnapshot(state.snapshot, signal);
      }
    }
    return detail;
  }

  async function authorizedAgentSource(
    id: string,
    owner: CoreAgentShareOwner | null,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingLocalDefinition> {
    const agent = await store.get(id, { resourceContextEnabled: true });
    const remoteId = agent?.importedFromRemoteId ?? agent?.remoteId;
    await host.assertStoredAgentContext(
      {
        localId: id,
        ...(remoteId !== undefined ? { remoteId } : {}),
      },
      signal,
    );
    if (!agent) throw new Error('Agent not found');
    await host.assertShareOrigin(
      { localId: id, destinationOwner: owner },
      signal,
    );
    return agent;
  }

  async function authorizedAgentDocument(
    source: CoreAgentSharingLocalDefinition,
    document: CoreAgentSharingDocument,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingCloudDetail['agent']> {
    let plugins: CoreAgentSharingPinnedPluginRef[] = document.plugins.map(
      normalizeShareablePluginRef,
    );
    let selections = store.normalizePluginSelections({
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
    });
    if (plugins.length > 0) {
      const resolved = await host.resolvePluginRefs(
        {
          refs: plugins,
          baseModel: source.baseModel,
          installMissing: false,
          pinRevisions: true,
        },
        signal,
      );
      if (resolved.unmatchedRefs.length > 0) {
        throw new Error('Agent plugins do not match stored source');
      }
      selections = store.normalizePluginSelections(resolved.selections);
      plugins = pinnedPlugins(plugins, resolved.revisions);
    }
    const stored = store.normalizePluginSelections(source.pluginSelections);
    if (
      stored.collectionIds.length > 0 ||
      (stored.mcpServerRefs?.length ?? 0) > 0 ||
      (stored.mcpHttpAuthPreferences?.length ?? 0) > 0 ||
      !isDeepStrictEqual(stored.skillRefs, selections.skillRefs) ||
      !isDeepStrictEqual(stored.pluginRefs, selections.pluginRefs)
    ) {
      throw new Error('Agent plugins do not match stored source');
    }
    return {
      version: 1,
      id: source.id,
      name: source.name,
      baseModel: source.baseModel,
      instructions: source.instructions,
      plugins,
    };
  }

  /**
   * CAN-10044 rule R8: each plugin named at the commit the host reports its
   * copy was reviewed at. The pinned normalizer refuses a pin anywhere but on
   * a GitHub marketplace's plugin.
   */
  function pinnedPlugins(
    plugins: readonly CoreAgentSharingPinnedPluginRef[],
    revisions: Readonly<Record<string, string>> | undefined,
  ): CoreAgentSharingPinnedPluginRef[] {
    if (revisions === undefined) return [...plugins];
    return plugins.map((ref) => {
      const key = getShareablePluginRefKey(ref);
      const revision = Object.prototype.hasOwnProperty.call(revisions, key)
        ? revisions[key]
        : undefined;
      if (
        revision === undefined ||
        (ref.type !== 'plugin' && ref.type !== 'claude_plugin')
      )
        return ref;
      return normalizePinnedShareablePluginRef({ ...ref, revision });
    });
  }

  async function runShareCreate(
    params: CoreAgentSharingCreateParams,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingShareDetailResult> {
    let writeSent = false;
    try {
      await withAgentShareStage('access', () =>
        host.assertCapability(AGENTS_CAPABILITY, signal),
      );
      let agent: CoreAgentSharingCloudDetail['agent'] = params.agent;
      const state = await host.getContextState(signal);
      if (state.cloudDisplayName) {
        cloudDisplayName = state.cloudDisplayName;
      }
      if (state.enabled) {
        const owner = await host.assertShareDestination(
          {
            ...(params.shareScope !== undefined
              ? { shareScope: params.shareScope }
              : {}),
            ...(params.teamId !== undefined ? { teamId: params.teamId } : {}),
            ...(params.organizationId !== undefined
              ? { organizationId: params.organizationId }
              : {}),
          },
          signal,
        );
        const source = await authorizedAgentSource(
          params.agent.id,
          owner,
          signal,
        );
        agent = await authorizedAgentDocument(source, params.agent, signal);
      }
      writeSent = true;
      const raw = await host.cloudHttpJson(
        {
          method: 'POST',
          path: `${apiPrefix}/agents`,
          bodyJson: JSON.stringify({
            agent,
            ...(params.shareScope ? { shareScope: params.shareScope } : {}),
            ...(params.shareScope === 'team' && params.teamId
              ? { teamId: params.teamId }
              : {}),
            ...(params.shareScope === 'organization' && params.organizationId
              ? { organizationId: params.organizationId }
              : {}),
            ...(params.capabilityPackage !== undefined
              ? { capabilityPackage: params.capabilityPackage }
              : {}),
            ...(params.committedPackageUploadId !== undefined
              ? { committedPackageUploadId: params.committedPackageUploadId }
              : {}),
          }),
        },
        signal,
      );
      const detail = parseDetailResponse(raw);
      await host.recordInstall({ detail, localId: detail.agent.id }, signal);
      await store.writeRemoteMetadata({
        id: detail.agent.id,
        remoteId: detail.id,
        remoteAccountId: detail.createdBy.id,
        remoteContentHash: detail.contentHash,
      });
      return { ok: true, value: detail };
    } catch (error) {
      return {
        ok: false,
        failure: classifyAgentShareFailure(error, 'publish', {
          writeSent,
          cloudDisplayName,
        }),
      };
    }
  }

  async function runShareUpdate(
    params: CoreAgentSharingUpdateParams,
    signal?: AbortSignal,
  ): Promise<CoreAgentSharingShareDetailResult> {
    assertSafeId(params.agentId, 'shared agent id');
    let writeSent = false;
    try {
      await withAgentShareStage('access', () =>
        host.assertCapability(AGENTS_CAPABILITY, signal),
      );
      let agent: CoreAgentSharingCloudDetail['agent'] = params.agent;
      const state = await host.getContextState(signal);
      if (state.cloudDisplayName) {
        cloudDisplayName = state.cloudDisplayName;
      }
      if (state.enabled) {
        const current = await fetchSharedAgent(params.agentId, signal);
        const owner = params.shareScope
          ? await host.assertShareDestination(
              {
                shareScope: params.shareScope,
                ...(params.teamId !== undefined
                  ? { teamId: params.teamId }
                  : {}),
                ...(params.organizationId !== undefined
                  ? { organizationId: params.organizationId }
                  : {}),
              },
              signal,
            )
          : current.owner;
        const source = await authorizedAgentSource(
          params.agent.id,
          owner,
          signal,
        );
        if (params.shareScope) {
          await host.assertOwnerDestination(
            { sourceOwner: current.owner, destinationOwner: owner },
            signal,
          );
        }
        agent = await authorizedAgentDocument(source, params.agent, signal);
      }
      writeSent = true;
      const raw = await host.cloudHttpJson(
        {
          method: 'PUT',
          path: `${apiPrefix}/agents/${encodeURIComponent(params.agentId)}`,
          bodyJson: JSON.stringify({
            agent,
            ...(params.expectedContentHash
              ? { expectedContentHash: params.expectedContentHash }
              : {}),
            ...(params.shareScope ? { shareScope: params.shareScope } : {}),
            ...(params.shareScope === 'team' && params.teamId
              ? { teamId: params.teamId }
              : {}),
            ...(params.shareScope === 'organization' && params.organizationId
              ? { organizationId: params.organizationId }
              : {}),
            ...(params.capabilityPackage !== undefined
              ? { capabilityPackage: params.capabilityPackage }
              : {}),
            ...(params.committedPackageUploadId !== undefined
              ? { committedPackageUploadId: params.committedPackageUploadId }
              : {}),
            ...(params.revokePublicShare
              ? { revokePublicShare: params.revokePublicShare }
              : {}),
          }),
        },
        signal,
      );
      const detail = parseDetailResponse(raw);
      await host.recordInstall({ detail, localId: detail.agent.id }, signal);
      await store.writeRemoteMetadata({
        id: detail.agent.id,
        remoteId: detail.id,
        remoteAccountId: detail.createdBy.id,
        remoteContentHash: detail.contentHash,
      });
      return { ok: true, value: detail };
    } catch (error) {
      return {
        ok: false,
        failure: classifyAgentShareFailure(error, 'publish', {
          writeSent,
          cloudDisplayName,
        }),
      };
    }
  }

  const handlers: CoreAgentSharingHandlers = {
    queries: {
      'core.agentSharing.list': async (params, context) => {
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const state = await host.getContextState(context.signal);
          if (state.enabled) {
            return await host.listLanes(params, context.signal);
          }
          const query = sharedAgentQuery(params);
          const suffix = query.size > 0 ? `?${query.toString()}` : '';
          const raw = await host.cloudHttpJson(
            { method: 'GET', path: `${apiPrefix}/agents${suffix}` },
            context.signal,
          );
          return parseListResponse(raw);
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.get': async (params, context) => {
        assertSafeId(params.agentId, 'shared agent id');
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const agent = await fetchSharedAgent(params.agentId, context.signal);
          return { agent };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
    },
    instructions: {
      'core.agentSharing.create': (params, context) =>
        runShareCreate(params, context.signal),
      'core.agentSharing.update': (params, context) =>
        runShareUpdate(params, context.signal),
      'core.agentSharing.delete': async (params, context) => {
        assertSafeId(params.agentId, 'shared agent id');
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const state = await host.getContextState(context.signal);
          if (state.enabled) {
            await fetchSharedAgent(params.agentId, context.signal);
          }
          await host.cloudHttpNoContent(
            {
              method: 'DELETE',
              path: `${apiPrefix}/agents/${encodeURIComponent(params.agentId)}`,
            },
            context.signal,
          );
          const clearedCount = await store.clearRemoteMetadataByRemoteId(
            params.agentId,
          );
          return { clearedCount };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.publicShare.publish': async (params, context) => {
        assertSafeId(params.agentId, 'shared agent id');
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const state = await host.getContextState(context.signal);
          if (state.enabled) {
            await fetchSharedAgent(params.agentId, context.signal);
          }
          const raw = await host.cloudHttpJson(
            {
              method: 'POST',
              path: `${apiPrefix}/agents/${encodeURIComponent(params.agentId)}/public-share`,
            },
            context.signal,
          );
          const parsed =
            CoreAgentSharingCloudPublishPublicShareResponseSchema.safeParse(
              raw,
            );
          if (!parsed.success) {
            throw new CanopyOperationError({
              kind: 'internal',
              message: 'Cloud returned an invalid public share payload.',
              retry: { kind: 'never' },
            });
          }
          return { publicShare: parsed.data.publicShare };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.publicShare.revoke': async (params, context) => {
        assertSafeId(params.agentId, 'shared agent id');
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const state = await host.getContextState(context.signal);
          if (state.enabled) {
            await fetchSharedAgent(params.agentId, context.signal);
          }
          await host.cloudHttpNoContent(
            {
              method: 'DELETE',
              path: `${apiPrefix}/agents/${encodeURIComponent(params.agentId)}/public-share`,
            },
            context.signal,
          );
          return { revoked: true as const };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.import': async (params, context) => {
        assertSafeId(params.agentId, 'shared agent id');
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          if (
            params.reviewedAgent &&
            params.reviewedAgent.id !== params.agentId
          ) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              code: 'core.agentSharing.invalidRequest',
              message: 'Reviewed Agent does not match the requested Agent',
              retry: { kind: 'never' },
            });
          }
          const state = await host.getContextState(context.signal);
          let detail = params.reviewedAgent;
          // CAN-10044: the refs to install, pinned when the Cloud served pins.
          let installRefs: CoreAgentSharingPinnedPluginRef[] | undefined;
          if (!detail || state.enabled) {
            const pinned = await fetchPinnedSharedAgent(
              params.agentId,
              context.signal,
            );
            const current = unpinnedDetail(pinned);
            installRefs = pinned.agent.plugins;
            if (
              detail &&
              (detail.contentHash !== current.contentHash ||
                detail.package?.digest !== current.package?.digest)
            ) {
              throw new CanopyOperationError({
                kind: 'conflict',
                code: 'core.agentSharing.conflict',
                message:
                  'The shared Agent changed. Refresh and review it before importing.',
                retry: { kind: 'never' },
              });
            }
            detail = current;
          }
          if (state.enabled && state.snapshot !== undefined) {
            await host.assertContextSnapshot(state.snapshot, context.signal);
          }
          const validation = validateSharedAgentDocument(detail.agent);
          if (!validation.ok) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              code: 'core.agentSharing.invalidRequest',
              message: validation.error,
              retry: { kind: 'never' },
            });
          }
          const installMissing = params.installMissing === true;
          await host.assertBaseModel(detail.agent.baseModel, context.signal);
          // Before resolvePluginRefs, which installs: a refused device MCP
          // read then leaves nothing installed (CAN-10595).
          const mcpServerRefs =
            installMissing && detail.package
              ? await host.resolvePackageMcpRefs(detail.package, context.signal)
              : undefined;
          const resolved = await host.resolvePluginRefs(
            {
              refs: installRefs ?? detail.agent.plugins,
              baseModel: detail.agent.baseModel,
              installMissing,
              forImport: true,
            },
            context.signal,
          );
          if (installMissing && resolved.unmatchedRefs.length > 0) {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.agentSharing.unavailable',
              message: `Shared Agent references unavailable skill or plugin "${resolved.unmatchedRefs[0]}". Check the source and try again.`,
              retry: { kind: 'never' },
            });
          }
          const pluginSelections = {
            ...resolved.selections,
            ...(mcpServerRefs !== undefined ? { mcpServerRefs } : {}),
          };
          const packageSummary =
            installMissing && detail.package ? detail.package : undefined;
          const downloadRaw = packageSummary
            ? await withPackageVersionNegotiation((headers) => {
                const query = new URLSearchParams({
                  expectedPackageDigest: packageSummary.digest,
                });
                return host.cloudHttpJson(
                  {
                    method: 'GET',
                    path: `${PACKAGE_API_PREFIX}/agents/${encodeURIComponent(detail.id)}/package?${query.toString()}`,
                    headers,
                  },
                  context.signal,
                );
              })
            : undefined;
          if (state.enabled && state.snapshot !== undefined) {
            await host.assertContextSnapshot(state.snapshot, context.signal);
          }
          const outcome = await store.importShared({
            detail,
            pluginSelections,
            resourceContextEnabled: state.enabled,
            authoredByCurrentAccount: () =>
              Promise.resolve(
                state.accountId !== undefined &&
                  detail.createdBy.id === state.accountId,
              ),
            onRecordInstall: (localId) =>
              host.recordInstall({ detail, localId }, context.signal, {
                lockHeld: true,
              }),
          });
          let finalAgent = outcome.agent;
          if (packageSummary && downloadRaw !== undefined) {
            pruneExpiredPendingImports();
            const importToken = randomUUID();
            const pending: PendingPackageImport = {
              agentId: outcome.finalId,
              existingBeforeImport: outcome.existingBeforeImport,
              resourceContextEnabled: state.enabled,
              expectedSubscriberClientInstanceId:
                hostBridge.subscriberClientInstanceId(),
              expiresAtMs: Date.now() + PENDING_PACKAGE_IMPORT_TTL_MS,
              hostInstallActive: true,
              rollbackContentHash: finalAgent.contentHash ?? '',
              expectedImportedContentHash: finalAgent.importedContentHash,
              finalizedAgent: undefined,
              rolledBack: false,
              rollbackInFlight: undefined,
            };
            pendingPackageImports.set(importToken, pending);
            let retainTokenForHostSettlement = false;
            try {
              const installed = await host.installPackage(
                {
                  importToken,
                  ownerLocalId: outcome.finalId,
                  originExternalId: detail.id,
                  packageRef: {
                    version: packageSummary.version,
                    digest: packageSummary.digest,
                  },
                  downloadJson: JSON.stringify(downloadRaw),
                },
                context.signal,
              );
              if (pending.finalizedAgent) {
                finalAgent = pending.finalizedAgent;
              } else if (installed.installedSkillNames.length > 0) {
                // Every host port must finalize through
                // `core.agentSharing.package.finalizeImport` inside its own
                // install rollback boundary, so a finalization failure also
                // removes the host's skills and receipts. Finalizing here,
                // after the host committed, could not undo them: fail closed
                // and roll back the store import instead.
                throw new CanopyOperationError({
                  kind: 'internal',
                  code: 'core.agentSharing.unavailable',
                  message:
                    'The desktop host installed the Agent package without finalizing the import.',
                  retry: { kind: 'never' },
                });
              }
            } catch (installError) {
              const hostSettledWithFailure =
                installError instanceof AgentSharingHostError;
              if (
                pending.finalizedAgent !== undefined &&
                !hostSettledWithFailure
              ) {
                // Finalization already committed `agent-models.json` while
                // Electron is still persisting (or just finished persisting)
                // the package receipt. Preserve the finalized Agent and keep
                // `importToken` alive until TTL so a failing receipt write on
                // the host can still invoke `package.rollbackImport`.
                retainTokenForHostSettlement = true;
              } else if (!pending.rolledBack) {
                try {
                  await runPendingImportRollback(pending);
                } catch {
                  // Retain the token until TTL so a subsequent rollback retry
                  // can still recover after a transient store failure.
                  retainTokenForHostSettlement = true;
                }
              }
              throw installError;
            } finally {
              // Bounded retention starts when the host install settles.
              pending.hostInstallActive = false;
              pending.expiresAtMs = Date.now() + PENDING_PACKAGE_IMPORT_TTL_MS;
              if (!retainTokenForHostSettlement) {
                pendingPackageImports.delete(importToken);
              }
            }
          }
          if (outcome.shouldRegisterSharedInstall) {
            await host.recordSharedInstallSubscription(
              {
                remoteId: detail.id,
                contentHash: detail.contentHash,
                localId: outcome.finalId,
              },
              context.signal,
            );
          }
          return {
            agent: finalAgent,
            requestedId: outcome.requestedId,
            finalId: outcome.finalId,
            idChanged: outcome.idChanged,
          };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.organizationCopy.import': async (params, context) => {
        try {
          const validation = validateSharedAgentDocument(params.detail.agent);
          if (!validation.ok) {
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              code: 'core.agentSharing.invalidRequest',
              message: validation.error,
              retry: { kind: 'never' },
            });
          }
          const state = await host.getContextState(context.signal);
          await host.assertBaseModel(
            params.detail.agent.baseModel,
            context.signal,
          );
          const resolved = await host.resolvePluginRefs(
            {
              refs: params.detail.agent.plugins,
              baseModel: params.detail.agent.baseModel,
              installMissing: false,
              forImport: true,
            },
            context.signal,
          );
          if (state.enabled && state.snapshot !== undefined) {
            await host.assertContextSnapshot(state.snapshot, context.signal);
          }
          const outcome = await store.importShared({
            detail: params.detail,
            pluginSelections: resolved.selections,
            resourceContextEnabled: state.enabled,
            authoredByCurrentAccount: () =>
              Promise.resolve(
                state.accountId !== undefined &&
                  params.detail.createdBy.id === state.accountId,
              ),
            onRecordInstall: (localId) =>
              host.recordInstall(
                { detail: params.detail, localId },
                context.signal,
                { lockHeld: true },
              ),
          });
          if (outcome.shouldRegisterSharedInstall) {
            await host.recordSharedInstallSubscription(
              {
                remoteId: params.detail.id,
                contentHash: params.detail.contentHash,
                localId: outcome.finalId,
              },
              context.signal,
            );
          }
          return {
            agent: outcome.agent,
            requestedId: outcome.requestedId,
            finalId: outcome.finalId,
            idChanged: outcome.idChanged,
          };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.organizationCopy.update': async (params, context) => {
        assertAgentModelId(params.agentId, 'agent id');
        try {
          await host.assertBaseModel(
            params.detail.agent.baseModel,
            context.signal,
          );
          const resolved = await host.resolvePluginRefs(
            {
              refs: params.detail.agent.plugins,
              baseModel: params.detail.agent.baseModel,
              installMissing: false,
              forImport: true,
            },
            context.signal,
          );
          const updated = await store.updateOrganizationCopy({
            id: params.agentId,
            detail: params.detail,
            pluginSelections: resolved.selections,
            onRecordInstall: (localId) =>
              host.recordInstall(
                { detail: params.detail, localId },
                context.signal,
                { lockHeld: true },
              ),
          });
          if (updated && updated.importedFromRemoteId === params.detail.id) {
            await host.recordSharedInstallSubscription(
              {
                remoteId: params.detail.id,
                contentHash: params.detail.contentHash,
                localId: updated.id,
              },
              context.signal,
            );
          }
          return {
            updated: updated !== null,
            agent: updated,
          };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.organizationCopy.remove': async (params) => {
        assertAgentModelId(params.agentId, 'agent id');
        try {
          return await store.removeOrganizationCopy(params.agentId);
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.package.analyze': async (params, context) => {
        assertAgentModelId(params.agentModelId, 'agent id');
        pruneExpiredAnalyses();
        try {
          const state = await host.getContextState(context.signal);
          const agent = await store.get(params.agentModelId, {
            resourceContextEnabled: state.enabled,
          });
          if (state.enabled) {
            const remoteId = agent?.importedFromRemoteId ?? agent?.remoteId;
            await host.assertStoredAgentContext(
              {
                localId: params.agentModelId,
                ...(remoteId !== undefined ? { remoteId } : {}),
              },
              context.signal,
            );
          }
          if (!agent) {
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.agentSharing.notFound',
              message: 'Agent not found',
              retry: { kind: 'never' },
            });
          }
          const portable = await host.mapPortablePlugins(
            agent.pluginSelections,
            context.signal,
          );
          const document: CoreAgentSharingDocument = {
            version: 1,
            id: agent.id,
            name: agent.name,
            baseModel: agent.baseModel,
            instructions: agent.instructions,
            plugins: portable.refs,
          };
          const analysis = await host.analyzePackage(
            {
              rawContent: serializeSharedAgentForHash(document),
              scopeKey: `agent:${agent.id}`,
              selections: agent.pluginSelections,
              promptTexts: [agent.instructions],
              ...(params.dismissedInvocations !== undefined
                ? { dismissedInvocations: params.dismissedInvocations }
                : {}),
            },
            context.signal,
          );
          const parsedExpires = Date.parse(analysis.expiresAt);
          const expiresAtMs = Number.isFinite(parsedExpires)
            ? parsedExpires
            : Date.now() + analysisTtlMs;
          activeAnalyses.set(analysis.analysisId, {
            analysisId: analysis.analysisId,
            agentModelId: agent.id,
            expiresAtMs,
          });
          const authorNotices = [
            ...portable.unresolved,
            ...((agent.pluginSelections.mcpHttpAuthPreferences?.length ?? 0) > 0
              ? [
                  'MCP authentication preferences stay on this device and are not included in the share.',
                ]
              : []),
          ];
          const summary =
            authorNotices.length > 0
              ? {
                  ...analysis,
                  unpackageableSelectionLabels: Array.from(
                    new Set([
                      ...(analysis.unpackageableSelectionLabels ?? []),
                      ...authorNotices,
                    ]),
                  ),
                }
              : analysis;
          return { summary };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.package.cancelAnalysis': async (params, context) => {
        pruneExpiredAnalyses();
        const existed = activeAnalyses.delete(params.analysisId);
        try {
          if (hostBridge.hasSubscriber() || options.hostPort) {
            await host.cancelPackageAnalysis(params.analysisId, context.signal);
          }
          return { cancelled: existed };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.package.commit': async (
        params,
        context,
      ): Promise<CoreAgentSharingPackageCommitResult> => {
        pruneExpiredAnalyses();
        try {
          await host.assertCapability(AGENTS_CAPABILITY, context.signal);
          const cached = activeAnalyses.get(params.analysisId);
          if (!cached) {
            throw new AgentSharingOperationError(
              'dependency-review',
              'Dependency analysis expired. Run the analysis again.',
              'prepare',
            );
          }
          const committed = await host.commitPackage(
            {
              analysisId: params.analysisId,
              ...(params.selectedOptionalResourceIds !== undefined
                ? {
                    selectedOptionalResourceIds:
                      params.selectedOptionalResourceIds,
                  }
                : {}),
            },
            context.signal,
          );
          // Retain `activeAnalyses` entry until TTL expiry or explicit
          // `package.cancelAnalysis` so a failed publication (e.g., auth or
          // permission error) can be retried cleanly without re-analyzing.
          return { ok: true, value: committed };
        } catch (error) {
          return {
            ok: false,
            failure: classifyAgentShareFailure(error, 'prepare', {
              writeSent: false,
              cloudDisplayName,
            }),
          };
        }
      },
      'core.agentSharing.package.finalizeImport': async (params, context) => {
        pruneExpiredPendingImports();
        const pending = pendingPackageImports.get(params.importToken);
        if (!pending) {
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.agentSharing.notFound',
            message: 'No active packaged Agent import matches this token.',
            retry: { kind: 'never' },
          });
        }
        if (
          pending.expectedSubscriberClientInstanceId !== null &&
          pending.expectedSubscriberClientInstanceId !==
            context.caller.clientInstanceId
        ) {
          throw new CanopyOperationError({
            kind: 'permission_denied',
            code: 'core.agentSharing.unauthorized',
            message:
              'Only the host session executing this package install may finalize it.',
            retry: { kind: 'never' },
          });
        }
        try {
          const finalized = await store.finalizePackagedImport({
            agentId: pending.agentId,
            installedSkillNames: params.installedSkillNames,
            ...(pending.expectedImportedContentHash !== undefined
              ? {
                  expectedImportedContentHash:
                    pending.expectedImportedContentHash,
                }
              : {}),
            resourceContextEnabled: pending.resourceContextEnabled,
          });
          pending.finalizedAgent = finalized;
          pending.rollbackContentHash = finalized.contentHash ?? '';
          if (finalized.importedContentHash !== undefined) {
            pending.expectedImportedContentHash = finalized.importedContentHash;
          }
          return { contentHash: finalized.contentHash ?? '' };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.package.rollbackImport': async (params, context) => {
        pruneExpiredPendingImports();
        const pending = pendingPackageImports.get(params.importToken);
        if (!pending) {
          return { rolledBack: false };
        }
        if (
          pending.expectedSubscriberClientInstanceId !== null &&
          hostBridge.subscriberClientInstanceId() ===
            pending.expectedSubscriberClientInstanceId &&
          pending.expectedSubscriberClientInstanceId !==
            context.caller.clientInstanceId
        ) {
          throw new CanopyOperationError({
            kind: 'permission_denied',
            code: 'core.agentSharing.unauthorized',
            message:
              'Only the host session executing this package install may roll it back.',
            retry: { kind: 'never' },
          });
        }
        if (pending.rolledBack) {
          pendingPackageImports.delete(params.importToken);
          return { rolledBack: true };
        }
        try {
          await runPendingImportRollback(pending);
          pendingPackageImports.delete(params.importToken);
          return { rolledBack: true };
        } catch (error) {
          throw toAgentSharingOperationError(error);
        }
      },
      'core.agentSharing.hostRequest.respond': (params, context) =>
        Promise.resolve(
          hostBridge.respond(
            context.caller.clientInstanceId,
            params.requestId,
            params.response,
          ),
        ),
    },
    streams: {
      'core.agentSharing.hostRequests': (params, context, sink) =>
        Promise.resolve(
          hostBridge.subscribe(
            context.caller.clientInstanceId,
            (item) => sink.emit(item),
            // Revision 2 (CAN-10044): this host reads plugin pins.
            { readsPluginPins: params.pinnedPluginRefs === true },
          ),
        ),
    },
  };

  const module = defineRuntimeModule({
    name: 'core.agentSharing',
    plane: 'core',
    definitions: {
      queries: CORE_AGENT_SHARING_QUERY_DEFINITIONS,
      instructions: CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS,
      streams: CORE_AGENT_SHARING_STREAM_DEFINITIONS,
    },
    handlers,
    // Revision 2: a host opts in to plugin pins (CAN-10044).
    schemaRevisions: CORE_AGENT_SHARING_SCHEMA_REVISIONS,
    services: [
      {
        name: 'core.agentSharing.hostBridge',
        plane: 'core',
        required: false,
        stop: {
          4: (): void => {
            hostBridge.dispose();
            activeAnalyses.clear();
            pendingPackageImports.clear();
          },
        },
      },
    ],
  });

  return { module, handlers, store, hostBridge };
}
