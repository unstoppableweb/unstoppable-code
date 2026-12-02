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

/**
 * Browser fetch for the cloud capability catalog (REG-2782):
 * `GET /api/cloud/capabilities/catalog`, the session-cookie twin of the
 * Bearer-authenticated `/api/v1/[brandNamespace]/capabilities/catalog` route.
 * Failures degrade to an empty catalog — the picker renders its empty-state
 * copy rather than the composer erroring over an inventory listing.
 */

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

/**
 * Returns null on any transport/shape failure so callers can tell "the fetch
 * failed" apart from "the catalog is empty" — overwriting a previously loaded
 * catalog with EMPTY_CATALOG on a transient failure silently wiped available
 * plugins and disabled the marketplace UI.
 */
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

/**
 * The page's web core connection (CAN-6924), set by /chat and cleared by its
 * cleanup. Account-bound by construction: /chat builds a new connection per
 * account and auth generation, and its effect re-runs when that changes.
 * shortcut: one module-level slot, last setter wins; thread the connection
 * through the callers if a second page ever mounts one.
 */
let catalogWebCore: WebCoreConnection | null = null;

export function setCloudCapabilityCatalogWebCore(
  connection: WebCoreConnection | null,
): void {
  catalogWebCore = connection;
}

/**
 * The catalog over the page's connection, or undefined to take the route:
 * with none set, below revision 7, while it is not online (so a load never
 * waits behind a connect or a reconnect), or when the read is refused.
 */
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
    // Any capability kind brings the catalog; collections keep the entries,
    // which repeat it, small.
    kinds: ['collection'],
    includeUnavailable: true,
    revision: CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  });
  // A refusal, such as a catalog past the operation's bound, reads the route.
  if (!reply.ok) return undefined;
  return isRecord(reply.value)
    ? cloudCapabilityCatalogOf(reply.value.capabilityCatalog)
    : null;
}

/** The catalog a `/cloud/capabilities/catalog` response body carries. */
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

/** Invalid optional facts never invalidate the containing legacy catalog row. */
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

/**
 * The cloud workspace a catalog is scoped to (CAN-3458), from a sidebar
 * workspace local id. A cloud workspace's skills and marketplaces come from
 * its owner's lanes only, so the picker must ask for that workspace's catalog
 * rather than the all-organizations union. Undefined for non-cloud ids and
 * for client-synthesized rows (shared-with-me projects), which have no
 * server workspace to scope to.
 */
export function cloudCapabilityCatalogWorkspaceId(
  workspaceLocalId: string | null | undefined,
): string | undefined {
  const prefix = `${CLOUD_ID_PREFIX}ws:`;
  if (!workspaceLocalId?.startsWith(prefix)) return undefined;
  const externalId = workspaceLocalId.slice(prefix.length);
  return isUuid(externalId) ? externalId : undefined;
}

/**
 * The memo key for a scope. The workspace is part of it: two workspaces with
 * different owners have different catalogs even inside one session.
 */
function scopeKey(
  scope: string | undefined,
  workspaceId: string | undefined,
): string {
  return workspaceId === undefined
    ? (scope ?? '')
    : `${scope ?? ''}|workspace:${workspaceId}`;
}

/**
 * What every consumer of one catalog scope reads (REG-2991). The value is
 * replaced wholesale on each successful load, so consumers can compare it by
 * identity, and `version` bumps with it so a refresh that returns identical
 * rows still reads as "fresh" to anyone tracking a failure against it.
 */
export interface CloudCapabilityCatalogSnapshot {
  /** Latest successfully loaded catalog, or null before the first load. */
  readonly catalog: CloudCapabilityCatalog | null;
  /** Number of successful loads committed for the scope. */
  readonly version: number;
}

const INITIAL_SNAPSHOT: CloudCapabilityCatalogSnapshot = {
  catalog: null,
  version: 0,
};

const CATALOG_TTL_MS = 30_000;

interface CatalogScope {
  snapshot: CloudCapabilityCatalogSnapshot;
  /** Until when `snapshot.catalog` satisfies a non-forced fetch. */
  expiresAt: number;
  request: Promise<CloudCapabilityCatalog | null> | null;
  /** Sequence of the in-flight `request`, for callers that join it. */
  requestSeq: number;
  /** Sequence handed to the most recently started load for this scope. */
  seq: number;
  /** Sequence of the load whose result is the current snapshot. */
  committedSeq: number;
  readonly listeners: Set<() => void>;
  /** The cloud workspace the catalog is scoped to, if any. */
  readonly workspaceId: string | undefined;
}

/**
 * One store per memo key. The composer picker and the Activity rail's MCP
 * Servers card read the same scope, so a refresh from either surface (an
 * inline Connect, a rail Disconnect) is published to both: the fetch cache
 * alone only deduplicated requests, it never told the other surface that its
 * copy was stale.
 */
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

/**
 * How long a capability the server pruned as gone stays out of every catalog
 * this page reads (REG-3042). Only the server process that took the catalog
 * write forgets it at once; every other one may list it from its curated
 * catalog snapshot for up to 30 s more.
 */
export const WITHDRAWN_CAPABILITY_HIDE_MS = 60_000;

/**
 * Per cloud workspace (keyed by {@link withdrawalKey}), the selection key of
 * each withdrawn capability, to when it stays hidden. A prune is about one
 * workspace's chat: another workspace may still offer the same capability.
 */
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

/**
 * Stop offering capabilities the server pruned from a chat of `workspaceId`
 * as gone (REG-3042), in every catalog this page has loaded for that
 * workspace and in its loads for {@link WITHDRAWN_CAPABILITY_HIDE_MS}, which
 * outlasts the server's curated catalog snapshots. Those catalogs also lose
 * their memo, so the next read asks the server again. A capability reached
 * only through a plugin is not a catalog row of its own and stays listed.
 */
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

/**
 * Forget every withdrawal, for a signed-in account change: a capability one
 * account's chat pruned says nothing about another's catalogs. Loaded
 * catalogs are asked again on their next read.
 */
export function clearCloudCapabilityWithdrawals(): void {
  if (withdrawals.size === 0) return;
  withdrawals.clear();
  for (const scope of scopes.values()) scope.expiresAt = 0;
}

/** Drop scopes nobody reads whose memo has lapsed; live scopes keep their last catalog. */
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

/** Notifies on every committed load for the scope; returns the unsubscribe. */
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
  /** Memo key shared by the surfaces reading one catalog (e.g. a session). */
  readonly scope?: string;
  /**
   * Owned cloud workspace to scope skills and marketplaces to (CAN-3458);
   * see {@link cloudCapabilityCatalogWorkspaceId}. Omitted = the
   * all-organizations union.
   */
  readonly workspaceId?: string;
}

/** A started catalog load: its scope-wide sequence and its eventual result. */
export interface CloudCapabilityCatalogLoad {
  /**
   * Position among the scope's loads. Compare with
   * {@link isCloudCapabilityCatalogLoadCurrent} to tell a superseded load's
   * failure apart from a failure of the newest one.
   */
  readonly seq: number;
  readonly result: Promise<CloudCapabilityCatalog | null>;
}

/**
 * Start (or join, or answer from the memo) a catalog load for a scope.
 *
 * Every successful load commits — consumers read the store rather than the
 * returned value, so a load superseded by a forced refresh must still land —
 * but never backwards: a forced refresh bypasses the in-flight request, so
 * an older response can resolve after a newer commit (a focus-triggered
 * refresh started just before a disconnect's refresh would otherwise
 * resurrect the removed server for a full memo window). Loads carry a
 * monotonic sequence and only a load newer than the committed one writes.
 */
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

/**
 * Make a first-screen catalog read still on its way the scope's load in
 * flight, so loads started before it arrives join it instead of asking again.
 * A read that does not carry the catalog falls back to reading it. A scope
 * that already holds a catalog, or has one on its way, keeps it.
 */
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

/** Whether no newer load has started for the scope since `seq` was handed out. */
export function isCloudCapabilityCatalogLoadCurrent(
  scope: string | undefined,
  seq: number,
  workspaceId?: string,
): boolean {
  return (scopes.get(scopeKey(scope, workspaceId))?.seq ?? 0) === seq;
}

/**
 * React view of {@link getCloudCapabilityCatalogSnapshot}. Reading through
 * `useSyncExternalStore` is what keeps every consumer of a scope on the same
 * catalog; a disabled hook reads the initial snapshot and never subscribes.
 */
export function useCloudCapabilityCatalog(
  scope: string | undefined,
  enabled = true,
  workspaceId?: string,
): CloudCapabilityCatalogSnapshot {
  // The catalog the server read for the first screen: what the server HTML
  // and hydration render, and, in the browser, the scope's first load.
  const firstScreen = useFirstScreen();
  const [firstScreenCatalog] = useState(() => {
    const catalog = enabled
      ? cloudCapabilityCatalogOf(
          firstScreenBody(
            firstScreen?.peek(cloudCapabilityCatalogPath(workspaceId)),
          ),
        )
      : null;
    // Browser-only: the store is this tab's, never the server's.
    if (catalog !== null && typeof window !== 'undefined') {
      seedCloudCapabilityCatalog(catalog, scope, workspaceId);
    } else if (
      enabled &&
      firstScreen?.pending === true &&
      typeof window !== 'undefined'
    ) {
      // The read is on its way: loads started meanwhile wait for it.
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

/**
 * Commit a first-screen catalog as the scope's first load. A scope that
 * already holds a catalog, or has one on its way, keeps it.
 */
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
