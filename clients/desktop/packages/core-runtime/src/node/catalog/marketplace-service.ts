import { randomUUID } from 'node:crypto';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  WORKER_CATALOG_CACHE_CODES,
  CatalogPluginMarketplaceAddResultSchema,
  CatalogPluginMarketplaceRemoveResultSchema,
  CatalogPluginMarketplaceUpdateResultSchema,
  type CatalogPluginMarketplaceRemoveResult,
  type CatalogPluginMarketplaceUpdateResult,
  CatalogPluginMarketplaceRefreshResultSchema,
  type CatalogMarketplaceOperationProgress,
  type CatalogPluginMarketplaceAddResult,
  type CatalogPluginMarketplaceRefreshResult,
} from '@canopy/protocol/canopy-core';
import {
  findSecretSpans,
  redactSecrets,
} from '@canopy/protocol/secret-redaction';
import { CanopyOperationError } from '../../runtime/errors';
import {
  CatalogHostRefusedError,
  isLegacyCodexChatPluginMarketplace,
  type CatalogSourceRecord,
  type CatalogRefreshOutcome,
  type CatalogRefreshPlan,
  type CoreCatalogHost,
  type GitHubRepositoryParser,
} from './host';
import { createCatalogSourceDeleteHost } from './catalog-source-delete-host';
import {
  createMarketplaceCopyRetirementPort,
  publishCatalogRetiringCopies,
  readClaudeEntryIdentities,
  type ClaudeIdentityPort,
  type PluginCopyIndex,
  type PluginCopyPlan,
} from './plugin-copy-retirement';
import {
  BUILT_IN_RESOURCES_MISSING,
  claudeRemovalAlreadyAbsent,
  planMarketplaceUpdateLegs,
  providerRemovalOf,
  type ClaudeUpdateLeg,
  type CodexUpdateLeg,
  type MarketplaceProviderRemoval,
  type MarketplaceUpdateFacts,
} from './marketplace-removal';
import {
  isBuiltInPluginMarketplaceId,
  protectedPluginMarketplaceRefusal,
  isManagedPluginMarketplaceId,
} from './plugin-write-security';
import type { MarketplaceProgressHub } from './marketplace-progress';
import type { PluginCacheStore } from './plugin-cache-store';
import type { MarketplaceProviderName } from './provider-launch';
import type { CoreCatalogPluginWriteHost } from './plugin-write-host';

export type MarketplaceProvider = MarketplaceProviderName;

export interface MarketplaceMutationLock {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

export interface MarketplaceProviderOutcome {
  readonly accepted: boolean;
  readonly error?: string;
  readonly alreadySatisfied?: boolean;
  readonly marketplaceName?: string;
  readonly structurallyInvalidAtRevision?: string;
  readonly structuralRevisionFallback?: string;
  readonly structuralFailureRevision?: string;
}

export interface MarketplaceProviderStatus {
  readonly accepted: boolean;
  readonly pluginCount: number;
  readonly marketplaceName?: string;
  readonly error?: string;
  readonly [key: string]: unknown;
}

export interface MarketplaceRecord {
  readonly id: string;
  readonly name: string;
  readonly sourceUrl?: string;
  readonly validProviders: readonly MarketplaceProvider[];
  readonly providerStatus: Readonly<
    Record<MarketplaceProvider, MarketplaceProviderStatus>
  >;
  readonly [key: string]: unknown;
}

export interface StoredPluginCatalog {
  readonly version: number;
  readonly lastRefreshed?: string;
  readonly lastProviderRefreshAt?: string;
  readonly marketplaces: readonly MarketplaceRecord[];
}

export interface MarketplaceProviderPort {
  unregister(
    provider: MarketplaceProvider,
    name: string,
  ): Promise<MarketplaceProviderOutcome>;
  register(
    provider: MarketplaceProvider,
    repo: string,
    options?: { readonly refresh?: boolean },
  ): Promise<MarketplaceProviderOutcome>;
  update(
    provider: MarketplaceProvider,
    marketplaceName: string,
    caller?: 'refresh',
  ): Promise<MarketplaceProviderOutcome>;
  sourceRevision?(
    source: MarketplaceRefreshSource,
    via: 'claude-checkout' | 'remote',
  ): Promise<string | null>;
  isStructuralCodexFailure?(error: string | undefined): boolean;
}

export interface MarketplaceRefreshSource {
  readonly id: string;
  readonly sourceUrl: string;
  readonly registered: Readonly<Record<MarketplaceProvider, boolean>>;
  readonly claudeMarketplaceName?: string;
  readonly codexMarketplaceName?: string;
  readonly codexScanOnly?: boolean;
  readonly codexUpgradeable?: boolean;
  readonly codexStructurallyInvalidAtRevision?: string;
  readonly codexStructuralError?: string;
  readonly codexRevision?: string | null;
  readonly [key: string]: unknown;
}

export interface MarketplaceRecheck {
  readonly source: MarketplaceRefreshSource;
  readonly outcomes: Readonly<
    Record<MarketplaceProvider, MarketplaceProviderOutcome>
  >;
  readonly codexUntouched: boolean;
}

export interface MarketplaceScanResult {
  readonly marketplaces: readonly MarketplaceRecord[];
  readonly decorate?: (catalog: StoredPluginCatalog) => StoredPluginCatalog;
}

export interface MarketplaceScanPort {
  readCatalog(): Promise<StoredPluginCatalog | null>;
  updateFacts(
    id: string,
    existing: MarketplaceRecord | null,
  ): Promise<MarketplaceUpdateFacts | null>;
  assembleUpdated(input: {
    readonly id: string;
    readonly existing: MarketplaceRecord | null;
    readonly facts: MarketplaceUpdateFacts;
    readonly outcomes: Readonly<
      Record<MarketplaceProvider, MarketplaceProviderOutcome>
    >;
  }): Promise<MarketplaceRecord>;
  scanBuiltIn(): Promise<MarketplaceRecord | null>;
  withoutProviders(
    record: MarketplaceRecord,
    removed: readonly MarketplaceProvider[],
  ): MarketplaceRecord;
  discoverSources(): Promise<readonly MarketplaceRefreshSource[]>;
  normalizeRepo(repo: string): {
    readonly id: string;
    readonly sourceUrl: string;
  };
  assemble(input: {
    readonly id: string;
    readonly repo: string;
    readonly sourceUrl: string;
    readonly outcomes: Readonly<
      Record<MarketplaceProvider, MarketplaceProviderOutcome>
    >;
  }): Promise<MarketplaceRecord>;
  scanAll(input: {
    readonly providerUpdates: boolean;
    readonly includeCodexOfficialStatus: boolean;
    readonly rechecked: readonly MarketplaceRecheck[];
  }): Promise<MarketplaceScanResult>;
  mergePreserved?(
    next: readonly MarketplaceRecord[],
    previous: StoredPluginCatalog | null,
  ): readonly MarketplaceRecord[];
}

export interface MarketplaceOperationContext {
  readonly operationId: string;
  readonly scope: string;
}

export interface MarketplaceRefreshState {
  readonly running: boolean;
  readonly generation: number;
  readonly operationId: string | null;
}

export interface MarketplaceSelectionPrunePort {
  scheduleForMarketplace(marketplaceId: string): void;
}

export interface MarketplaceServiceOptions {
  readonly identities: ClaudeIdentityPort;
  readonly readIndex: () => Promise<PluginCopyIndex>;
  readonly platform: NodeJS.Platform;
  readonly prune: MarketplaceSelectionPrunePort;
  readonly productName?: string;
  readonly store: PluginCacheStore;
  readonly scan: MarketplaceScanPort;
  readonly providers: MarketplaceProviderPort;
  readonly lock: MarketplaceMutationLock;
  readonly parseGitHubRepo: GitHubRepositoryParser;
  readonly listSources: () => Promise<CatalogSourceRecord[]>;
  readonly progress?: MarketplaceProgressHub;
}

export type MarketplacePluginWriteHost = Pick<
  CoreCatalogPluginWriteHost,
  'refreshMarketplaces' | 'removeMarketplace'
>;

type MarketplaceSourceHost = Pick<
  CoreCatalogHost,
  'listSources' | 'refreshSources' | 'addGitSource' | 'deleteSource'
>;

interface MarketplaceRefreshRequest {
  readonly providerUpdates?: 'always' | 'if-stale';
  readonly includeCodexOfficialStatus?: boolean;
}

export interface MarketplaceService {
  sourceHost(): MarketplaceSourceHost;
  update(
    id: string,
    context: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceUpdateResult>;
  add(
    repo: string,
    context: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceAddResult>;
  refreshState(sourceId?: string): MarketplaceRefreshState;
  pluginWriteHost(): MarketplacePluginWriteHost;
}

export const NO_PROVIDER_DETECTED_PREFIX =
  'No Claude or Codex plugins were detected in that repository.';
export const V1_MIGRATION_REFUSAL =
  'Unable to migrate the version 1 plugin cache because provider revalidation failed for every marketplace.';
export const MARKETPLACE_PROVIDER_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;

const PROVIDERS: readonly MarketplaceProvider[] = ['claude', 'codex'];
const SOURCE_UPSERT_SCOPE = 'core.catalog.source.upsert';
const RECHECK_CONCURRENCY = 4;
const CODEX_ONLY_MESSAGE = 'Marketplace is available only through Codex.';

function hasValidProvider(
  row: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return Array.isArray(row?.validProviders) && row.validProviders.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_LOCATOR_LENGTH = 512;
const MAX_DIAGNOSTIC_LENGTH = 1024;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;

function maskSecretSpans(text: string): string {
  let masked = '';
  let at = 0;
  for (const span of findSecretSpans(text)) {
    masked += `${text.slice(at, span.start)}<redacted>`;
    at = span.end;
  }
  return masked + text.slice(at);
}

export function safeSourceLocator(locator: string): string {
  let text = locator.trim();
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.username = '';
    }
    url.password = '';
    url.search = '';
    url.hash = '';
    text = url.href;
  } catch {
    text = text.replace(URL_USERINFO, '$1').replace(/[?#][\s\S]*$/, '');
  }
  return maskSecretSpans(text).slice(0, MAX_LOCATOR_LENGTH);
}

export function safeDiagnostic(message: string): string {
  return redactSecrets(message.replace(URL_USERINFO, '$1')).slice(
    0,
    MAX_DIAGNOSTIC_LENGTH,
  );
}

function safeOutcome(
  outcome: MarketplaceProviderOutcome,
): MarketplaceProviderOutcome {
  return outcome.error === undefined
    ? outcome
    : { ...outcome, error: safeDiagnostic(outcome.error) };
}

function isLocalSourcePath(locator: string): boolean {
  return /^(?:\/(?!\/)|~(?:[\\/]|$)|[A-Za-z]:[\\/]|\\\\)/.test(locator);
}

function safeRow(row: MarketplaceRecord): MarketplaceRecord {
  const status = (provider: MarketplaceProvider): MarketplaceProviderStatus => {
    const current = row.providerStatus[provider];
    return typeof current.error === 'string'
      ? { ...current, error: safeDiagnostic(current.error) }
      : current;
  };
  return {
    ...row,
    ...(typeof row.sourceUrl === 'string' && !isLocalSourcePath(row.sourceUrl)
      ? { sourceUrl: safeSourceLocator(row.sourceUrl) }
      : {}),
    providerStatus: { claude: status('claude'), codex: status('codex') },
  };
}

function isHandBack(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined
  );
}

function isStale(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === WORKER_CATALOG_CACHE_CODES.stale
  );
}

function providerSummary(status: MarketplaceProviderStatus): string {
  if (status.accepted && status.pluginCount === 0)
    return 'accepted, 0 plugins detected';
  if (!status.accepted && status.error) return `rejected (${status.error})`;
  if (!status.accepted) return 'rejected';
  return `${String(status.pluginCount)} plugins detected`;
}

function isExternal(marketplace: {
  readonly id: string;
  readonly name?: string;
  readonly sourceUrl?: string;
}): boolean {
  return (
    !isManagedPluginMarketplaceId(marketplace.id) &&
    !isLegacyCodexChatPluginMarketplace(marketplace)
  );
}

async function settleProvider(
  work: () => Promise<MarketplaceProviderOutcome>,
): Promise<MarketplaceProviderOutcome> {
  try {
    return safeOutcome(await work());
  } catch (error) {
    return { accepted: false, error: safeDiagnostic(errorMessage(error)) };
  }
}

function recheckKey(
  source: MarketplaceRefreshSource,
  names: Readonly<Record<MarketplaceProvider, string>>,
): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  };
  return JSON.stringify(canonical({ source, names }));
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

interface RowPublication<T> {
  readonly catalog: StoredPluginCatalog;
  readonly retirement?: PluginCopyPlan | null;
  readonly value: (committed: StoredPluginCatalog) => T;
}

type UpdateSettlement =
  | { readonly committed: MarketplaceRecord }
  | { readonly refused: CatalogPluginMarketplaceUpdateResult };

type AddOutcome =
  | {
      readonly kind: 'added';
      readonly result: CatalogPluginMarketplaceAddResult;
    }
  | {
      readonly kind: 'rejected';
      readonly result: CatalogPluginMarketplaceAddResult;
    };

export function createMarketplaceService(
  options: MarketplaceServiceOptions,
): MarketplaceService {
  let generation = 0;
  let runningOperation: string | null = null;
  let runningIds: ReadonlySet<string> | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const mutate = <T>(work: () => Promise<T>): Promise<T> =>
    enqueue(() => options.lock.run(work));

  const report = (
    context: MarketplaceOperationContext | undefined,
    progress: CatalogMarketplaceOperationProgress,
  ): void => {
    if (context === undefined) return;
    options.progress?.emit(
      context.scope,
      context.operationId,
      {
        ...progress,
        message: safeDiagnostic(progress.message),
        ...(progress.repo !== undefined
          ? { repo: safeSourceLocator(progress.repo) }
          : {}),
      },
      progress.operation === 'refresh' ? generation : undefined,
    );
  };

  const publishFresh = async <
    T extends {
      readonly catalog: StoredPluginCatalog;
      readonly retirement?: PluginCopyPlan | null;
    },
  >(
    build: () => Promise<
      | { readonly publish: false; readonly reason: string }
      | (T & {
          readonly publish: true;
          readonly advanceProviderStamp: boolean;
          readonly allowLegacy: boolean;
        })
    >,
  ): Promise<
    | (T & {
        readonly published: true;
        readonly committed: StoredPluginCatalog;
      })
    | { readonly published: false; readonly reason: string }
  > => {
    for (let attempt = 0; ; attempt += 1) {
      const expected = await options.store.token();
      const built = await build();
      if (!built.publish) return { published: false, reason: built.reason };
      try {
        const publication = built.retirement
          ? await publishCatalogRetiringCopies(options.store, {
              expected,
              plan: built.retirement,
              catalog: built.catalog,
            })
          : await options.store.publish({
              form: 'host',
              catalog: built.catalog,
              expected,
              advanceProviderStamp: built.advanceProviderStamp,
              allowLegacy: built.allowLegacy,
            });
        const committed = (publication.committedCatalog ??
          built.catalog) as StoredPluginCatalog;
        return { ...built, published: true, committed };
      } catch (error) {
        if (isStale(error) && attempt === 0) continue;
        throw error;
      }
    }
  };

  const addUnlocked = async (
    repo: string,
    context: MarketplaceOperationContext,
  ): Promise<AddOutcome> => {
    const { id, sourceUrl } = options.scan.normalizeRepo(repo);
    const step = (
      status: CatalogMarketplaceOperationProgress['status'],
      currentStep: number,
      message: string,
      marketplaceId = id,
    ): void =>
      report(context, {
        operation: 'add',
        status,
        currentStep,
        totalSteps: 3,
        marketplaceId,
        repo: sourceUrl,
        message,
      });
    await options.store.assertCurrent();
    step('running', 1, 'Registering marketplace with Claude and Codex...');
    const [claude, codex] = await Promise.all(
      PROVIDERS.map((provider) =>
        settleProvider(() => options.providers.register(provider, repo)),
      ),
    );
    const outcomes = { claude, codex };
    step('running', 2, 'Scanning detected plugins...');
    let marketplace: MarketplaceRecord | undefined;
    const published = await publishFresh(async () => {
      marketplace = await options.scan.assemble({
        id,
        repo,
        sourceUrl,
        outcomes,
      });
      if (marketplace.validProviders.length === 0)
        return {
          publish: false,
          reason: `${NO_PROVIDER_DETECTED_PREFIX} Claude: ${providerSummary(
            marketplace.providerStatus.claude,
          )}. Codex: ${providerSummary(marketplace.providerStatus.codex)}.`,
        };
      step('running', 3, 'Saving marketplace...', marketplace.id);
      const current = await options.scan.readCatalog();
      const added = marketplace;
      const marketplaces =
        current?.version === 2
          ? current.marketplaces.filter((entry) => entry.id !== added.id)
          : [];
      return {
        publish: true,
        catalog: {
          version: 2,
          lastRefreshed: new Date().toISOString(),
          marketplaces: [...marketplaces, added],
        },
        advanceProviderStamp: false,
        allowLegacy: false,
      };
    });
    if (!published.published) {
      step('error', 2, 'No Claude or Codex plugins were detected.');
      return {
        kind: 'rejected',
        result: { success: false, error: published.reason },
      };
    }
    if (!marketplace) throw new Error('Missing published marketplace.');
    const saved = marketplace;
    const committed =
      (await options.scan.readCatalog())?.marketplaces.find(
        (entry) => entry.id === saved.id,
      ) ?? saved;
    step('complete', 3, 'Marketplace added.', committed.id);
    return {
      kind: 'added',
      result: CatalogPluginMarketplaceAddResultSchema.parse({
        success: true,
        data: {
          marketplace: committed,
          providerOutcomes: committed.providerStatus,
        },
      }),
    };
  };

  const addOutcome = async (
    repo: string,
    context: MarketplaceOperationContext,
  ): Promise<AddOutcome> => {
    try {
      return await mutate(() => addUnlocked(repo, context));
    } catch (error) {
      if (isHandBack(error)) throw error;
      report(context, {
        operation: 'add',
        status: 'error',
        message: errorMessage(error),
      });
      throw error;
    }
  };

  const add = async (
    repo: string,
    context: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceAddResult> => {
    try {
      return (await addOutcome(repo, context)).result;
    } catch (error) {
      if (isHandBack(error)) throw error;
      return { success: false, error: errorMessage(error) };
    }
  };

  const shouldRunProviderUpdates = (
    mode: 'always' | 'if-stale' | 'never',
    current: StoredPluginCatalog | null,
  ): boolean => {
    if (mode === 'never') return false;
    if (mode === 'always') return true;
    const last =
      current?.version === 2 && current.lastProviderRefreshAt
        ? Date.parse(current.lastProviderRefreshAt)
        : Number.NaN;
    return (
      !Number.isFinite(last) ||
      Date.now() - last > MARKETPLACE_PROVIDER_REFRESH_TTL_MS
    );
  };

  const registeredNames = (
    source: MarketplaceRefreshSource,
    catalog: StoredPluginCatalog | null,
  ): Readonly<Record<MarketplaceProvider, string>> => {
    const existing =
      catalog?.version === 2
        ? catalog.marketplaces.find((entry) => entry.id === source.id)
        : undefined;
    const stored = (provider: MarketplaceProvider): string | undefined => {
      const name = existing?.providerStatus[provider]?.marketplaceName;
      return typeof name === 'string' && name ? name : undefined;
    };
    return {
      claude: source.claudeMarketplaceName || stored('claude') || source.id,
      codex:
        stored('codex') ||
        existing?.name ||
        source.codexMarketplaceName ||
        source.id,
    };
  };

  const recheckProviders = async (
    source: MarketplaceRefreshSource,
    providerUpdates: boolean,
    names: Readonly<Record<MarketplaceProvider, string>>,
  ): Promise<MarketplaceRecheck> => {
    const satisfied: MarketplaceProviderOutcome = {
      accepted: true,
      alreadySatisfied: true,
    };
    const claudeRegistered = source.registered.claude;
    const codexScanOnly = !claudeRegistered && source.codexScanOnly === true;
    const claudePromise: Promise<MarketplaceProviderOutcome> = claudeRegistered
      ? providerUpdates
        ? settleProvider(() =>
            options.providers.update('claude', names.claude, 'refresh'),
          )
        : Promise.resolve(satisfied)
      : codexScanOnly
        ? Promise.resolve({ accepted: false, error: CODEX_ONLY_MESSAGE })
        : settleProvider(() =>
            options.providers.register('claude', source.sourceUrl, {
              refresh: false,
            }),
          );
    const invalidAt = source.codexStructurallyInvalidAtRevision;
    let revision = source.codexRevision ?? null;
    if (invalidAt && revision === null && providerUpdates) {
      const resolve = async (
        via: 'claude-checkout' | 'remote',
      ): Promise<string | null> => {
        try {
          return (
            (await options.providers.sourceRevision?.(source, via)) ?? null
          );
        } catch {
          return null;
        }
      };
      if (claudeRegistered) {
        if ((await claudePromise).accepted)
          revision = await resolve('claude-checkout');
      } else if (codexScanOnly && source.codexUpgradeable !== false) {
        revision = await resolve('remote');
      }
    }
    const skipInvalid =
      !!invalidAt && (revision === null || revision === invalidAt);
    const retryInvalid =
      !!invalidAt && revision !== null && revision !== invalidAt;
    const codexSatisfied: MarketplaceProviderOutcome = { ...satisfied };
    const codexSuppressed: MarketplaceProviderOutcome = {
      accepted: false,
      alreadySatisfied: true,
      ...(source.codexStructuralError
        ? { error: source.codexStructuralError }
        : {}),
      ...(invalidAt ? { structurallyInvalidAtRevision: invalidAt } : {}),
    };
    const codexPromise: Promise<MarketplaceProviderOutcome> = skipInvalid
      ? Promise.resolve(codexSuppressed)
      : retryInvalid
        ? settleProvider(() =>
            options.providers.register('codex', source.sourceUrl, {
              refresh: true,
            }),
          )
        : source.registered.codex
          ? providerUpdates && source.codexUpgradeable !== false
            ? settleProvider(() =>
                options.providers.update('codex', names.codex, 'refresh'),
              )
            : Promise.resolve(codexSatisfied)
          : codexScanOnly
            ? Promise.resolve(codexSatisfied)
            : settleProvider(() =>
                options.providers.register('codex', source.sourceUrl, {
                  refresh: false,
                }),
              );
    const [claude, codexResult] = await Promise.all([
      claudePromise,
      codexPromise,
    ]);
    const codex: MarketplaceProviderOutcome =
      retryInvalid && invalidAt
        ? {
            ...codexResult,
            structuralRevisionFallback: invalidAt,
            ...(revision !== null
              ? { structuralFailureRevision: revision }
              : {}),
            ...(!codexResult.accepted &&
            options.providers.isStructuralCodexFailure?.(codexResult.error) !==
              true
              ? { structurallyInvalidAtRevision: invalidAt }
              : {}),
          }
        : codexResult;
    return {
      source,
      outcomes: { claude, codex },
      codexUntouched:
        codexResult === codexSatisfied || codexResult === codexSuppressed,
    };
  };

  const refreshCommitted = async (
    request: Omit<MarketplaceRefreshRequest, 'providerUpdates'> & {
      readonly providerUpdates?: 'always' | 'if-stale' | 'never';
      readonly updateSourceIds?: ReadonlySet<string>;
    },
  ): Promise<
    | {
        readonly published: true;
        readonly committed: StoredPluginCatalog;
        readonly decorate: MarketplaceScanResult['decorate'];
      }
    | { readonly published: false; readonly reason: string }
  > => {
    const before = await options.scan.readCatalog();
    const providerUpdates = shouldRunProviderUpdates(
      request.providerUpdates ?? 'if-stale',
      before,
    );
    let rechecked: readonly MarketplaceRecheck[] = [];
    let recheckedKeys: readonly string[] = [];
    let decorate: MarketplaceScanResult['decorate'];
    const published = await publishFresh(async () => {
      const previous = await options.scan.readCatalog();
      const sources = (await options.scan.discoverSources()).filter(isExternal);
      const done = new Map(
        rechecked.map((entry, index) => [recheckedKeys[index], entry]),
      );
      const names = sources.map((source) => registeredNames(source, previous));
      const keys = sources.map((source, index) =>
        recheckKey(source, names[index]),
      );
      rechecked = await mapBounded(
        sources.map((_, index) => index),
        RECHECK_CONCURRENCY,
        (index) => {
          const reused = done.get(keys[index]);
          const updateThisSource =
            providerUpdates &&
            (!request.updateSourceIds ||
              request.updateSourceIds.has(sources[index].id));
          return reused
            ? Promise.resolve(reused)
            : recheckProviders(sources[index], updateThisSource, names[index]);
        },
      );
      recheckedKeys = keys;
      const scanned = await options.scan.scanAll({
        providerUpdates,
        includeCodexOfficialStatus: request.includeCodexOfficialStatus === true,
        rechecked,
      });
      decorate = scanned.decorate;
      const external = scanned.marketplaces.filter(isExternal);
      if (
        previous?.version === 1 &&
        previous.marketplaces.some(isExternal) &&
        external.length > 0 &&
        external.every((marketplace) => marketplace.validProviders.length === 0)
      )
        return { publish: false, reason: V1_MIGRATION_REFUSAL };
      const now = new Date().toISOString();
      return {
        publish: true,
        catalog: {
          version: 2,
          lastRefreshed: now,
          ...(providerUpdates ? { lastProviderRefreshAt: now } : {}),
          marketplaces: [
            ...(options.scan.mergePreserved?.(scanned.marketplaces, previous) ??
              scanned.marketplaces),
          ],
        },
        advanceProviderStamp: providerUpdates,
        allowLegacy: true,
      };
    });
    if (!published.published) return published;
    return { published: true, committed: published.committed, decorate };
  };

  const refreshUnlocked = async (
    request: MarketplaceRefreshRequest,
  ): Promise<CatalogPluginMarketplaceRefreshResult> => {
    const settled = await refreshCommitted(request);
    if (!settled.published) return { success: false, error: settled.reason };
    const { committed, decorate } = settled;
    return CatalogPluginMarketplaceRefreshResultSchema.parse({
      success: true,
      data: decorate ? decorate(committed) : committed,
    });
  };

  const runRefresh = <T>(
    operationId: string,
    scope: string | null,
    ids: readonly string[] | undefined,
    work: (context: MarketplaceOperationContext | undefined) => Promise<T>,
    failure: (result: T) => string | undefined,
  ): Promise<T> =>
    enqueue(async () => {
      let context: MarketplaceOperationContext | undefined = scope
        ? { operationId, scope }
        : undefined;
      runningOperation = operationId;
      runningIds = ids && new Set(ids);
      generation += 1;
      let error: string | undefined = 'The marketplace refresh failed.';
      try {
        const result = await options.lock.run(() => work(context));
        error = failure(result);
        return result;
      } catch (cause) {
        if (!ids) error = errorMessage(cause);
        if (isHandBack(cause)) context = undefined;
        throw cause;
      } finally {
        runningOperation = null;
        runningIds = undefined;
        generation += 1;
        report(
          context,
          error !== undefined
            ? { operation: 'refresh', status: 'error', message: error }
            : {
                operation: 'refresh',
                status: 'complete',
                message: 'Marketplace refresh complete.',
                currentStep: ids?.length ?? 1,
                totalSteps: ids?.length ?? 1,
              },
        );
      }
    });

  const refresh = async (
    request: MarketplaceRefreshRequest,
    context: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceRefreshResult> => {
    try {
      return await runRefresh(
        context.operationId,
        context.scope,
        undefined,
        (scoped) => {
          report(scoped, {
            operation: 'refresh',
            status: 'running',
            currentStep: 1,
            totalSteps: 1,
            message: 'Checking installed marketplaces...',
          });
          return refreshUnlocked(request);
        },
        (result) =>
          result.success
            ? undefined
            : (result.error ?? 'The marketplace refresh failed.'),
      );
    } catch (error) {
      if (isHandBack(error)) throw error;
      return { success: false, error: errorMessage(error) };
    }
  };

  const refreshSources = (
    plan: CatalogRefreshPlan,
  ): Promise<CatalogRefreshOutcome> => {
    const ids = [...plan.updateSourceIds, ...plan.scanOnlySourceIds];
    return runRefresh(
      plan.operationId,
      null,
      ids,
      async () => {
        const outcome: CatalogRefreshOutcome = { refreshed: [], failed: [] };
        const record = (id: string, valid: boolean): void => {
          (valid ? outcome.refreshed : outcome.failed).push(id);
        };
        const fullUpdate = plan.all && plan.mode === 'update_then_scan';
        if (!fullUpdate) {
          for (const id of plan.updateSourceIds) {
            let refreshed = false;
            try {
              const listed = (await options.listSources()).some(
                (source) =>
                  source.sourceId === id && source.locator.kind === 'git',
              );
              const settled = listed
                ? await updateSettled(id, undefined, 'refresh')
                : undefined;
              refreshed =
                settled !== undefined &&
                'committed' in settled &&
                hasValidProvider(settled.committed);
            } catch {
              refreshed = false;
            }
            record(id, refreshed);
          }
        }
        const scanIds = fullUpdate ? ids : plan.scanOnlySourceIds;
        if (plan.all || scanIds.length > 0) {
          let committed: StoredPluginCatalog | undefined;
          try {
            const settled = await refreshCommitted({
              providerUpdates: fullUpdate ? 'always' : 'never',
              ...(fullUpdate && {
                updateSourceIds: new Set(plan.updateSourceIds),
              }),
            });
            committed = settled.published ? settled.committed : undefined;
          } catch {
            committed = undefined;
          }
          for (const id of scanIds) {
            const row = committed?.marketplaces.find(
              (entry) => entry.id === id,
            );
            record(id, hasValidProvider(row));
          }
        }
        return outcome;
      },
      (result) =>
        ids.length && !result.refreshed.length
          ? 'No source could be refreshed.'
          : undefined,
    );
  };

  const addGitSource = async (
    repository: string,
  ): Promise<CatalogSourceRecord> => {
    if (options.parseGitHubRepo(repository) === null)
      throw new CatalogHostRefusedError('source-invalid');
    const outcome = await addOutcome(repository, {
      operationId: randomUUID(),
      scope: SOURCE_UPSERT_SCOPE,
    });
    if (outcome.kind === 'rejected')
      throw new CatalogHostRefusedError(
        'source-provider-rejected',
        new Error(outcome.result.error),
      );
    if (!outcome.result.success || outcome.result.data === undefined)
      throw new Error(outcome.result.error ?? 'The source could not be added.');
    const id = outcome.result.data.marketplace.id;
    const added = (await options.listSources()).find(
      (source) => source.sourceId === id,
    );
    if (!added) throw new Error('The added source is not in the catalog.');
    return added;
  };

  const publishLatest = async <T>(
    build: (
      latest: StoredPluginCatalog | null,
    ) => Promise<RowPublication<T>> | RowPublication<T>,
  ): Promise<T> => {
    const published = await publishFresh(async () => {
      const next = await build(await options.scan.readCatalog());
      return {
        ...next,
        publish: true,
        advanceProviderStamp: false,
        allowLegacy: false,
      };
    });
    if (!published.published) throw new Error(published.reason);
    return published.value(published.committed);
  };

  const replaceRow = (
    latest: StoredPluginCatalog | null,
    id: string,
    row: MarketplaceRecord | null,
  ): StoredPluginCatalog => {
    const marketplaces =
      latest?.version === 2
        ? latest.marketplaces.filter((entry) => entry.id !== id)
        : [];
    if (row !== null) marketplaces.push(row);
    return {
      version: 2,
      lastRefreshed: new Date().toISOString(),
      marketplaces,
    };
  };

  const updateBuiltIn = async (id: string): Promise<UpdateSettlement> => {
    const published = await publishFresh<{
      readonly catalog: StoredPluginCatalog;
      readonly marketplace: MarketplaceRecord;
    }>(async () => {
      const marketplace = await options.scan.scanBuiltIn();
      if (marketplace === null)
        return { publish: false, reason: BUILT_IN_RESOURCES_MISSING };
      return {
        publish: true,
        catalog: replaceRow(await options.scan.readCatalog(), id, marketplace),
        marketplace,
        advanceProviderStamp: false,
        allowLegacy: false,
      };
    });
    if (!published.published)
      return { refused: { success: false, error: published.reason } };
    return {
      committed:
        published.committed.marketplaces.find((entry) => entry.id === id) ??
        published.marketplace,
    };
  };

  const runLeg = (
    provider: MarketplaceProvider,
    leg: ClaudeUpdateLeg | CodexUpdateLeg,
    caller?: 'refresh',
  ): Promise<MarketplaceProviderOutcome> => {
    switch (leg.kind) {
      case 'update':
        return settleProvider(() =>
          options.providers.update(provider, leg.name, caller),
        );
      case 'add':
        return settleProvider(() =>
          options.providers.register(provider, leg.source, { refresh: true }),
        );
      case 'refuse':
        return Promise.resolve({ accepted: false, error: leg.error });
      case 'satisfied':
        return Promise.resolve({
          accepted: true,
          alreadySatisfied: true,
          marketplaceName: leg.name,
        });
    }
  };

  const updateSettled = async (
    id: string,
    context?: MarketplaceOperationContext,
    caller?: 'refresh',
  ): Promise<UpdateSettlement> => {
    const refusal = protectedPluginMarketplaceRefusal(
      id,
      'update',
      options.productName,
    );
    if (refusal !== undefined)
      return { refused: { success: false, error: refusal } };
    try {
      await options.store.assertCurrent();
      if (isBuiltInPluginMarketplaceId(id)) return await updateBuiltIn(id);
      if (context)
        report(context, {
          operation: 'update',
          status: 'running',
          currentStep: 1,
          totalSteps: 3,
          marketplaceId: id,
          message: 'Checking marketplace providers...',
        });
      const catalog = await options.scan.readCatalog();
      const existing =
        catalog?.version === 2
          ? (catalog.marketplaces.find((entry) => entry.id === id) ?? null)
          : null;
      const facts = await options.scan.updateFacts(id, existing);
      if (facts === null) {
        report(context, {
          operation: 'update',
          status: 'error',
          marketplaceId: id,
          message: 'Marketplace not found.',
        });
        return {
          refused: { success: false, error: 'Marketplace not found.' },
        };
      }
      if (context)
        report(context, {
          operation: 'update',
          status: 'running',
          currentStep: 2,
          totalSteps: 3,
          marketplaceId: id,
          repo: facts.sourceUrl,
          message: 'Refreshing Claude and Codex registrations...',
        });
      const legs = planMarketplaceUpdateLegs(facts);
      const [claude, codex] = await Promise.all([
        runLeg('claude', legs.claude, caller),
        runLeg('codex', legs.codex, caller),
      ]);
      if (context)
        report(context, {
          operation: 'update',
          status: 'running',
          currentStep: 3,
          totalSteps: 3,
          marketplaceId: id,
          repo: facts.sourceUrl,
          message: 'Saving refreshed marketplace...',
        });
      const saved = await publishLatest(async (latest) => {
        const current =
          latest?.marketplaces.find((entry) => entry.id === id) ?? null;
        if (existing && !current) throw new Error('Marketplace not found.');
        const marketplace = await options.scan.assembleUpdated({
          id,
          existing: current,
          facts,
          outcomes: { claude, codex },
        });
        const merged = safeRow(
          options.scan.mergePreserved?.([marketplace], latest)[0] ??
            marketplace,
        );
        return {
          catalog: replaceRow(latest, id, merged),
          value: (committed: StoredPluginCatalog): MarketplaceRecord =>
            committed.marketplaces.find((entry) => entry.id === id) ?? merged,
        };
      });
      if (context)
        report(context, {
          operation: 'update',
          status: 'complete',
          currentStep: 3,
          totalSteps: 3,
          marketplaceId: id,
          repo: facts.sourceUrl,
          message: 'Marketplace refresh complete.',
        });
      return { committed: saved };
    } catch (error) {
      if (context)
        report(context, {
          operation: 'update',
          status: 'error',
          marketplaceId: id,
          message: errorMessage(error),
        });
      if (error instanceof CanopyOperationError) throw error;
      return {
        refused: {
          success: false,
          error: safeDiagnostic(errorMessage(error)),
        },
      };
    }
  };

  const updateLocked = async (
    id: string,
    context?: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceUpdateResult> => {
    const settled = await updateSettled(id, context);
    if ('refused' in settled) return settled.refused;
    try {
      return CatalogPluginMarketplaceUpdateResultSchema.parse({
        success: true,
        data: settled.committed,
      });
    } catch (error) {
      return { success: false, error: safeDiagnostic(errorMessage(error)) };
    }
  };

  const update: MarketplaceService['update'] = (id, context) =>
    mutate(() => updateLocked(id, context));

  const unregister = async (
    provider: MarketplaceProvider,
    name: string,
  ): Promise<MarketplaceProviderRemoval> => {
    const absent = (message: string | undefined): boolean =>
      provider === 'claude' &&
      message !== undefined &&
      claudeRemovalAlreadyAbsent(message);
    try {
      const outcome = await options.providers.unregister(provider, name);
      if (!outcome.accepted && absent(outcome.error))
        return { removed: false, alreadyAbsent: true };
      return providerRemovalOf(safeOutcome(outcome));
    } catch (error) {
      const message = errorMessage(error);
      if (absent(message)) return { removed: false, alreadyAbsent: true };
      return {
        removed: false,
        alreadyAbsent: false,
        error: safeDiagnostic(message),
      };
    }
  };

  const remove = async (
    request: {
      readonly id: string;
      readonly providers?: readonly MarketplaceProvider[];
    },
    context: MarketplaceOperationContext,
  ): Promise<CatalogPluginMarketplaceRemoveResult> => {
    const { id } = request;
    try {
      return await mutate(() => removeLocked(request, context));
    } catch (error) {
      report(context, {
        operation: 'remove',
        status: 'error',
        marketplaceId: id,
        message: errorMessage(error),
      });
      if (error instanceof CanopyOperationError) throw error;
      return { success: false, error: safeDiagnostic(errorMessage(error)) };
    }
  };

  const removeLocked = async (
    request: {
      readonly id: string;
      readonly providers?: readonly MarketplaceProvider[];
    },
    context: MarketplaceOperationContext | undefined,
  ): Promise<CatalogPluginMarketplaceRemoveResult> => {
    const { id } = request;
    const refusal = protectedPluginMarketplaceRefusal(
      id,
      'remove',
      options.productName,
    );
    if (refusal !== undefined) return { success: false, error: refusal };
    const catalog = await options.scan.readCatalog();
    if (catalog?.version !== 2)
      return { success: false, error: 'Plugin cache is not initialized.' };
    const marketplace = catalog.marketplaces.find((entry) => entry.id === id);
    if (marketplace === undefined)
      return { success: false, error: `Marketplace "${id}" not found.` };
    const requested = new Set<MarketplaceProvider>(
      request.providers !== undefined && request.providers.length > 0
        ? request.providers
        : PROVIDERS,
    );
    const outcomes: Record<MarketplaceProvider, MarketplaceProviderRemoval> = {
      claude: { removed: false, alreadyAbsent: false },
      codex: { removed: false, alreadyAbsent: false },
    };
    report(context, {
      operation: 'remove',
      status: 'running',
      currentStep: 1,
      totalSteps: 2,
      marketplaceId: id,
      message: 'Removing marketplace from providers...',
    });
    const nameOf = (provider: MarketplaceProvider): string => {
      const recorded = marketplace.providerStatus[provider].marketplaceName;
      if (typeof recorded === 'string' && recorded.length > 0) return recorded;
      return provider === 'claude' ? marketplace.id : marketplace.name;
    };
    const retirementPort = createMarketplaceCopyRetirementPort({
      identities: await readClaudeEntryIdentities(
        options.identities,
        catalog.marketplaces,
      ),
      readIndex: options.readIndex,
      platform: options.platform,
    });
    for (const provider of PROVIDERS)
      if (requested.has(provider))
        outcomes[provider] = await unregister(provider, nameOf(provider));
    const removedProviders = PROVIDERS.filter(
      (provider) =>
        requested.has(provider) &&
        (outcomes[provider].removed || outcomes[provider].alreadyAbsent),
    );
    const hasError = PROVIDERS.some(
      (provider) =>
        requested.has(provider) && outcomes[provider].error !== undefined,
    );
    report(context, {
      operation: 'remove',
      status: 'running',
      currentStep: 2,
      totalSteps: 2,
      marketplaceId: id,
      message: 'Updating marketplace cache...',
    });
    const settled = await publishLatest(async (latest) => {
      const latestRow =
        latest?.version === 2
          ? (latest.marketplaces.find((entry) => entry.id === id) ??
            marketplace)
          : marketplace;
      let updated = options.scan.withoutProviders(latestRow, removedProviders);
      const providerStatus = { ...updated.providerStatus };
      for (const provider of PROVIDERS) {
        const error = outcomes[provider].error;
        if (requested.has(provider) && error !== undefined)
          providerStatus[provider] = { ...providerStatus[provider], error };
      }
      updated = safeRow({ ...updated, providerStatus });
      const rowDeleted =
        updated.validProviders.length === 0 &&
        !hasError &&
        [...requested].every(
          (provider) =>
            outcomes[provider].removed || outcomes[provider].alreadyAbsent,
        );
      const retirement =
        rowDeleted || removedProviders.includes('claude')
          ? await retirementPort.plan({
              marketplace: latestRow,
              rowDeleted,
            })
          : null;
      return {
        catalog: replaceRow(latest, id, rowDeleted ? null : updated),
        retirement,
        value: (
          committed: StoredPluginCatalog,
        ): {
          rowDeleted: boolean;
          marketplace: MarketplaceRecord | null;
        } => ({
          rowDeleted,
          marketplace: rowDeleted
            ? null
            : (committed.marketplaces.find((entry) => entry.id === id) ??
              updated),
        }),
      };
    });
    if (settled.rowDeleted) {
      try {
        options.prune.scheduleForMarketplace(id);
      } catch {}
    }
    report(context, {
      operation: 'remove',
      status: 'complete',
      currentStep: 2,
      totalSteps: 2,
      marketplaceId: id,
      message: settled.rowDeleted
        ? 'Marketplace removed. Saved plugin selections will be cleaned up in the background.'
        : 'Marketplace updated.',
    });
    return CatalogPluginMarketplaceRemoveResultSchema.parse({
      success: true,
      data: {
        marketplaceId: id,
        marketplace: settled.marketplace,
        removedProviders: [...removedProviders],
        providerOutcomes: {
          claude: { ...outcomes.claude },
          codex: { ...outcomes.codex },
        },
      },
    });
  };

  return {
    add,
    update,
    sourceHost: () => ({
      listSources: options.listSources,
      addGitSource,
      refreshSources,
      ...createCatalogSourceDeleteHost({
        lock: { run: mutate },
        listSources: options.listSources,
        readCatalog: () => options.scan.readCatalog(),
        remove: (request) => removeLocked(request, undefined),
      }),
    }),
    refreshState: (sourceId) => {
      const operationId =
        sourceId !== undefined && runningIds && !runningIds.has(sourceId)
          ? null
          : runningOperation;
      return { running: operationId !== null, generation, operationId };
    },
    pluginWriteHost: () => ({
      removeMarketplace: (request) =>
        remove(
          request,
          request.operation ?? { scope: 'daemon', operationId: randomUUID() },
        ),
      refreshMarketplaces: (request) =>
        refresh(
          {
            ...(request.providerUpdates !== undefined
              ? { providerUpdates: request.providerUpdates }
              : {}),
            ...(request.includeCodexOfficialStatus !== undefined
              ? {
                  includeCodexOfficialStatus:
                    request.includeCodexOfficialStatus,
                }
              : {}),
          },
          {
            operationId: request.operation?.operationId ?? randomUUID(),
            scope: request.operation?.scope ?? SOURCE_UPSERT_SCOPE,
          },
        ),
    }),
  };
}
