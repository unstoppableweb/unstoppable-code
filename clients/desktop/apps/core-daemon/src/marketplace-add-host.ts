import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { PluginInfo } from '@canopy/protocol/plugins/catalog';
import {
  isManagedPluginMarketplaceId,
  validateMarketplaceRepoInput,
} from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  createCodexAdminClient,
  type CodexAdminClient,
} from '@canopy/core-runtime/node/catalog/codex-admin-client';
import {
  createMarketplaceService,
  safeDiagnostic,
  safeSourceLocator,
  type MarketplaceMutationLock,
  type MarketplaceRecord,
  type MarketplaceProviderOutcome,
  type StoredPluginCatalog,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import type { MarketplaceProgressHub } from '@canopy/core-runtime/node/catalog/marketplace-progress';
import type { PluginCacheStore } from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import type { CoreCatalogHost } from '@canopy/core-runtime/node/catalog';
import { createCatalogSourceDeleteHost } from '@canopy/core-runtime/node/catalog/catalog-source-delete-host';
import { isBuiltInPluginMarketplaceId } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  PROVIDER_CLI_TIMEOUT_MS,
  type MarketplaceProviderName,
  type ProviderLaunchPort,
} from '@canopy/core-runtime/node/catalog/provider-launch';
import {
  decodePluginCatalog,
  readPluginCacheIndexAsync,
  readPluginCatalogUnobservedAsync,
  type PluginCacheIndex,
  configuredGitMarketplaces,
  sharedMarketplaceGuardArgs,
} from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  isRecord,
  LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME,
  normalizeMarketplaceId,
  normalizeMarketplaceSourceType,
  normalizeMarketplaceSourceUrl,
} from '@canopy/execution-engine/node/plugins/marketplace-facets';
import { createMarketplaceDiskScan } from '@canopy/execution-engine/node/plugins/marketplace-scan';
import type { ShareAdmissionGate } from './catalog-cache-writes';
import {
  listDaemonCatalogSources,
  parseCatalogSourceRepo,
} from './catalog-source-list';
import {
  createDaemonMarketplaceRemove,
  createMarketplaceProviderUnregister,
  marketplaceRemovalPorts,
} from './marketplace-remove-host';
import {
  normalizeShareablePluginRef,
  sharedKeysNameMarketplace,
  sharedPluginKey,
} from '@canopy/execution-engine/plugin-refs';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  WORKER_CATALOG_CACHE_CODES,
  type MarketplaceScanRow,
  type MarketplaceScanSource,
} from '@canopy/protocol/canopy-core';
import { declineBeforeWrite, handBack } from './marketplace-host-declines';
import { createMarketplaceProviderUpdate } from './marketplace-provider-update';
import { createMarketplaceUpdateScan } from './marketplace-update-scan';
import {
  SHARED_MARKETPLACE_CODEX_PREPARE_FAILURE,
  SHARED_MARKETPLACE_CODEX_REFUSAL,
  cloneSharedCodexCheckout,
  planSharedCodexCheckout,
} from './shared-codex-checkout';
import type {
  DaemonPluginBuiltIn,
  DaemonPluginGit,
} from './plugin-install-host';
import type { CodexPluginList } from '@canopy/execution-engine/node/plugins/builtin-marketplace-scan';

export {
  createMarketplaceMutationLock,
  defaultProviderStateRoots,
} from '@canopy/core-platform/marketplace-lock';

/*
 * CAN-9911 S1/S2: marketplace add and refresh, including the effects of
 * source upsert and refresh, run through the bundled CLIs and publish through
 * the plugins-cache store this daemon owns. A source a share may name, or a
 * host that cannot run a bundled CLI, is declined before any effect.
 */

/**
 * CAN-9911 L5: the catalog source writes' host. Add and delete take the same
 * admission as a marketplace add and remove: a host that cannot run the CLIs
 * or a source a share may name is declined before any effect.
 */
export type DaemonCatalogSourceHost = Pick<
  CoreCatalogHost,
  'listSources' | 'addGitSource' | 'deleteSource'
> & {
  /** Throws `hostUnattached` when the bundled CLIs cannot run here. */
  readonly assertRuns: () => void;
};

/**
 * On everywhere (CAN-9911 BF1). A credential refusal before any write hands
 * that one request back to main (TRANSITIONAL, Ruling 20:30 Q1). Windows
 * without a job object declines every add, refresh and update to main.
 */
export const DAEMON_MARKETPLACE_ADD_SELECTION: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface MarketplaceAddLauncher extends ProviderLaunchPort {
  sourceRevision?(target: string, remote: boolean): Promise<string | null>;
  assertAvailable(providers: readonly MarketplaceProviderName[]): void;
  /** The selected Git; without it external installs stay in main (CAN-9911 I1). */
  git?: DaemonPluginGit;
}

type KnownEntry = Extract<MarketplaceScanRow['knownEntry'], object>;
/** The `plugin/list` fields the scan reads. */
interface CodexListing {
  readonly name: string;
  readonly path: string | null;
  readonly plugins: readonly {
    readonly name: string;
    readonly installed?: unknown;
    readonly enabled?: unknown;
    readonly localVersion?: unknown;
    readonly version?: unknown;
    readonly source: { readonly type: string; readonly path?: string };
  }[];
}
type Environment = Readonly<Record<string, string | undefined>>;

const notServed = (): never => {
  throw new Error('Not served by the background service yet.');
};

/** Official Codex catalogs: main merges `plugin/installed` into their update. */
const OFFICIAL_CODEX_CATALOGS: ReadonlySet<string> = new Set([
  'openai-curated',
  'openai-api-curated',
]);

const throwIf = (decline: CanopyOperationError | null): void => {
  if (decline) throw decline;
};

/**
 * An update main runs, declined before any effect. The update error schema
 * declares hostDeclined: the decline is that request's alone (CAN-9911 S3).
 */
const updateDeclined = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'capability_unavailable',
    code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
    message: 'This marketplace is updated by the desktop app.',
    retry: { kind: 'never' },
  });

async function text(stream?: NodeJS.ReadableStream): Promise<string> {
  let out = '';
  for await (const chunk of stream ?? []) out += String(chunk);
  return out;
}

/** Claude's registrations (`known_marketplaces.json`), as the scan reads them. */
async function claudeKnown(environment: Environment): Promise<KnownEntry[]> {
  const dir =
    environment.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const file = join(dir, 'plugins', 'known_marketplaces.json');
  const known = (await readFile(file, 'utf8').then(
    JSON.parse,
    () => ({}),
  )) as Record<
    string,
    {
      source?: Record<string, string>;
      installLocation?: unknown;
      lastUpdated?: unknown;
    }
  >;
  return Object.entries(known).flatMap(([id, entry]) => {
    if (typeof entry?.installLocation !== 'string') return [];
    const sourceUrl = normalizeMarketplaceSourceUrl(
      entry.source?.repo ?? entry.source?.url,
    );
    const type = normalizeMarketplaceSourceType(
      entry.source?.source,
      sourceUrl,
    );
    const updated =
      typeof entry.lastUpdated === 'string' ? entry.lastUpdated : undefined;
    return [
      {
        id,
        sourceUrl,
        installLocation: entry.installLocation,
        ...(type && { sourceType: type }),
        ...(updated && { lastUpdated: updated }),
      },
    ];
  });
}

function isStructuralCodexFailure(error?: string): boolean {
  return (
    !!error &&
    /((?:did not contain|missing)[^\n]*\.codex-plugin\/plugin\.json|no Codex plugins (?:were )?detected|did not report any plugins)/i.test(
      error,
    )
  );
}

function listingRoot(path: string | null): string | undefined {
  if (!path || !isAbsolute(path) || /^[\\/]{2}/.test(path)) return;
  const dir = dirname(path);
  if (basename(dir) === '.claude-plugin') return dirname(dir);
  return basename(dir) === 'plugins' && basename(dirname(dir)) === '.agents'
    ? dirname(dirname(dir))
    : dir;
}

function isListing(value: unknown): value is CodexListing {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    (value.path === null || typeof value.path === 'string') &&
    Array.isArray(value.plugins) &&
    value.plugins.every(
      (plugin: unknown) =>
        isRecord(plugin) &&
        typeof plugin.name === 'string' &&
        isRecord(plugin.source) &&
        typeof plugin.source.type === 'string' &&
        (plugin.source.type !== 'local' ||
          typeof plugin.source.path === 'string'),
    )
  );
}

// Decode the host document at the disk boundary, retaining extension fields.
function scannedRows(value: unknown): MarketplaceRecord[] {
  const decoded = decodePluginCatalog(value);
  if (decoded.state !== 'valid') return notServed();
  return decoded.data.marketplaces.map((row) => ({
    ...row,
    providerStatus: {
      claude: { ...row.providerStatus.claude },
      codex: { ...row.providerStatus.codex },
    },
  }));
}

// Only rows from the catalog decoder and the normalized cache store reach here.
function plugins(row: MarketplaceRecord): readonly PluginInfo[] {
  const values: unknown[] = Array.isArray(row.plugins) ? row.plugins : [];
  return values.filter(
    (value): value is PluginInfo =>
      isRecord(value) &&
      typeof value.name === 'string' &&
      isRecord(value.facets) &&
      isRecord(value.providerSupport),
  );
}

function mergePreserved(
  next: readonly MarketplaceRecord[],
  previous: StoredPluginCatalog | null,
): readonly MarketplaceRecord[] {
  if (previous?.version !== 2) return next;
  const priorById = new Map(previous.marketplaces.map((row) => [row.id, row]));
  const merged = next.map((row) => {
    const prior = priorById.get(row.id);
    if (!prior) return row;
    const saved = new Map(
      plugins(prior).map((plugin) => [
        plugin.name.toLowerCase(),
        plugin.facets.codexCompatibility,
      ]),
    );
    return {
      ...row,
      plugins: plugins(row).map((plugin) => {
        const compat = saved.get(plugin.name.toLowerCase());
        if (!compat || plugin.facets.codex || plugin.facets.codexCompatibility)
          return plugin;
        return {
          ...plugin,
          providerSupport: { ...plugin.providerSupport, codex: 'compat' },
          facets: { ...plugin.facets, codexCompatibility: compat },
        };
      }),
    };
  });
  // Enablement debt (CAN-9911): routed refresh carries managed rows forward
  // unscanned. Main retains curated sync, managed nudges and rescans.
  // The daemon sweeps retired copies after the refresh releases D3.
  return [
    ...merged,
    ...previous.marketplaces.filter((row) =>
      isManagedPluginMarketplaceId(row.id),
    ),
  ];
}

function decorate(
  catalog: StoredPluginCatalog,
  official: Map<string, CodexListing>,
  checkedAt: string,
): StoredPluginCatalog {
  return {
    ...catalog,
    marketplaces: catalog.marketplaces.map((row) => {
      const entry = official.get(row.id);
      if (!entry) return row;
      return {
        ...row,
        plugins: plugins(row).map((plugin) => {
          const root = plugin.facets.codex?.installLocation;
          if (plugin.facets.claude || !root) return plugin;
          const matches = entry.plugins.filter((p) => p.source.path === root);
          const summary = matches[0];
          if (
            matches.length !== 1 ||
            typeof summary.installed !== 'boolean' ||
            entry.plugins.filter((p) => p.name === summary.name).length !== 1
          )
            return plugin;
          const version = summary.localVersion ?? summary.version;
          const codex = {
            available: true,
            installed: summary.installed,
            ...(typeof summary.enabled === 'boolean' && {
              enabled: summary.enabled,
            }),
            ...(typeof version === 'string' && version && { version }),
          };
          return { ...plugin, globalInstallStatus: { checkedAt, codex } };
        }),
      };
    }),
  };
}

/** The `skills/list` fields the provider carry-over summary reads (CAN-9909). */
export interface CodexSkillsList {
  readonly skills: readonly {
    readonly name: string;
    readonly enabled: boolean;
    readonly scope?: string;
    readonly pluginId?: string | null;
  }[];
  readonly errors: readonly {
    readonly path: string;
    readonly message: string;
  }[];
}

/** Codex's `skills/list` answer, flattened; an unexpected entry is skipped. */
function codexSkillsList(value: unknown): CodexSkillsList {
  const skills: CodexSkillsList['skills'][number][] = [];
  const errors: CodexSkillsList['errors'][number][] = [];
  const data = isRecord(value) && Array.isArray(value.data) ? value.data : [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    for (const skill of Array.isArray(entry.skills) ? entry.skills : []) {
      if (
        !isRecord(skill) ||
        typeof skill.name !== 'string' ||
        typeof skill.enabled !== 'boolean'
      )
        continue;
      skills.push({
        name: skill.name,
        enabled: skill.enabled,
        ...(typeof skill.scope === 'string' && { scope: skill.scope }),
        ...((typeof skill.pluginId === 'string' || skill.pluginId === null) && {
          pluginId: skill.pluginId,
        }),
      });
    }
    for (const error of Array.isArray(entry.errors) ? entry.errors : []) {
      if (
        isRecord(error) &&
        typeof error.path === 'string' &&
        typeof error.message === 'string'
      )
        errors.push({ path: error.path, message: error.message });
    }
  }
  return { skills, errors };
}

/** Main's words for a share whose ref names no plugin of the marketplace. */
const SHARED_MARKETPLACE_NOT_NAMED =
  "This marketplace isn't added. The share doesn't name a plugin from it.";

export function createDaemonMarketplaceAddHost(options: {
  readonly dataRoot: string;
  readonly environment: Environment;
  readonly os: PlatformOperatingSystem;
  readonly store: PluginCacheStore;
  readonly launcher: MarketplaceAddLauncher;
  readonly lock: MarketplaceMutationLock;
  /** The gate the peer's index publications wait on (catalog-cache-writes). */
  readonly shareGate: ShareAdmissionGate;
  /** The daemon's plugin write host: update and remove attach themselves (CAN-9911 S3, S4). */
  readonly writeHost?: Partial<CoreCatalogPluginWriteHost>;
  /** Where add and refresh frames go, keyed by the write's key (CAN-9911 S1b). */
  readonly progress?: MarketplaceProgressHub;
}): Pick<
  CoreCatalogPluginWriteHost,
  'addMarketplace' | 'refreshMarketplaces' | 'updateMarketplace'
> & {
  /** CAN-9911 I2: the provider calls a built-in install makes. */
  readonly builtIn: Omit<DaemonPluginBuiltIn, 'bundledPluginsDir'>;
  readonly sourceHost: DaemonCatalogSourceHost;
  /** CAN-9909: Codex's home skills, for the provider carry-over summary. */
  readonly listCodexSkills: () => Promise<CodexSkillsList>;
} {
  const { dataRoot, launcher } = options;
  const codex = createCodexAdminClient({
    launch: launcher,
    clientInfo: { name: 'canopy-core-daemon', version: '1' },
    sharedMarketplaceGuardArgs: () =>
      sharedMarketplaceGuardArgs({
        environment: options.environment,
        os: options.os,
        dataDir: () => dataRoot,
      }),
  });
  // Codex's startup sync refreshes every unpinned Git marketplace. A listing
  // pins them all, an upgrade all but its target and a registration all but
  // its source's, so none refreshes ahead of the providerUpdates decision.
  const pinnedCodex = (target?: string, repo?: string): CodexAdminClient =>
    createCodexAdminClient({
      launch: launcher,
      clientInfo: { name: 'canopy-core-daemon', version: '1' },
      sharedMarketplaceGuardArgs: async () => {
        let config = '';
        const args = await sharedMarketplaceGuardArgs({
          environment: options.environment,
          os: options.os,
          dataDir: undefined,
          readConfig: async (file) => (config = await readFile(file, 'utf8')),
        });
        const url = normalizeMarketplaceSourceUrl(repo);
        // The add sends only the source: a same-remote table with a ref or
        // sparse set is another registration, and two plain ones are ambiguous.
        const matches = configuredGitMarketplaces(config).filter(
          ({ name, source, selects }) =>
            name === target ||
            (!!url &&
              !selects &&
              normalizeMarketplaceSourceUrl(source) === url),
        );
        const own = (matches.length === 1 ? matches : []).map(
          ({ name }) => `marketplaces.${name}.`,
        );
        return args.filter(
          (_, i) => !own.some((prefix) => args[i | 1]?.startsWith(prefix)),
        );
      },
    });
  // Main's addClaudeMarketplace: an "already added" refusal is a success.
  const claudeCommand = async (
    command: 'add' | 'update',
    repo: string,
    /** CAN-9985: a share-named source is fetched with Git LFS smudging off. */
    skipLfsSmudge = false,
  ): Promise<MarketplaceProviderOutcome> => {
    validateMarketplaceRepoInput(repo);
    const child = await launcher.launch({
      provider: 'claude',
      args: ['plugin', 'marketplace', command, repo],
      timeoutMs: PROVIDER_CLI_TIMEOUT_MS,
      ...(skipLfsSmudge && { environment: { GIT_LFS_SKIP_SMUDGE: '1' } }),
    });
    child.stdin.end();
    const [out, err, exit] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      child.exited,
    ]);
    if (exit.code === 0) return { accepted: true };
    const error = (err.trim() || out.trim() || 'Claude refused it.').slice(
      0,
      4096,
    );
    return {
      accepted:
        command === 'add' &&
        /already (added|exists|installed|registered)/i.test(error),
      error,
    };
  };
  // CAN-9911 A1: the share verdict of the add running now, read under the
  // marketplace lock and share gate before any provider effect.
  let sharedAdd:
    | {
        readonly repo: string;
        readonly verdict: 'named' | 'unknown';
        /** Set when named: refused as main, or a fresh checkout to clone. */
        readonly codex?: { readonly source: string; readonly clone: boolean };
      }
    | undefined;
  const sharedFor = (repo: string): typeof sharedAdd =>
    sharedAdd?.repo === repo ? sharedAdd : undefined;
  // CAN-10103: Codex never fetches a share-named source; it adds Canopy's
  // own checkout. An unknown record keeps the CAN-9985 refusal.
  const codexRegister = async (
    repo: string,
  ): Promise<MarketplaceProviderOutcome> => {
    const shared = sharedFor(repo);
    if (shared === undefined) return codexAdd(repo);
    if (!shared.codex?.clone)
      return { accepted: false, error: SHARED_MARKETPLACE_CODEX_REFUSAL };
    const folder = launcher.git
      ? await cloneSharedCodexCheckout(
          dataRoot,
          shared.codex.source,
          launcher.git,
        )
      : undefined;
    if (folder === undefined)
      return {
        accepted: false,
        error: SHARED_MARKETPLACE_CODEX_PREPARE_FAILURE,
      };
    return codexAdd(folder);
  };
  const codexAdd = async (
    repo: string,
  ): Promise<MarketplaceProviderOutcome> => {
    const added = (await pinnedCodex(undefined, repo).request(
      'marketplace/add',
      {
        source: repo,
      },
    )) as {
      marketplaceName?: string;
      alreadyAdded?: boolean;
    };
    return {
      accepted: true,
      ...(added.marketplaceName && { marketplaceName: added.marketplaceName }),
      ...(added.alreadyAdded && { alreadySatisfied: true }),
    };
  };
  const list = async (): Promise<{
    entries: CodexListing[];
    complete: boolean;
    checkedAt: string;
    error?: string;
  }> => {
    try {
      const value = await pinnedCodex().request('plugin/list', {
        cwds: null,
        marketplaceKinds: ['local'],
      });
      if (!isRecord(value) || !Array.isArray(value.marketplaces))
        throw new Error('Codex returned an invalid marketplace listing.');
      const entries = value.marketplaces.filter(isListing);
      return {
        entries,
        complete:
          entries.length === value.marketplaces.length &&
          Array.isArray(value.marketplaceLoadErrors) &&
          value.marketplaceLoadErrors.length === 0,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        entries: [],
        complete: false,
        checkedAt: new Date().toISOString(),
        error: safeDiagnostic(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  };
  // Main's resolveCodexPluginInstallRoots (CAN-9911 BF1, Ruling 22:25 Q2): a
  // registration `plugin/list` omits is read from `plugin/installed`; only a
  // local plugin inside its marketplace root with a Codex manifest counts.
  const withInstalled = async (
    listing: Awaited<ReturnType<typeof list>>,
    names: readonly (string | undefined)[],
  ): Promise<Awaited<ReturnType<typeof list>>> => {
    const missing = new Set(
      names.filter(
        (name): name is string =>
          !!name && !listing.entries.some((entry) => entry.name === name),
      ),
    );
    if (missing.size === 0 || listing.error) return listing;
    const value: unknown = await pinnedCodex()
      .request('plugin/installed', {
        cwds: null,
        installSuggestionPluginNames: null,
      })
      .catch(() => null);
    const found =
      isRecord(value) && Array.isArray(value.marketplaces)
        ? value.marketplaces.filter(isListing)
        : [];
    const added = await Promise.all(
      found
        .filter(({ name }) => missing.has(name))
        .map(async (entry): Promise<CodexListing> => {
          const root = listingRoot(entry.path);
          const plugins = await Promise.all(
            entry.plugins.map(async (plugin) => {
              if (!root || plugin.source.type !== 'local') return [];
              const path = resolve(root, plugin.source.path ?? '');
              const rel = relative(root, path);
              if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return [];
              const manifest = join(path, '.codex-plugin', 'plugin.json');
              return (await access(manifest).then(
                () => true,
                () => false,
              ))
                ? [{ ...plugin, source: { type: 'local', path } }]
                : [];
            }),
          );
          return { ...entry, plugins: plugins.flat() };
        }),
    );
    return { ...listing, entries: [...listing.entries, ...added] };
  };
  // The service serializes discovery through assembly under one mutation lock.
  let snapshot: Awaited<ReturnType<typeof list>>;
  let discovered: Map<string, MarketplaceScanSource>;
  const listingFacts = (
    outcome: MarketplaceProviderOutcome,
    entry?: CodexListing,
    listError?: string,
  ): MarketplaceScanRow['codex'] => {
    const name = outcome.marketplaceName;
    if (!outcome.accepted || !name || listError)
      return {
        accepted: false,
        locations: [],
        error: outcome.error ?? listError,
      };
    const locations = (entry?.plugins ?? []).flatMap(
      ({ name: pluginName, source }) =>
        source.type === 'local' && source.path && isAbsolute(source.path)
          ? [{ pluginName, installRoot: source.path }]
          : [],
    );
    return {
      accepted: true,
      marketplaceName: name,
      locations,
      ...(entry?.path && { marketplacePath: entry.path }),
      ...(locations.length === 0 && {
        error: 'No Codex plugins were detected.',
      }),
    };
  };
  const disk = createMarketplaceDiskScan(dataRoot);
  // CAN-9911 S3: explicit update. Share-named sources and structurally
  // invalid Codex retries (which need the source revision) stay with main.
  const updateScan = createMarketplaceUpdateScan({
    known: () => claudeKnown(options.environment),
    // Local kinds only, as main lists: omitted kinds add the remote catalog,
    // whose fetch can stall while the update holds both gates.
    codexList: async () =>
      (
        (await codex.request('plugin/list', {
          marketplaceKinds: ['local'],
        })) as {
          marketplaces?: CodexListing[];
        }
      ).marketplaces ?? [],
    disk,
  });
  const readCatalog = async (): Promise<StoredPluginCatalog | null> => {
    const read = await readPluginCatalogUnobservedAsync(
      join(dataRoot, 'plugins-cache.json'),
    );
    return read.state === 'absent'
      ? null
      : (read.data as unknown as StoredPluginCatalog);
  };
  const removal = marketplaceRemovalPorts(options);
  const service = createMarketplaceService({
    store: options.store,
    lock: options.lock,
    platform: options.os,
    ...(options.progress && { progress: options.progress }),
    providers: {
      register: (provider, repo) =>
        provider === 'claude'
          ? claudeCommand('add', repo, sharedFor(repo) !== undefined)
          : codexRegister(repo),
      update: createMarketplaceProviderUpdate({
        launcher,
        codex,
        pinned: pinnedCodex,
      }),
      async sourceRevision(source, via) {
        const remote = via === 'remote';
        const target = remote
          ? normalizeMarketplaceSourceUrl(source.sourceUrl)
          : source.checkout;
        if (
          remote &&
          typeof target === 'string' &&
          target !== safeSourceLocator(target)
        )
          return null;
        return typeof target === 'string'
          ? (launcher.sourceRevision?.(target, remote) ?? null)
          : null;
      },
      isStructuralCodexFailure,
      unregister: createMarketplaceProviderUnregister({ launcher, codex }),
    },
    scan: {
      readCatalog,
      normalizeRepo: (repo) => ({
        id: normalizeMarketplaceId(repo),
        sourceUrl: normalizeMarketplaceSourceUrl(repo),
      }),
      assemble: async ({ id, sourceUrl, outcomes }) => {
        // TRANSITIONAL (S1 Q1/Q3): before the catalog publish.
        throwIf(declineBeforeWrite([outcomes]));
        const known = await claudeKnown(options.environment);
        const knownEntry = known.find((entry) => entry.sourceUrl === sourceUrl);
        const name = outcomes.codex.marketplaceName;
        const listing =
          name && outcomes.codex.accepted
            ? await withInstalled(await list(), [name])
            : undefined;
        const codexRow = listingFacts(
          outcomes.codex,
          listing?.entries.find((item) => item.name === name),
          listing?.error,
        );
        const { claude } = outcomes;
        const { reply } = await disk.scan({
          phase: 'assemble',
          known,
          rows: [
            {
              id: knownEntry?.id ?? id,
              sourceUrl,
              ...(knownEntry && { knownEntry }),
              claude: {
                accepted: claude.accepted,
                ...(claude.error && { error: claude.error }),
              },
              codex: codexRow,
            },
          ],
        });
        const row =
          reply.phase === 'assemble'
            ? scannedRows(reply.catalog)[0]
            : undefined;
        return row ?? notServed();
      },
      updateFacts: async (id, existing) => {
        const facts = await updateScan.updateFacts(id, existing);
        if (
          facts &&
          (facts.codexStructurallyDeregistered ||
            (await shareMayName(facts.sourceUrl).catch(() => true)))
        )
          throw updateDeclined();
        return facts;
      },
      assembleUpdated: (input) => {
        throwIf(declineBeforeWrite([input.outcomes]));
        return updateScan.assembleUpdated(input);
      },
      scanBuiltIn: notServed,
      withoutProviders: removal.withoutProviders,
      async discoverSources() {
        const [known, cache, listing] = await Promise.all([
          claudeKnown(options.environment),
          readCatalog(),
          list(),
        ]);
        snapshot = listing;
        const managed = new Set(
          cache?.marketplaces
            .filter((row) => isManagedPluginMarketplaceId(row.id))
            .map((row) => row.installLocation),
        );
        for (const entry of known)
          if (managed.has(entry.installLocation)) entry.managed = true;
        const listings = listing.entries.flatMap(({ name, path }, index) => {
          if (name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME) return [];
          const installedRoot = listingRoot(path);
          return installedRoot && managed.has(installedRoot)
            ? []
            : [{ name, index, installedRoot }];
        });
        const { reply } = await disk.scan({
          phase: 'discover',
          known,
          listings,
        });
        if (reply.phase !== 'discover') return notServed();
        discovered = new Map(
          reply.sources.map((source) => [source.id, source]),
        );
        return Promise.all(
          reply.sources.map(async (source) => {
            const {
              id,
              knownId,
              codexMarketplaceName: name,
              sourceUrl,
              sourceType,
            } = source;
            const existing =
              cache?.version === 2
                ? cache.marketplaces.find((row) => row.id === id)
                : undefined;
            const status = existing?.providerStatus.codex;
            const invalid = status?.structurallyInvalidAtRevision;
            const root = source.codexInstalledRoot;
            const metadata: unknown =
              invalid && root
                ? await readFile(
                    join(root, '.codex-marketplace-install.json'),
                    'utf8',
                  )
                    .then(JSON.parse)
                    .catch(() => null)
                : null;
            return {
              ...source,
              registered: {
                claude: !!knownId,
                codex: !!name || status?.accepted === true,
              },
              claudeMarketplaceName: knownId,
              checkout:
                known.find((entry) => entry.id === knownId)?.installLocation ??
                existing?.installLocation,
              codexScanOnly: source.codexScanOnly || sourceType === 'codex',
              codexUpgradeable: ![
                'codex',
                'local',
                'directory',
                'builtin',
                'curated',
              ].includes(normalizeMarketplaceSourceType(sourceType, sourceUrl)),
              codexStructurallyInvalidAtRevision:
                typeof invalid === 'string' ? invalid : undefined,
              codexStructuralError: status?.error,
              codexRevision:
                isRecord(metadata) &&
                typeof metadata.source === 'string' &&
                typeof metadata.revision === 'string'
                  ? metadata.revision
                  : null,
            };
          }),
        );
      },
      async scanAll({ rechecked, includeCodexOfficialStatus }) {
        throwIf(declineBeforeWrite(rechecked.map((check) => check.outcomes)));
        const known = await claudeKnown(options.environment);
        const touched = rechecked.filter(
          (check) => !check.codexUntouched && check.outcomes.codex.accepted,
        );
        const current = touched.length
          ? await withInstalled(
              await list(),
              touched.map(
                ({ source, outcomes }) =>
                  outcomes.codex.marketplaceName ??
                  discovered.get(source.id)?.codexMarketplaceName ??
                  source.id,
              ),
            )
          : snapshot;
        const official = new Map<string, CodexListing>();
        const inputs = rechecked.map(
          ({ source, outcomes, codexUntouched }): MarketplaceScanRow => {
            const facts = discovered.get(source.id);
            if (!facts) return notServed();
            const { id, sourceUrl, sourceType, codexInstalledRoot } = facts;
            const knownEntry =
              known.find(
                (entry) =>
                  entry.id === facts.knownId ||
                  (!source.codexScanOnly && entry.sourceUrl === sourceUrl),
              ) ??
              (facts.v1InstallLocation && facts.v1LastUpdated
                ? {
                    id,
                    sourceUrl,
                    sourceType: facts.v1SourceType,
                    installLocation: facts.v1InstallLocation,
                    lastUpdated: facts.v1LastUpdated,
                  }
                : undefined);
            const outcome = outcomes.codex;
            const name =
              outcome.marketplaceName ??
              facts.codexMarketplaceName ??
              (outcome.accepted ? id : undefined);
            const listing = codexUntouched ? snapshot : current;
            const entry = listing.entries.find((item) => item.name === name);
            if (
              includeCodexOfficialStatus &&
              codexUntouched &&
              listing.complete &&
              entry &&
              entry.name === id &&
              listingRoot(entry.path) &&
              OFFICIAL_CODEX_CATALOGS.has(id) &&
              listing.entries.filter((item) => item.name === id).length === 1
            )
              official.set(id, entry);
            const codex = listingFacts(
              { ...outcome, marketplaceName: name },
              entry,
              listing.error,
            );
            const invalid =
              outcome.structurallyInvalidAtRevision ??
              (isStructuralCodexFailure(outcome.error) ||
              (outcome.accepted && entry?.plugins.length === 0)
                ? outcome.structuralFailureRevision
                : undefined) ??
              (codex.locations.length
                ? undefined
                : outcome.structuralRevisionFallback);
            return {
              id,
              sourceUrl,
              sourceType,
              knownEntry,
              claude: outcomes.claude,
              codexInstalledRoot,
              codex: {
                ...codex,
                marketplaceName: name,
                installLocation:
                  listingRoot(entry?.path ?? null) ?? codexInstalledRoot,
                structurallyInvalidAtRevision: invalid,
              },
            };
          },
        );
        const { reply } = await disk.scan({
          phase: 'assemble',
          known,
          rows: inputs,
        });
        if (reply.phase !== 'assemble') return notServed();
        const checkedAt = snapshot.checkedAt;
        return {
          marketplaces: scannedRows(reply.catalog),
          decorate: (catalog): StoredPluginCatalog =>
            decorate(catalog, official, checkedAt),
        };
      },
      mergePreserved,
    },
    identities: removal.identities,
    readIndex: removal.readIndex,
    prune: removal.prune,
    parseGitHubRepo: parseCatalogSourceRepo,
    listSources: () =>
      listDaemonCatalogSources(dataRoot, (id) => service.refreshState(id)),
  });
  // A share may name it (CAN-9985): main fetches those without Git LFS.
  const shareMayName = async (repo?: string): Promise<boolean> => {
    const index = await readPluginCacheIndexAsync(
      join(dataRoot, 'plugin-cache-index.json'),
    );
    if (index.state === 'absent') return false;
    const shared = Object.keys(index.data.shared ?? {});
    if (repo === undefined)
      return index.data.sharedUnknown === true || shared.length > 0;
    const rows = (await readCatalog())?.marketplaces ?? [];
    return (
      index.data.sharedUnknown === true ||
      (shared.length > 0 &&
        sharedKeysNameMarketplace(
          shared,
          repo,
          rows.map(({ id, sourceUrl }) => ({ id, sourceUrl: sourceUrl ?? '' })),
        ))
    );
  };
  // Main's marketplaceShareVerdict for an add of `repo` (CAN-9985): a local
  // folder is never fetched; a record that can't say reads as unknown.
  const shareVerdict = async (
    repo: string,
  ): Promise<'plain' | 'named' | 'unknown'> => {
    if (isAbsolute(repo.trim())) return 'plain';
    try {
      const index = await readPluginCacheIndexAsync(
        join(dataRoot, 'plugin-cache-index.json'),
      );
      if (index.state === 'absent') return 'plain';
      if (index.data.sharedUnknown === true) return 'unknown';
      const shared = Object.keys(index.data.shared ?? {});
      if (shared.length === 0) return 'plain';
      if (repo.trim() === '') return 'unknown';
      const rows = (await readCatalog())?.marketplaces ?? [];
      return sharedKeysNameMarketplace(
        shared,
        repo,
        rows.map(({ id, sourceUrl }) => ({ id, sourceUrl: sourceUrl ?? '' })),
      )
        ? 'named'
        : 'plain';
    } catch {
      return 'unknown';
    }
  };
  const declined = (
    code:
      | typeof CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached
      | typeof CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      code,
      message: 'This marketplace change is handled by the desktop app.',
      retry: { kind: 'never' },
    });
  // CAN-9911 A2, main's recordMarketplaceShare: a share's add records the
  // plugin its ref names before the verdict below reads it, so the add and
  // every later update fetch with Git LFS off. Only adds. A ref that doesn't
  // name `repo` is refused in main's words, without the address, before any
  // fetch. A damaged index goes back to main, which refills it from the
  // catalog; a publication that fails rejects the add, so nothing is fetched.
  const recordShare = async (
    fromShare: unknown,
    repo: string,
  ): Promise<{ success: false; error: string } | undefined> => {
    let key: string | undefined;
    try {
      key = sharedPluginKey(normalizeShareablePluginRef(fromShare));
    } catch {
      key = undefined;
    }
    if (key === undefined || !sharedKeysNameMarketplace([key], repo, []))
      return { success: false, error: SHARED_MARKETPLACE_NOT_NAMED };
    const expected = await options.store.token();
    const read = await readPluginCacheIndexAsync(
      join(dataRoot, 'plugin-cache-index.json'),
    );
    if (read.state === 'valid' && read.recovered !== undefined)
      throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined);
    const index: PluginCacheIndex =
      read.state === 'absent' ? { version: 1, entries: {} } : read.data;
    if (index.shared?.[key] !== undefined) return undefined;
    try {
      await options.store.publishPair({
        form: 'host',
        expected,
        index: { ...index, shared: { ...index.shared, [key]: {} } },
      });
    } catch (error) {
      // A catalog publish moved the token, so nothing was written: main
      // records and adds, serialised by its own mutation queue.
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === WORKER_CATALOG_CACHE_CODES.stale
      )
        throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined);
      throw error;
    }
    return undefined;
  };
  // A host that cannot run the CLIs is hostless for every add, refresh, update.
  const assertRuns = (): void => {
    try {
      launcher.assertAvailable(['claude', 'codex']);
    } catch {
      throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached);
    }
  };
  // Shares are checked under the marketplace lock and the share gate peer
  // index publications wait on, until the work settles. A share decline is
  // that add's or refresh's alone (hostDeclined): main runs it with Git LFS
  // off and never marks the session hostless.
  const admitted = <T>(
    repo: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> =>
    options.lock.run(() =>
      options.shareGate.run(async () => {
        if (await shareMayName(repo).catch(() => true))
          throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined);
        return work();
      }),
    );
  const removeMarketplace = createDaemonMarketplaceRemove({
    remove: (request) => service.pluginWriteHost().removeMarketplace(request),
    assertAvailable: () => launcher.assertAvailable(['claude', 'codex']),
    readCatalog,
    shareMayName,
    lock: options.lock,
    shareGate: options.shareGate,
  });
  if (options.writeHost)
    options.writeHost.removeMarketplace = removeMarketplace;
  const sources = service.sourceHost();
  const host: Pick<
    CoreCatalogPluginWriteHost,
    'addMarketplace' | 'refreshMarketplaces' | 'updateMarketplace'
  > = {
    // Check shares after queued mutations finish. The service re-enters this lock.
    refreshMarketplaces: async (request) => {
      assertRuns();
      return admitted(undefined, () =>
        service.pluginWriteHost().refreshMarketplaces(request),
      );
    },
    // CAN-9911 A1: a share-named add is served too, as main runs it: Claude
    // fetches with Git LFS off, Codex adds Canopy's first strict checkout.
    // A checkout main already holds, or a launcher with no Git port, goes back
    // to main; a Git that can't run fails the checkout (Codex's refusal).
    addMarketplace: async ({ repo, fromShare, operation }) => {
      assertRuns();
      return options.lock.run(() =>
        options.shareGate.run(async () => {
          const refused =
            fromShare === undefined
              ? undefined
              : await recordShare(fromShare, repo);
          if (refused) return refused;
          const verdict = await shareVerdict(repo);
          let codex: { source: string; clone: boolean } | undefined;
          if (verdict === 'named') {
            const source = normalizeMarketplaceSourceUrl(repo);
            const plan = await planSharedCodexCheckout(dataRoot, source).catch(
              () => 'main' as const,
            );
            if (plan === 'main' || (plan === 'clone' && !launcher.git))
              throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined);
            codex = { source, clone: plan === 'clone' };
          }
          sharedAdd =
            verdict === 'plain'
              ? undefined
              : { repo, verdict, ...(codex && { codex }) };
          try {
            return await service.add(repo, {
              operationId: operation?.operationId ?? randomUUID(),
              scope: operation?.scope ?? 'core.catalog.pluginMarketplace.add',
            });
          } finally {
            sharedAdd = undefined;
          }
        }),
      );
    },
    updateMarketplace: async ({ id, operation }) => {
      // TRANSITIONAL (S1 Q3): main merges `plugin/installed` for these.
      if (OFFICIAL_CODEX_CATALOGS.has(id))
        throw handBack('codexOfficialCatalog');
      // Main scans the bundled built-in marketplace.
      const runs =
        !isBuiltInPluginMarketplaceId(id) &&
        (await Promise.resolve()
          .then(() => launcher.assertAvailable(['claude', 'codex']))
          .then(
            () => true,
            () => false,
          ));
      if (!runs && !isBuiltInPluginMarketplaceId(id)) assertRuns();
      if (!runs) throw updateDeclined();
      // As add: the share check in updateFacts runs under the share gate
      // every peer index publication waits on, until the update settles.
      return options.lock.run(() =>
        options.shareGate.run(() =>
          service.update(id, {
            operationId: operation?.operationId ?? randomUUID(),
            scope: operation?.scope ?? 'core.catalog.pluginMarketplace.update',
          }),
        ),
      );
    },
  };
  if (options.writeHost)
    options.writeHost.updateMarketplace = host.updateMarketplace;
  return {
    ...host,
    // CAN-9911 L5: the source op's add and delete under add's and remove's
    // admission; the delete's guard runs in the lock before the remove.
    sourceHost: {
      assertRuns,
      listSources: sources.listSources,
      addGitSource: async (repository) => {
        assertRuns();
        return admitted(repository, () => sources.addGitSource(repository));
      },
      ...createCatalogSourceDeleteHost({
        lock: options.lock,
        listSources: sources.listSources,
        readCatalog,
        remove: ({ id, providers }) =>
          removeMarketplace({ id, providers: [...providers] }),
      }),
    },
    // Main's carry-over `skills/list` over the user's home; pinned, so a
    // listing refreshes no marketplace.
    listCodexSkills: async () =>
      codexSkillsList(
        await pinnedCodex().request('skills/list', {
          cwds: [homedir()],
          forceReload: true,
        }),
      ),
    builtIn: {
      // Main's execPluginCli: Claude's own words, bounded.
      claude: async (args) => {
        const child = await launcher.launch({
          provider: 'claude',
          args,
          timeoutMs: PROVIDER_CLI_TIMEOUT_MS,
        });
        child.stdin.end();
        const [stdout, stderr, exit] = await Promise.all([
          text(child.stdout),
          text(child.stderr),
          child.exited,
        ]);
        return { code: exit.code, stdout, stderr };
      },
      // Main's listCodexPlugins: local kinds only.
      listCodexPlugins: async () =>
        (await pinnedCodex().request('plugin/list', {
          cwds: null,
          marketplaceKinds: ['local'],
        })) as CodexPluginList,
    },
  };
}
