import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { posix, win32 } from 'node:path';
import {
  WORKER_CATALOG_CACHE_CODES,
  readWorkerCatalogCacheRefusalDetails,
  type WorkerCatalogCacheOutcome,
  type WorkerCatalogCacheToken,
} from '@canopy/protocol/canopy-core';
import {
  recordedClaudeEntryName,
  type PluginCopyProvenance,
  type SharedPluginRow,
} from '@canopy/protocol/plugins';
import { CanopyOperationError } from '../../runtime/errors';
import { mapWithConcurrency } from '../concurrency';

/**
 * CAN-9911 T07/T08. Main must import these helpers at cutover and remove the
 * corresponding implementations in plugin-service and plugin-copy-retirement.
 * T03 is the sole publisher. A
 * retirement never authorizes deleting a payload or bypassing the lease sweep.
 */
interface CopyBinding {
  readonly cachePath: string;
  readonly sourceUrl: string;
  readonly cachedAt: string;
  readonly provenance?: PluginCopyProvenance;
}

interface RetiredCopy {
  readonly cachePath: string;
  readonly retiredAt: string;
}

/** Host form from the validated, recovery-aware reader. Preserve extensions. */
export interface PluginCopyIndex {
  readonly version: 1;
  readonly entries: Readonly<Record<string, CopyBinding>>;
  readonly retired?: readonly RetiredCopy[];
  readonly shared?: Readonly<
    Record<string, { readonly refused?: boolean; readonly revision?: string }>
  >;
  readonly sharedUnknown?: boolean;
}

interface Marketplace {
  readonly id: string;
  readonly providerStatus?: { readonly claude?: unknown };
  readonly plugins?: unknown;
}

interface Revision {
  readonly url: string;
  readonly path: string;
  readonly ref?: string;
  readonly sha?: string;
}

interface EntrySource {
  readonly sourceUrl: string;
  readonly gitSubdir?: Revision | 'invalid';
  readonly pinned?: Revision | 'invalid';
}

interface EntryIdentity extends Partial<EntrySource> {
  readonly marketplaceId: string;
  readonly entryName: string;
}

export interface ClaudeEntryIdentityLookup {
  readonly entries: readonly EntryIdentity[];
  readonly joinedKeyOwners: ReadonlyMap<string, EntryIdentity | undefined>;
  readonly legacyOwnershipKnown: boolean;
}

/**
 * The host reads only registered manifests, with main's nonblocking regular
 * file and 16 MiB bounds. Missing registry = complete and empty. Invalid
 * registrations must be counted as incomplete. Source/pin validation stays
 * with the install source gate, including explicit invalid pins.
 */
export interface ClaudeIdentityPort {
  readRegistry(): Promise<{
    readonly ids: readonly string[];
    readonly complete: boolean;
  }>;
  readManifest(registrationId: string): Promise<unknown>;
  parseSource(source: unknown): EntrySource | undefined;
  taintEvidence(): void;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pluginRows(marketplace: Marketplace): SharedPluginRow[] {
  const rows: unknown[] = Array.isArray(marketplace.plugins)
    ? marketplace.plugins
    : [];
  return rows.filter(
    (row): row is SharedPluginRow =>
      record(row) && typeof row.name === 'string',
  );
}

function recordedEntries(marketplace: Marketplace): EntryIdentity[] {
  return pluginRows(marketplace).flatMap((plugin) => {
    const entryName = recordedClaudeEntryName(plugin);
    return record(plugin.facets) &&
      record(plugin.facets.claude) &&
      entryName !== undefined
      ? [{ marketplaceId: marketplace.id, entryName }]
      : [];
  });
}

function cacheKey(id: string, name: string): string {
  return `${id}/${name}`;
}

/** Capture before provider effects. Updates use the before/after names only. */
export async function readClaudeEntryIdentities(
  port: ClaudeIdentityPort,
  marketplaces: readonly Marketplace[],
): Promise<ClaudeEntryIdentityLookup> {
  const registry = await port
    .readRegistry()
    .catch(() => ({ ids: [], complete: false }));
  let legacyOwnershipKnown = registry.complete;
  const registrations = await mapWithConcurrency(
    registry.ids,
    4,
    async (id) => {
      const manifest = await port.readManifest(id).catch(() => undefined);
      if (!record(manifest) || !Array.isArray(manifest.plugins)) {
        port.taintEvidence();
        legacyOwnershipKnown = false;
        return [];
      }
      const owners = marketplaces.filter((row) => {
        const claude = row.providerStatus?.claude;
        return (
          row.id === id || (record(claude) && claude.marketplaceName === id)
        );
      });
      // Even an empty manifest may once have owned a legacy slot.
      if (owners.length !== 1) legacyOwnershipKnown = false;
      const plugins: unknown[] = manifest.plugins;
      return plugins.flatMap((entry): EntryIdentity[] => {
        if (!record(entry) || typeof entry.name !== 'string' || !entry.name)
          return [];
        const source = port.parseSource(entry.source);
        if (!source) return [];
        const entryName = entry.name;
        return (owners.length ? owners : [{ id }]).map((owner) => ({
          ...source,
          marketplaceId: owner.id,
          entryName,
        }));
      });
    },
  );
  const entries = [
    ...registrations.flat(),
    ...marketplaces.flatMap(recordedEntries),
  ];
  const joinedKeyOwners = new Map<string, EntryIdentity | undefined>();
  for (const entry of entries) {
    const key = cacheKey(entry.marketplaceId, entry.entryName);
    const previous = joinedKeyOwners.get(key);
    if (!joinedKeyOwners.has(key)) joinedKeyOwners.set(key, entry);
    else if (
      previous?.marketplaceId !== entry.marketplaceId ||
      previous.entryName !== entry.entryName
    )
      joinedKeyOwners.set(key, undefined);
  }
  return { entries, joinedKeyOwners, legacyOwnershipKnown };
}

/** A joined key is ambiguous when either tuple member can contain '/'. */
export function resolveClaudeEntryIdentity(
  identities: ClaudeEntryIdentityLookup,
  marketplaceId: string,
  input: { entryName?: string; requestedName?: string },
  index: PluginCopyIndex,
): { entryName: string; bindingOwned: boolean } | undefined {
  const entryName = input.entryName ?? input.requestedName;
  if (entryName === undefined) return undefined;
  const key = cacheKey(marketplaceId, entryName);
  const recorded = index.entries[key]?.provenance?.marketplaceEntryName;
  const owner = identities.joinedKeyOwners.get(key);
  const bindingOwned =
    recorded !== undefined
      ? recorded === entryName
      : !identities.joinedKeyOwners.has(key) ||
        (owner?.marketplaceId === marketplaceId &&
          owner.entryName === entryName);
  return { entryName, bindingOwned };
}

/** Match main's lexical identity. Never follow a path supplied by metadata. */
function copyKey(path: string, platform: NodeJS.Platform): string {
  const windows = platform === 'win32';
  if (
    windows
      ? !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path)
      : !posix.isAbsolute(path)
  )
    return path;
  const normalized = windows
    ? win32.normalize(path).replace(/\\/g, '/')
    : posix.normalize(path);
  return /^(?:\/|[a-z]:\/)$/i.test(normalized)
    ? normalized
    : normalized.replace(/\/$/, '');
}

function protectionKey(path: string, platform: NodeJS.Platform): string {
  const key = copyKey(path, platform);
  return platform === 'win32' || platform === 'darwin'
    ? key.toLowerCase()
    : key;
}

export function retirePluginCopies(
  index: PluginCopyIndex,
  paths: Iterable<string>,
  platform: NodeJS.Platform,
): PluginCopyIndex {
  const retired = new Map<string, RetiredCopy>();
  for (const entry of index.retired ?? []) {
    const key = copyKey(entry.cachePath, platform);
    const previous = retired.get(key);
    // An unknown age or a longer grace period wins for unrelated duplicates.
    if (
      !previous ||
      !Number.isFinite(Date.parse(entry.retiredAt)) ||
      Date.parse(entry.retiredAt) > Date.parse(previous.retiredAt)
    )
      retired.set(key, entry);
  }
  const retiredAt = new Date().toISOString();
  for (const cachePath of paths) {
    // A copy may have been rebound. Give it a fresh grace period.
    retired.set(copyKey(cachePath, platform), { cachePath, retiredAt });
  }
  return { ...index, retired: [...retired.values()] };
}

export interface PluginCopyPlan {
  readonly index: PluginCopyIndex;
  readonly retiring: readonly string[];
  readonly unbound: boolean;
  readonly bindingChanged: boolean;
}

function rowPaths(
  plugin: SharedPluginRow & { readonly cachePath?: unknown },
): string[] {
  const claude = record(plugin.facets) ? plugin.facets.claude : undefined;
  return [
    plugin.cachePath,
    record(claude) ? claude.cachePath : undefined,
  ].filter(
    (path): path is string => typeof path === 'string' && path.length > 0,
  );
}

/**
 * T07 calls plan only for a deleted row or a removed Claude provider.
 * A retained row can still have lost Claude. Never infer ownership by prefix.
 * Read a fresh index for every rebuild under the marketplace lock.
 */
export function createMarketplaceCopyRetirementPort(options: {
  readonly identities: ClaudeEntryIdentityLookup;
  readonly readIndex: () => Promise<PluginCopyIndex>;
  readonly platform: NodeJS.Platform;
}): {
  plan(input: {
    marketplace: Marketplace;
    rowDeleted: boolean;
  }): Promise<PluginCopyPlan | null>;
} {
  const { identities, platform } = options;
  return {
    async plan({ marketplace }): Promise<PluginCopyPlan | null> {
      const current = await options.readIndex();
      const entries = { ...current.entries };
      const { id } = marketplace;
      const names = new Set(
        [...identities.entries, ...recordedEntries(marketplace)]
          .filter((entry) => entry.marketplaceId === id)
          .map((entry) => entry.entryName),
      );
      const kept = new Set<string>();
      for (const [key, entry] of Object.entries(entries)) {
        const name = entry.provenance?.marketplaceEntryName;
        if (name !== undefined && key === cacheKey(id, name)) names.add(name);
        if (!identities.legacyOwnershipKnown && name === undefined)
          kept.add(protectionKey(entry.cachePath, platform));
      }
      const copies = pluginRows(marketplace).flatMap(rowPaths);
      let unbound = false;
      for (const entryName of names) {
        const key = cacheKey(id, entryName);
        const entry = entries[key];
        if (
          !entry ||
          (!identities.legacyOwnershipKnown &&
            entry.provenance?.marketplaceEntryName === undefined)
        )
          continue;
        if (
          !resolveClaudeEntryIdentity(identities, id, { entryName }, current)
            ?.bindingOwned
        )
          continue;
        copies.push(entry.cachePath);
        delete entries[key];
        unbound = true;
      }
      const retiring = [
        ...new Set(
          copies.filter((path) => !kept.has(protectionKey(path, platform))),
        ),
      ];
      if (!unbound && !retiring.length) return null;
      const next = { ...current, entries };
      return {
        index: retiring.length
          ? retirePluginCopies(next, retiring, platform)
          : next,
        retiring,
        unbound,
        bindingChanged: unbound,
      };
    },
  };
}

/** T08 passes the selected row only, never a neighbor displaced by display name. */
export function planPluginCopyReplacement(input: {
  readonly index: PluginCopyIndex;
  readonly identities: ClaudeEntryIdentityLookup;
  readonly marketplaceId: string;
  readonly entryName: string;
  readonly replacement: CopyBinding;
  readonly currentPlugin?: SharedPluginRow & { readonly cachePath?: unknown };
  readonly isManagedCopy: (path: string) => boolean;
  readonly platform: NodeJS.Platform;
}): PluginCopyPlan {
  const {
    index,
    identities,
    marketplaceId,
    entryName,
    replacement,
    currentPlugin,
    platform,
  } = input;
  // An install must record the exact tuple it claims. Without it a later
  // removal could mistake a joined-key neighbor for this binding.
  if (replacement.provenance?.marketplaceEntryName !== entryName)
    throw new Error('Replacement provenance does not match the plugin entry.');
  const key = cacheKey(marketplaceId, entryName);
  const owned = resolveClaudeEntryIdentity(
    identities,
    marketplaceId,
    { entryName },
    index,
  )?.bindingOwned;
  const prior = owned ? index.entries[key] : undefined;
  const paths = new Set([
    ...(prior ? [prior.cachePath] : []),
    ...(currentPlugin ? rowPaths(currentPlugin) : []),
  ]);
  const retiring = [...paths].filter(
    (path) =>
      protectionKey(path, platform) !==
        protectionKey(replacement.cachePath, platform) &&
      input.isManagedCopy(path),
  );
  const next = { ...index, entries: { ...index.entries, [key]: replacement } };
  return {
    index: retiring.length
      ? retirePluginCopies(next, retiring, platform)
      : next,
    retiring,
    unbound: false,
    bindingChanged: true,
  };
}

interface Publication {
  readonly token: WorkerCatalogCacheToken;
  readonly outcomes: readonly WorkerCatalogCacheOutcome[];
  /** The normalized catalog installed, when the store reports it. */
  readonly committedCatalog?: unknown;
}

interface CatalogRequest {
  readonly form: 'host';
  readonly expected: WorkerCatalogCacheToken;
  readonly catalog?: unknown;
}

/** Structural subset of T03's shared store as exposed by T06. */
export interface PluginCopyPublisher {
  publishPair(
    request: CatalogRequest & { readonly index: PluginCopyIndex },
  ): Promise<Publication>;
  publish(
    request: CatalogRequest & { readonly catalog: unknown },
  ): Promise<Publication>;
}

export async function publishCatalogRetiringCopies(
  store: PluginCopyPublisher,
  input: {
    plan: PluginCopyPlan;
    catalog?: unknown;
    expected: WorkerCatalogCacheToken;
  },
): Promise<Publication> {
  const { plan, catalog, expected } = input;
  try {
    return await store.publishPair({
      form: 'host',
      index: plan.index,
      catalog,
      expected,
    });
  } catch (error) {
    // Only a retirement-only first-leg failure may leak a copy and proceed.
    // Never retry a catalog leg, a refused observation or a binding change.
    if (
      plan.bindingChanged ||
      plan.unbound ||
      !(error instanceof CanopyOperationError)
    )
      throw error;
    const details = readWorkerCatalogCacheRefusalDetails(error.payload.details);
    const first = details?.outcomes[0];
    if (
      !details ||
      details.outcomes.length !== 1 ||
      first?.document !== 'plugin_cache_index'
    )
      throw error;
    const uncertain =
      error.payload.code === WORKER_CATALOG_CACHE_CODES.outcomeUnknown &&
      first.state === 'installed_uncertain';
    if (
      !uncertain &&
      !(
        error.payload.code === WORKER_CATALOG_CACHE_CODES.writeFailed &&
        first.state === 'not_installed'
      )
    )
      throw error;
    // T03 checks this exact fence in its slot before the fallback write.
    if (
      details.token.instance !== expected.instance ||
      details.token.revision !== expected.revision + (uncertain ? 1 : 0)
    )
      throw error;
    if (catalog === undefined) return details;
    const result = await store.publish({
      form: 'host',
      catalog,
      expected: details.token,
    });
    return {
      token: result.token,
      outcomes: [first, ...result.outcomes],
      ...(result.committedCatalog !== undefined
        ? { committedCatalog: result.committedCatalog }
        : {}),
    };
  }
}

export function eligibleRetirement(
  timestamp: number,
  processStartedAt: number,
): boolean {
  return (
    Number.isFinite(timestamp) &&
    timestamp < processStartedAt &&
    Date.now() - timestamp >= 60 * 60 * 1000
  );
}

/** W3. Both sweepers run inside D3. The host supplies a closed set of
 * stamped provider/catalog evidence and the admitted payload remover. */
export async function sweepRetiredPluginCopies(options: {
  readonly cacheRoot: string;
  readonly retired: readonly RetiredCopy[];
  readonly processStartedAt: number;
  readonly pathIdentity: (path: string) => string | undefined;
  readonly protectionIdentity: (path: string) => string;
  readonly protects: (candidate: string) => boolean;
  readonly reconfirm: () => Promise<boolean>;
  readonly leased: (candidate: string) => Promise<boolean>;
  readonly admitted: () => boolean;
  readonly observed: (candidate: string) => boolean;
  readonly removeCopy: (candidate: string) => Promise<void>;
}): Promise<RetiredCopy[]> {
  const {
    cacheRoot,
    processStartedAt,
    pathIdentity,
    protectionIdentity,
    removeCopy,
  } = options;
  // Main's eight hex digits or the daemon's plugin-<randomUUID>. Neither
  // syntax admits stages, the compatibility tree or arbitrary directories.
  const copyName =
    /^(?:[A-Za-z0-9_-]+-[0-9a-f]{8}|plugin-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
  const retired = new Map<string, number>();
  for (const entry of options.retired) {
    const key = pathIdentity(entry.cachePath);
    if (!key) continue;
    // A duplicate spelling must not shorten a newer grace period.
    retired.set(
      key,
      Math.max(retired.get(key) ?? -Infinity, Date.parse(entry.retiredAt)),
    );
  }
  const deleted = new Set<string>();
  const managedCopies = new Set<string>();
  const names = await fs.readdir(cacheRoot).catch((error: unknown) => {
    if (record(error) && error.code === 'ENOENT') return [];
    throw error;
  });
  const identityCounts = new Map<string, number>();
  for (const name of names) {
    const identity = pathIdentity(path.join(cacheRoot, name));
    if (!identity) continue;
    const key = protectionIdentity(identity);
    identityCounts.set(key, (identityCounts.get(key) ?? 0) + 1);
  }
  for (const name of names) {
    if (!copyName.test(name)) continue;
    const candidate = path.join(cacheRoot, name);
    const key = pathIdentity(candidate);
    if (!key || !retired.has(key)) continue;
    const stat = await fs.lstat(candidate).catch((error: unknown) => {
      if (record(error) && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    managedCopies.add(key);
    // Case-sensitive volumes can hold distinct children with one folded key.
    const protectedKey = protectionIdentity(key);
    if (identityCounts.get(protectedKey) !== 1) continue;
    // Inbound cache aliases are unsupported: never realpath untrusted catalog paths.
    if (options.protects(candidate)) continue;
    const timestamp = retired.get(key);
    if (timestamp === undefined) continue;
    if (!eligibleRetirement(timestamp, processStartedAt)) continue;
    // Reconfirm stamped evidence, then check live leases immediately before rm.
    // Codex listings are judged once per pass. The age and process-start gates
    // bound races with late or older readers and same-tick file rewrites.
    if (
      !(await options.reconfirm()) ||
      (await options.leased(candidate)) ||
      !options.admitted() ||
      options.observed(candidate)
    )
      continue;
    try {
      await removeCopy(candidate);
      deleted.add(key);
    } catch (error) {
      process.stderr.write(
        `[plugins] Leaving plugin copy in place (${candidate}): ${String(error)}\n`,
      );
    }
  }
  return options.retired.filter((entry) => {
    const candidate = pathIdentity(entry.cachePath);
    return (
      candidate !== undefined &&
      managedCopies.has(candidate) &&
      !deleted.has(candidate)
    );
  });
}
