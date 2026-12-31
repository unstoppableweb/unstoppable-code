import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import {
  takeFirstScreen,
  useFirstScreen,
} from '@/components/first-screen/first-screen';
import {
  firstScreenBody,
  type FirstScreenRead,
} from '@/lib/first-screen/first-screen-payload';
import { cloudCapabilityCatalogPath } from '@/lib/first-screen/first-screen-paths';
import type { CapabilityUnavailableRef } from '@canopy/protocol/capability-bundle';
import type {
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogUnifiedEntry,
} from '@canopy/protocol/remote-control/shell';
import {
  parseHarnessCompatibility,
  type HarnessCompatibility,
} from '@canopy/protocol/plugins';
import { CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION } from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CLOUD_ID_PREFIX } from '@/lib/canopy-client/workspaces-canopy-client';
import { isUuid } from '@/lib/uuid';

export type CloudCapabilityCatalog = RemoteControlPluginCatalog & {
  marketplacesEnabled: boolean;
};

export const EMPTY_CATALOG: CloudCapabilityCatalog = {
  collections: [],
  skills: [],
  plugins: [],
  mcpServers: [],
  marketplacesEnabled: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRemoteControlPluginCatalog(
  value: unknown,
): value is RemoteControlPluginCatalog {
  return (
    isRecord(value) &&
    Array.isArray(value.collections) &&
    Array.isArray(value.skills) &&
    Array.isArray(value.plugins) &&
    Array.isArray(value.mcpServers) &&
    (value.entries === undefined || Array.isArray(value.entries))
  );
}

async function loadCloudCapabilityCatalog(
  workspaceId: string | undefined,
): Promise<CloudCapabilityCatalog | null> {
  try {
    const viaWebCore = await loadOverWebCore(workspaceId);
    if (viaWebCore !== undefined) return viaWebCore;
    const query =
      workspaceId === undefined
        ? ''
        : `?${new URLSearchParams({ workspaceId }).toString()}`;
    const response = await fetchBackendUrl(
      `/cloud/capabilities/catalog${query}`,
      { cache: 'no-store' },
    );
    if (!response.ok) return null;
    return cloudCapabilityCatalogOf(await response.json());
  } catch {
    return null;
  }
}

let catalogWebCore: WebCoreConnection | null = null;

export function setCloudCapabilityCatalogWebCore(
  connection: WebCoreConnection | null,
): void {
  catalogWebCore = connection;
}

async function loadOverWebCore(
  workspaceId: string | undefined,
): Promise<CloudCapabilityCatalog | null | undefined> {
  const connection = catalogWebCore;
  if (
    connection?.getSnapshot().state !== 'online' ||
    (connection.schemaRevision?.('core.catalog.snapshot.get') ?? 1) <
      CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION
  )
    return undefined;
  const reply = await connection.invoker.request('core.catalog.snapshot.get', {
    scope: workspaceId === undefined ? {} : { workspaceId },
    kinds: ['collection'],
    includeUnavailable: true,
    revision: CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  });
  if (!reply.ok) return undefined;
  return isRecord(reply.value)
    ? cloudCapabilityCatalogOf(reply.value.capabilityCatalog)
    : null;
}

function cloudCapabilityCatalogOf(
  body: unknown,
): CloudCapabilityCatalog | null {
  if (!isRecord(body)) return null;
  return isRemoteControlPluginCatalog(body.catalog)
    ? {
        ...body.catalog,
        skills: body.catalog.skills.map(compatibilityRow),
        plugins: body.catalog.plugins.map(compatibilityRow),
        mcpServers: body.catalog.mcpServers.map(compatibilityRow),
        ...(body.catalog.entries === undefined
          ? {}
          : {
              entries: body.catalog.entries.map(compatibilityRow),
            }),
        marketplacesEnabled: body.marketplacesEnabled === true,
      }
    : null;
}

function compatibilityRow<
  T extends { harnessCompatibility?: HarnessCompatibility },
>(row: T): T {
  return isRecord(row)
    ? {
        ...row,
        harnessCompatibility: parseHarnessCompatibility(
          row.harnessCompatibility,
        ),
      }
    : row;
}

export function cloudCapabilityCatalogWorkspaceId(
  workspaceLocalId: string | null | undefined,
): string | undefined {
  const prefix = `${CLOUD_ID_PREFIX}ws:`;
  if (!workspaceLocalId?.startsWith(prefix)) return undefined;
  const externalId = workspaceLocalId.slice(prefix.length);
  return isUuid(externalId) ? externalId : undefined;
}

function scopeKey(
  scope: string | undefined,
  workspaceId: string | undefined,
): string {
  return workspaceId === undefined
    ? (scope ?? '')
    : `${scope ?? ''}|workspace:${workspaceId}`;
}

export interface CloudCapabilityCatalogSnapshot {
  readonly catalog: CloudCapabilityCatalog | null;
  readonly version: number;
}

const INITIAL_SNAPSHOT: CloudCapabilityCatalogSnapshot = {
  catalog: null,
  version: 0,
};

const CATALOG_TTL_MS = 30_000;

interface CatalogScope {
  snapshot: CloudCapabilityCatalogSnapshot;
  expiresAt: number;
  request: Promise<CloudCapabilityCatalog | null> | null;
  requestSeq: number;
  seq: number;
  committedSeq: number;
  readonly listeners: Set<() => void>;
  readonly workspaceId: string | undefined;
}

const scopes = new Map<string, CatalogScope>();

function catalogScope(
  scopeName: string | undefined,
  workspaceId: string | undefined,
): CatalogScope {
  const key = scopeKey(scopeName, workspaceId);
  let scope = scopes.get(key);
  if (scope === undefined) {
    scope = {
      snapshot: INITIAL_SNAPSHOT,
      expiresAt: 0,
      request: null,
      requestSeq: 0,
      seq: 0,
      committedSeq: 0,
      listeners: new Set(),
      workspaceId,
    };
    scopes.set(key, scope);
  }
  return scope;
}

export const WITHDRAWN_CAPABILITY_HIDE_MS = 60_000;

const withdrawals = new Map<string, Map<string, number>>();

function withdrawalKey(workspaceId: string | undefined): string {
  return workspaceId ?? '';
}

function skillRefKey(sourceId: string, skillName: string): string {
  return `skill:${sourceId}/${skillName}`;
}

function pluginRefKey(marketplaceId: string, pluginName: string): string {
  return `plugin:${marketplaceId}/${pluginName}`;
}

function mcpRefKey(serverId: string, configId: string): string {
  return `mcp:${serverId}/${configId}`;
}

function withdrawnRefKey(ref: CapabilityUnavailableRef): string {
  if (ref.kind === 'skill') return skillRefKey(ref.sourceId, ref.skillName);
  if (ref.kind === 'plugin')
    return pluginRefKey(ref.marketplaceId, ref.pluginName);
  return mcpRefKey(ref.serverId, ref.configId);
}

function entryRefKey(
  entry: RemoteControlPluginCatalogUnifiedEntry,
): string | null {
  const ref = entry.selectionRef;
  if (ref.type === 'skill') return skillRefKey(ref.sourceId, ref.skillName);
  if (ref.type === 'marketplace-plugin')
    return pluginRefKey(ref.marketplaceId, ref.pluginName);
  if (ref.type === 'mcp-server') return mcpRefKey(ref.serverId, ref.configId);
  return null;
}

function withoutWithdrawn(
  catalog: CloudCapabilityCatalog,
  workspaceId: string | undefined,
  now: number,
): CloudCapabilityCatalog {
  const hidden = withdrawals.get(withdrawalKey(workspaceId));
  if (hidden === undefined) return catalog;
  for (const [key, until] of hidden) {
    if (until <= now) hidden.delete(key);
  }
  if (hidden.size === 0) {
    withdrawals.delete(withdrawalKey(workspaceId));
    return catalog;
  }
  const offered = (key: string | null): boolean =>
    key === null || !hidden.has(key);
  return {
    ...catalog,
    skills: catalog.skills.filter((skill) =>
      offered(skillRefKey(skill.sourceId, skill.skillName)),
    ),
    plugins: catalog.plugins.filter((plugin) =>
      offered(pluginRefKey(plugin.marketplaceId, plugin.pluginName)),
    ),
    mcpServers: catalog.mcpServers.filter((server) =>
      offered(mcpRefKey(server.serverId, server.configId)),
    ),
    ...(catalog.entries === undefined
      ? {}
      : {
          entries: catalog.entries.filter((entry) =>
            offered(entryRefKey(entry)),
          ),
        }),
  };
}

function publish(
  scope: CatalogScope,
  catalog: CloudCapabilityCatalog,
  now: number,
): void {
  scope.snapshot = {
    catalog: withoutWithdrawn(catalog, scope.workspaceId, now),
    version: scope.snapshot.version + 1,
  };
  for (const listener of [...scope.listeners]) listener();
}

function commitCatalog(
  scope: CatalogScope,
  value: CloudCapabilityCatalog,
  seq: number,
): void {
  const now = Date.now();
  scope.committedSeq = seq;
  scope.expiresAt = now + CATALOG_TTL_MS;
  publish(scope, value, now);
}

export function withdrawCloudCapabilities(
  refs: readonly CapabilityUnavailableRef[],
  workspaceId: string | undefined,
  now: number = Date.now(),
): void {
  const direct = refs.filter((ref) => ref.via.kind === 'direct');
  if (direct.length === 0) return;
  const key = withdrawalKey(workspaceId);
  const hidden = withdrawals.get(key) ?? new Map<string, number>();
  for (const ref of direct)
    hidden.set(withdrawnRefKey(ref), now + WITHDRAWN_CAPABILITY_HIDE_MS);
  withdrawals.set(key, hidden);
  for (const scope of scopes.values()) {
    if (scope.workspaceId !== workspaceId) continue;
    scope.expiresAt = 0;
    const { catalog } = scope.snapshot;
    if (catalog !== null) publish(scope, catalog, now);
  }
}

export function clearCloudCapabilityWithdrawals(): void {
  if (withdrawals.size === 0) return;
  withdrawals.clear();
  for (const scope of scopes.values()) scope.expiresAt = 0;
}

function pruneIdleScopes(now: number): void {
  for (const [key, scope] of scopes) {
    if (
      scope.listeners.size === 0 &&
      scope.request === null &&
      scope.expiresAt <= now
    )
      scopes.delete(key);
  }
}

export function getCloudCapabilityCatalogSnapshot(
  scope?: string,
  workspaceId?: string,
): CloudCapabilityCatalogSnapshot {
  return scopes.get(scopeKey(scope, workspaceId))?.snapshot ?? INITIAL_SNAPSHOT;
}

export function subscribeCloudCapabilityCatalog(
  scope: string | undefined,
  listener: () => void,
  workspaceId?: string,
): () => void {
  const store = catalogScope(scope, workspaceId);
  store.listeners.add(listener);
  return (): void => {
    store.listeners.delete(listener);
  };
}

export interface CloudCapabilityCatalogLoadOptions {
  readonly forceRefresh?: boolean;
  readonly scope?: string;
  readonly workspaceId?: string;
}

export interface CloudCapabilityCatalogLoad {
  readonly seq: number;
  readonly result: Promise<CloudCapabilityCatalog | null>;
}

export function startCloudCapabilityCatalogLoad(
  options: CloudCapabilityCatalogLoadOptions = {},
): CloudCapabilityCatalogLoad {
  const now = Date.now();
  pruneIdleScopes(now);
  const store = catalogScope(options.scope, options.workspaceId);
  const cached = store.snapshot.catalog;
  if (!options.forceRefresh && cached !== null && store.expiresAt > now)
    return { seq: store.committedSeq, result: Promise.resolve(cached) };
  if (!options.forceRefresh && store.request !== null)
    return { seq: store.requestSeq, result: store.request };
  return startScopeLoad(store, () =>
    loadCloudCapabilityCatalog(options.workspaceId),
  );
}

function startScopeLoad(
  store: CatalogScope,
  load: () => Promise<CloudCapabilityCatalog | null>,
): CloudCapabilityCatalogLoad {
  const seq = ++store.seq;
  const pending = load().then((value) => {
    if (value !== null && seq > store.committedSeq)
      commitCatalog(store, value, seq);
    return value;
  });
  store.request = pending;
  store.requestSeq = seq;
  const clear = (): void => {
    if (store.request === pending) store.request = null;
  };
  void pending.then(clear, clear);
  return { seq, result: pending };
}

export function seedPendingCloudCapabilityCatalog(
  served: Promise<FirstScreenRead | undefined>,
  scope: string | undefined,
  workspaceId: string | undefined,
): void {
  const store = catalogScope(scope, workspaceId);
  if (store.snapshot.catalog !== null || store.request !== null) return;
  startScopeLoad(store, () =>
    served.then(
      (read) =>
        cloudCapabilityCatalogOf(firstScreenBody(read)) ??
        loadCloudCapabilityCatalog(workspaceId),
    ),
  );
}

export function fetchCloudCapabilityCatalog(
  options: CloudCapabilityCatalogLoadOptions = {},
): Promise<CloudCapabilityCatalog | null> {
  return startCloudCapabilityCatalogLoad(options).result;
}

export function isCloudCapabilityCatalogLoadCurrent(
  scope: string | undefined,
  seq: number,
  workspaceId?: string,
): boolean {
  return (scopes.get(scopeKey(scope, workspaceId))?.seq ?? 0) === seq;
}

export function useCloudCapabilityCatalog(
  scope: string | undefined,
  enabled = true,
  workspaceId?: string,
): CloudCapabilityCatalogSnapshot {
  const firstScreen = useFirstScreen();
  const [firstScreenCatalog] = useState(() => {
    const catalog = enabled
      ? cloudCapabilityCatalogOf(
          firstScreenBody(
            firstScreen?.peek(cloudCapabilityCatalogPath(workspaceId)),
          ),
        )
      : null;
    if (catalog !== null && typeof window !== 'undefined') {
      seedCloudCapabilityCatalog(catalog, scope, workspaceId);
    } else if (
      enabled &&
      firstScreen?.pending === true &&
      typeof window !== 'undefined'
    ) {
      seedPendingCloudCapabilityCatalog(
        takeFirstScreen(firstScreen, cloudCapabilityCatalogPath(workspaceId)),
        scope,
        workspaceId,
      );
    }
    return { workspaceId, catalog };
  });
  const primed =
    enabled && firstScreenCatalog.workspaceId === workspaceId
      ? firstScreenCatalog.catalog
      : null;
  const serverSnapshot = useMemo(
    (): CloudCapabilityCatalogSnapshot =>
      primed === null ? INITIAL_SNAPSHOT : { catalog: primed, version: 1 },
    [primed],
  );
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      enabled
        ? subscribeCloudCapabilityCatalog(scope, listener, workspaceId)
        : noop,
    [enabled, scope, workspaceId],
  );
  const getSnapshot = useCallback(
    (): CloudCapabilityCatalogSnapshot =>
      enabled
        ? getCloudCapabilityCatalogSnapshot(scope, workspaceId)
        : INITIAL_SNAPSHOT,
    [enabled, scope, workspaceId],
  );
  const getServerSnapshot = useCallback(
    (): CloudCapabilityCatalogSnapshot => serverSnapshot,
    [serverSnapshot],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

function seedCloudCapabilityCatalog(
  catalog: CloudCapabilityCatalog,
  scope: string | undefined,
  workspaceId: string | undefined,
): void {
  const store = catalogScope(scope, workspaceId);
  if (store.snapshot.catalog !== null || store.request !== null) return;
  commitCatalog(store, catalog, ++store.seq);
}

function noop(): void {}
