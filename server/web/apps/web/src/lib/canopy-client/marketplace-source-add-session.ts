import type {
  MarketplaceSourceAddPlugin as MarketplacePluginPreview,
  MarketplaceSourceAddSession,
  MarketplaceSourceAddSnapshot,
  MarketplaceSourceAddReview,
  MarketplaceSourceOperations,
} from '@canopy/app-core/client';
import { isGitHubTreeUrl } from '@canopy/ui-shared/lib/github-tree-url';
import { parseSecurityAudit } from '@canopy/ui-shared/lib/security-audit';
import { parseGitHubRepo } from '@canopy/plugin-interop/github-repo';
import { CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import {
  parseMarketplaceSourceSpec,
  type GitHubMarketplaceSourceSpec,
} from '@/lib/plugin-marketplaces/source-spec';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export const CLOUD_MARKETPLACE_INVALID_REPO_TEXT =
  'Invalid format. Use a GitHub URL, owner/repo, or a GitHub-backed skills.sh URL.';

function provenanceString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function provenanceUrl(value: unknown): string | null {
  return isGitHubTreeUrl(value) ? value : null;
}

interface RegisteredMarketplace {
  externalId: string;
  displayName: string;
  pinnedRevision: string | null;
  lastSyncError: string | null;
  plugins: MarketplacePluginPreview[];
}

interface MarketplaceDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

interface MarketplaceSync {
  applied: boolean;
  status: 'preview' | 'applied' | 'revision-mismatch';
  revision: string;
  diff: MarketplaceDiff;
  plugins: MarketplacePluginPreview[];
  pluginsReported: boolean;
  syncGeneration: number | null;
}

interface RegistrationResult {
  marketplace: RegisteredMarketplace;
  sync: MarketplaceSync;
  created: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    result.push(item);
  }
  return result;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function parseMarketplaceDiff(value: unknown): MarketplaceDiff | null {
  if (!isRecord(value)) return null;
  const added = stringArray(value.added);
  const removed = stringArray(value.removed);
  const changed = stringArray(value.changed);
  return added && removed && changed ? { added, removed, changed } : null;
}

function parseMarketplaceSync(value: unknown): MarketplaceSync | null {
  if (!isRecord(value)) return null;
  const diff = parseMarketplaceDiff(value.diff);
  const status = value.status;
  if (
    typeof value.applied !== 'boolean' ||
    (status !== 'preview' &&
      status !== 'applied' &&
      status !== 'revision-mismatch') ||
    typeof value.revision !== 'string' ||
    value.revision.trim() === '' ||
    diff === null
  ) {
    return null;
  }
  const plugins: MarketplacePluginPreview[] = [];
  const pluginsReported = value.plugins !== undefined;
  if (pluginsReported) {
    if (!Array.isArray(value.plugins)) return null;
    for (const item of value.plugins) {
      const plugin = parseMarketplacePlugin(item);
      if (plugin === null) return null;
      plugins.push(plugin);
    }
  }
  if (
    value.syncGeneration !== undefined &&
    typeof value.syncGeneration !== 'number'
  ) {
    return null;
  }
  return {
    applied: value.applied,
    status,
    revision: value.revision,
    diff,
    plugins,
    pluginsReported,
    syncGeneration: value.syncGeneration ?? null,
  };
}

function parseMarketplacePlugin(
  value: unknown,
): MarketplacePluginPreview | null {
  if (
    !isRecord(value) ||
    typeof value.pluginKey !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.description !== 'string' ||
    !nullableString(value.syncError) ||
    typeof value.hooksStripped !== 'boolean' ||
    typeof value.mcpOnly !== 'boolean'
  ) {
    return null;
  }
  return {
    pluginKey: value.pluginKey,
    name: value.name,
    description: value.description,
    syncError: value.syncError,
    hooksStripped: value.hooksStripped,
    mcpOnly: value.mcpOnly,
    sourceUrl: provenanceUrl(value.sourceUrl),
    license: provenanceString(value.license),
    securityAudit: parseSecurityAudit(value.securityAudit),
  };
}

function parseRegisteredMarketplace(
  value: unknown,
): RegisteredMarketplace | null {
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    value.externalId.trim() === '' ||
    typeof value.displayName !== 'string' ||
    !nullableString(value.pinnedRevision) ||
    !nullableString(value.lastSyncError) ||
    !Array.isArray(value.plugins)
  ) {
    return null;
  }
  const plugins: MarketplacePluginPreview[] = [];
  for (const item of value.plugins) {
    const plugin = parseMarketplacePlugin(item);
    if (plugin === null) return null;
    plugins.push(plugin);
  }
  return {
    externalId: value.externalId,
    displayName: value.displayName,
    pinnedRevision: value.pinnedRevision,
    lastSyncError: value.lastSyncError,
    plugins,
  };
}

function parseRegistrationResult(value: unknown): RegistrationResult | null {
  if (!isRecord(value)) return null;
  if (value.created !== undefined && typeof value.created !== 'boolean') {
    return null;
  }
  const marketplace = parseRegisteredMarketplace(value.marketplace);
  const sync = parseMarketplaceSync(value.sync);
  return marketplace && sync
    ? { marketplace, sync, created: value.created === true }
    : null;
}

function tryParseGitHubSpec(input: string): GitHubMarketplaceSourceSpec | null {
  try {
    const spec = parseMarketplaceSourceSpec(input);
    return spec.type === 'github' ? spec : null;
  } catch {
    return null;
  }
}

function parseGitHubSource(input: string): GitHubMarketplaceSourceSpec | null {
  if (input.trim() === '') return null;
  const direct = tryParseGitHubSpec(input);
  if (direct !== null) return direct;
  const httpsUpgraded = tryParseGitHubSpec(
    input.trim().replace(/^http:\/\//i, 'https://'),
  );
  if (httpsUpgraded !== null) return httpsUpgraded;
  const repo = parseGitHubRepo(input);
  return repo === null ? null : tryParseGitHubSpec(repo);
}

function errorBodyGeneration(body: unknown): number | null {
  return isRecord(body) && typeof body.syncGeneration === 'number'
    ? body.syncGeneration
    : null;
}

function stagedDeleteUrl(
  externalId: string,
  generation: number | null,
): string {
  return `/cloud/plugin-marketplaces/${encodeURIComponent(externalId)}?staged=1${generation === null ? '' : `&generation=${String(generation)}`}`;
}

function sourceString(spec: GitHubMarketplaceSourceSpec): string {
  return spec.skill === undefined
    ? `${spec.owner}/${spec.repo}${spec.ref === undefined ? '' : `@${spec.ref}`}`
    : `https://skills.sh/${spec.owner}/${spec.repo}/${spec.skill.toLowerCase()}`;
}

function findExistingBySource(
  body: unknown,
  spec: GitHubMarketplaceSourceSpec,
): RegisteredMarketplace | null {
  if (!isRecord(body) || !Array.isArray(body.marketplaces)) return null;
  const wantedRepo = `${spec.owner}/${spec.repo}`.toLowerCase();
  for (const item of body.marketplaces) {
    if (!isRecord(item) || !isRecord(item.source)) continue;
    if (item.ownerType !== 'USER') continue;
    const source = item.source;
    if (
      source.type !== 'github' ||
      typeof source.owner !== 'string' ||
      typeof source.repo !== 'string' ||
      `${source.owner}/${source.repo}`.toLowerCase() !== wantedRepo ||
      (typeof source.ref === 'string' ? source.ref : undefined) !== spec.ref ||
      (typeof source.skill === 'string'
        ? source.skill.toLowerCase()
        : undefined) !== spec.skill?.toLowerCase()
    ) {
      continue;
    }
    const existing = parseRegisteredMarketplace(item);
    if (existing !== null) return existing;
  }
  return null;
}

function parseSyncEnvelope(value: unknown): MarketplaceSync | null {
  return isRecord(value) ? parseMarketplaceSync(value.sync) : null;
}

async function readBody(response: Pick<Response, 'json'>): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    return null;
  }
}

function responseError(body: unknown, fallback: string): string {
  return isRecord(body) && typeof body.error === 'string' && body.error.trim()
    ? body.error
    : fallback;
}

function requestFailure(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : fallback;
}

export const unserved = (reply: {
  readonly ok: boolean;
  readonly error?: { readonly kind: string };
}): boolean => !reply.ok && reply.error?.kind === 'capability_unavailable';

export const syncRefusedUnsent = (reply: {
  readonly ok: boolean;
  readonly error?: { readonly kind: string };
}): boolean => !reply.ok && reply.error?.kind === 'invalid_argument';

export function routeRowOf(row: unknown): unknown {
  if (!isRecord(row)) return null;
  const owner = isRecord(row.owner) ? row.owner.type : null;
  return {
    ...row,
    externalId: row.marketplaceId,
    ownerType: typeof owner === 'string' ? owner.toUpperCase() : null,
    syncStatus:
      typeof row.syncStatus === 'string' ? row.syncStatus.toUpperCase() : null,
  };
}

type WebCoreReply = Awaited<
  ReturnType<WebCoreConnection['invoker']['request']>
>;

const ROUTE_STATUS: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  permission_denied: 403,
  not_found: 404,
  conflict: 409,
  failed_precondition: 422,
};

function routeResponseOf(
  reply: WebCoreReply,
  answer: (value: unknown) => {
    readonly status: number;
    readonly body: unknown;
  },
): Pick<Response, 'ok' | 'status' | 'json'> {
  const { status, body } = reply.ok
    ? answer(reply.value)
    : {
        status: ROUTE_STATUS[reply.error.kind] ?? 503,
        body: { error: reply.error.message },
      };
  return { ok: status < 300, status, json: async () => body };
}

const listAnswer = (value: unknown) => ({
  status: 200,
  body: {
    marketplaces:
      isRecord(value) && Array.isArray(value.marketplaces)
        ? value.marketplaces.map(routeRowOf)
        : null,
  },
});

const addAnswer = (value: unknown) => ({
  status: 201,
  body: isRecord(value)
    ? { ...value, marketplace: routeRowOf(value.marketplace) }
    : null,
});

const syncAnswer = (value: unknown) =>
  isRecord(value) && value.status === 'failed'
    ? {
        status: 422,
        body: { error: value.syncError, syncGeneration: value.syncGeneration },
      }
    : {
        status:
          isRecord(value) && value.status === 'revision-mismatch' ? 409 : 200,
        body: { sync: value },
      };

function failedRegistration(value: unknown): {
  readonly created: boolean;
  readonly marketplace: RegisteredMarketplace | null;
  readonly syncError: string;
  readonly syncGeneration: number;
} | null {
  if (!isRecord(value) || !isRecord(value.sync)) return null;
  const { status, syncError, syncGeneration } = value.sync;
  if (
    status !== 'failed' ||
    typeof syncError !== 'string' ||
    typeof syncGeneration !== 'number'
  )
    return null;
  return {
    created: value.created === true,
    marketplace:
      value.marketplace === null
        ? null
        : parseRegisteredMarketplace(routeRowOf(value.marketplace)),
    syncError,
    syncGeneration,
  };
}

export type MarketplaceAddRequest = (
  path: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

interface RegistrationLease {
  uncertain: boolean;
  readonly confirmation?: boolean;
  rejected?: boolean;
}

const registrations = new WeakMap<object, Map<string, RegistrationLease>>();

export interface HttpMarketplaceSourceAddOptions {
  readonly request?: MarketplaceAddRequest;
  readonly operations?: MarketplaceSourceOperations;
  readonly isCurrent?: () => boolean;
  readonly canCleanup?: () => boolean;
  readonly webCore?: () =>
    | WebCoreConnection
    | null
    | Promise<WebCoreConnection | null>;
  readonly hold?: <T>(write: () => Promise<T>) => Promise<T>;
}

export function createHttpMarketplaceSourceAddSession(
  options: HttpMarketplaceSourceAddOptions = {},
): MarketplaceSourceAddSession {
  const request = options.request ?? fetchBackendUrl;
  const held = <T>(write: () => Promise<T>): Promise<T> =>
    options.hold ? options.hold(write) : write();
  const registrationScope = options.operations ?? request;
  let leases = registrations.get(registrationScope);
  if (!leases) {
    leases = new Map();
    registrations.set(registrationScope, leases);
  }
  const identities = leases;
  let state: MarketplaceSourceAddSnapshot = { phase: 'input' };
  const listeners = new Set<() => void>();
  let disposed = false;
  let registered: RegisteredMarketplace | null = null;
  let preview: MarketplaceSync | null = null;
  let owned = false;
  let generation: number | null = null;
  let inputSpec: GitHubMarketplaceSourceSpec | null = null;
  let confirmationUncertain = false;
  let cleanupDisarmed = false;
  let cleanupPromise: Promise<void> | null = null;
  let contextInvalidated = false;
  let unloading = false;
  const onPageHide = (): void => {
    unloading = true;
    session.dispose();
  };
  const current = (): boolean => {
    if (disposed || contextInvalidated) return false;
    if (options.isCurrent?.() === false) {
      contextInvalidated = true;
      state = { phase: 'closed' };
      listeners.forEach((listener) => listener());
      listeners.clear();
      session.dispose();
      return false;
    }
    return true;
  };
  const publish = (next: MarketplaceSourceAddSnapshot): void => {
    if (!current()) return;
    state = Object.freeze(next);
    listeners.forEach((listener) => listener());
  };
  const viaWebCore = async (
    live: () => boolean,
    ...[method, params, callOptions]: Parameters<
      WebCoreConnection['invoker']['request']
    >
  ): Promise<WebCoreReply | null> => {
    const connection = (await options.webCore?.()) ?? null;
    if (!live()) return null;
    if (connection === null || connection.signal.aborted) return null;
    if (
      method === 'core.catalog.marketplace.sync' &&
      (connection.schemaRevision?.(method) ?? 1) <
        CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION
    )
      return null;
    const reply = await connection.invoker.request(method, params, callOptions);
    return unserved(reply) ||
      (method === 'core.catalog.marketplace.sync' && syncRefusedUnsent(reply))
      ? null
      : reply;
  };
  const post = (
    path: string,
    body: object,
  ): ReturnType<MarketplaceAddRequest> =>
    request(path, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const review = (): MarketplaceSourceAddReview => {
    const plugins = preview?.plugins ?? registered?.plugins ?? [];
    const pluginsReported = preview?.pluginsReported ?? false;
    return {
      sourceId: registered?.externalId ?? '',
      name: registered?.displayName ?? 'Marketplace',
      revision: preview?.revision ?? registered?.pinnedRevision ?? '',
      pinnedRevision: registered?.pinnedRevision ?? null,
      plugins,
      pluginsReported,
      added: preview?.diff.added ?? [],
      changed: preview?.diff.changed ?? [],
      removed: preview?.diff.removed ?? [],
      canConfirm:
        preview !== null &&
        !confirmationUncertain &&
        (!pluginsReported ||
          (plugins.length === 0
            ? registered?.pinnedRevision !== null
            : plugins.some((plugin) => plugin.syncError === null))),
      syncError: registered?.lastSyncError ?? null,
    };
  };
  const ready = (error?: string): void =>
    publish({ phase: 'review', review: review(), ...(error ? { error } : {}) });
  const complete = (revision: string): void => {
    owned = false;
    if (!registered) return;
    publish({
      phase: 'complete',
      result: { sourceId: registered.externalId, appliedRevision: revision },
    });
  };
  const cleanable = (): boolean =>
    (options.canCleanup?.() ?? options.isCurrent?.() ?? false) === true;
  const cleanupNow = async (): Promise<void> => {
    if (!owned || !registered || cleanupDisarmed || !cleanable()) return;
    const id = registered.externalId;
    owned = false;
    const release = options.operations?.acquire(id, 'remove');
    if (release === null) return;
    try {
      const reply = unloading
        ? null
        : await viaWebCore(
            cleanable,
            'core.catalog.marketplace.delete',
            {
              marketplaceId: id,
              staged: true,
              expectedSyncGeneration: generation,
            },
            { keepalive: true },
          );
      if (reply === null && cleanable())
        await request(stagedDeleteUrl(id, generation), {
          method: 'DELETE',
          cache: 'no-store',
          keepalive: true,
        });
    } catch {
    } finally {
      release?.();
    }
  };
  const cleanup = (): Promise<void> => held(cleanupNow);
  const identity = (spec: GitHubMarketplaceSourceSpec): string =>
    JSON.stringify([
      `${spec.owner}/${spec.repo}`.toLowerCase(),
      spec.ref ?? null,
      spec.skill?.toLowerCase() ?? null,
    ]);
  const lookup = async (): Promise<RegisteredMarketplace | null> => {
    const reply = await viaWebCore(
      current,
      'core.catalog.marketplace.list',
      {},
    );
    const response = reply
      ? routeResponseOf(reply, listAnswer)
      : await request('/cloud/plugin-marketplaces', { cache: 'no-store' });
    const body = await readBody(response);
    if (!response.ok)
      throw new Error(responseError(body, 'Could not read marketplaces.'));
    if (!isRecord(body) || !Array.isArray(body.marketplaces))
      throw new Error(
        'The marketplace inventory returned an unexpected result.',
      );
    return inputSpec ? findExistingBySource(body, inputSpec) : null;
  };
  const reconcile = async (failureMessage?: string): Promise<void> => {
    if (!current() || !inputSpec) return;
    const key = identity(inputSpec);
    const lease = identities.get(key);
    publish({
      phase: 'reconciling',
      error: 'Checking the marketplace registration…',
    });
    try {
      const found = await lookup();
      if (!current()) return;
      if (found && !confirmationUncertain) {
        if (
          lease?.uncertain &&
          !lease.confirmation &&
          identities.get(key) === lease
        ) {
          lease.uncertain = false;
          identities.delete(key);
        }
        registered = found;
        preview = null;
        owned = false;
        ready(
          found.lastSyncError?.trim()
            ? `Marketplace registered, but its first sync failed: ${found.lastSyncError}`
            : (failureMessage ??
                'This marketplace is registered. Preview its revision before confirming.'),
        );
      } else if (
        lease?.rejected === true &&
        lease.uncertain &&
        !lease.confirmation &&
        !confirmationUncertain &&
        identities.get(key) === lease
      ) {
        lease.uncertain = false;
        identities.delete(key);
        publish({
          phase: 'input',
          error: failureMessage ?? 'Marketplace registration failed.',
        });
      } else {
        publish({
          phase: 'uncertain',
          error:
            failureMessage ??
            (confirmationUncertain
              ? 'The confirmation result could not be verified. Check Marketplaces before trying again.'
              : 'The registration result could not be verified. Check again or close and review Marketplaces.'),
        });
      }
    } catch (error) {
      publish({
        phase: 'uncertain',
        error: requestFailure(
          error,
          'Could not check the marketplace. Try again.',
        ),
      });
    }
  };
  const retryPreview = async (): Promise<void> => {
    if (!current() || !registered || state.phase !== 'review') return;
    const release = options.operations?.acquire(
      registered.externalId,
      'update',
    );
    if (release === null) {
      ready('This marketplace is busy. Try again.');
      return;
    }
    publish({ phase: 'previewing', review: review() });
    try {
      const reply = await viaWebCore(current, 'core.catalog.marketplace.sync', {
        marketplaceId: registered.externalId,
        mode: 'preview',
        expectedRevision: null,
      });
      if (reply === null && !current()) return;
      const response = reply
        ? routeResponseOf(reply, syncAnswer)
        : await post(
            `/cloud/plugin-marketplaces/${encodeURIComponent(registered.externalId)}/sync`,
            {},
          );
      const body = await readBody(response);
      const sync = parseSyncEnvelope(body);
      generation =
        sync?.syncGeneration ?? errorBodyGeneration(body) ?? generation;
      if (!response.ok || !sync) {
        ready(responseError(body, 'Failed to preview marketplace sync.'));
      } else {
        preview = sync;
        ready();
      }
    } catch (error) {
      ready(requestFailure(error, 'Failed to preview marketplace sync.'));
    } finally {
      release?.();
      if (disposed) await cleanup();
    }
  };
  const session: MarketplaceSourceAddSession = {
    mode: 'revision-review',
    inputKind: 'github-or-skills',
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    validate: (input) =>
      parseGitHubSource(input) ? null : CLOUD_MARKETPLACE_INVALID_REPO_TEXT,
    async submit(input) {
      if (!current() || state.phase !== 'input') return;
      const spec = parseGitHubSource(input);
      if (!spec) {
        publish({ phase: 'input', error: CLOUD_MARKETPLACE_INVALID_REPO_TEXT });
        return;
      }
      inputSpec = spec;
      const key = identity(spec);
      const pending = identities.get(key);
      if (pending) {
        confirmationUncertain = pending.confirmation === true;
        publish({
          phase: 'uncertain',
          error:
            'Another registration for this source is pending or needs verification. Check again before continuing.',
        });
        return;
      }
      const lease: RegistrationLease = { uncertain: false };
      identities.set(key, lease);
      publish({ phase: 'registering' });
      let writing = false;
      try {
        const existing = await lookup().catch(() => null);
        if (!current()) return;
        if (existing) {
          registered = existing;
          ready();
        } else {
          writing = true;
          const reply = await viaWebCore(
            current,
            'core.catalog.marketplace.add',
            {
              source: sourceString(spec),
            },
          );
          if (reply === null && !current()) return;
          const failed = reply?.ok ? failedRegistration(reply.value) : null;
          if (failed) {
            generation = failed.syncGeneration;
            if (failed.marketplace === null) {
              publish({ phase: 'input', error: failed.syncError });
              return;
            }
            registered = failed.marketplace;
            owned = failed.created;
            preview = null;
            if (!current()) {
              await cleanup();
              return;
            }
            ready(failed.syncError);
            return;
          }
          const response = reply
            ? routeResponseOf(reply, addAnswer)
            : await post('/cloud/plugin-marketplaces', {
                source: sourceString(spec),
              });
          const body = await readBody(response);
          const result = response.ok ? parseRegistrationResult(body) : null;
          if (!result) {
            lease.uncertain = true;
            lease.rejected = response.status >= 400 && response.status < 500;
            await reconcile(
              responseError(
                body,
                'Marketplace registration returned an unexpected response.',
              ),
            );
            return;
          }
          registered = result.marketplace;
          generation = result.sync.syncGeneration;
          owned = result.created;
          preview = result.sync;
          if (!current()) {
            await cleanup();
            return;
          }
          if (result.sync.applied && result.sync.status === 'applied') {
            preview = null;
            ready();
          } else ready();
        }
      } catch (error) {
        if (writing) {
          lease.uncertain = true;
          await reconcile();
        } else
          publish({
            phase: 'input',
            error: requestFailure(
              error,
              'Could not read marketplaces. Try again.',
            ),
          });
      } finally {
        if (!lease.uncertain && identities.get(key) === lease)
          identities.delete(key);
      }
      if (registered && !preview && current()) await retryPreview();
    },
    retryPreview,
    async retryReconciliation() {
      if (state.phase === 'uncertain') await reconcile();
    },
    async confirm() {
      if (
        !current() ||
        state.phase !== 'review' ||
        !review().canConfirm ||
        !registered ||
        !preview
      )
        return;
      const release = options.operations?.acquire(
        registered.externalId,
        'update',
      );
      if (release === null) {
        ready('This marketplace is busy. Try again.');
        return;
      }
      const key = inputSpec ? identity(inputSpec) : null;
      const pending = key === null ? undefined : identities.get(key);
      if (
        key === null ||
        (pending && (!pending.uncertain || pending.confirmation))
      ) {
        release?.();
        confirmationUncertain = true;
        publish({
          phase: 'uncertain',
          error:
            'Another operation for this source needs verification. Check Marketplaces before trying again.',
        });
        return;
      }
      const lease: RegistrationLease = {
        uncertain: false,
        confirmation: true,
      };
      identities.set(key, lease);
      const expectedRevision = preview.revision;
      cleanupDisarmed = true;
      publish({ phase: 'confirming', review: review() });
      try {
        const reply = await viaWebCore(
          current,
          'core.catalog.marketplace.sync',
          {
            marketplaceId: registered.externalId,
            mode: 'apply',
            expectedRevision,
          },
        );
        if (reply === null && !current()) return;
        const response = reply
          ? routeResponseOf(reply, syncAnswer)
          : await post(
              `/cloud/plugin-marketplaces/${encodeURIComponent(registered.externalId)}/sync`,
              { confirm: true, expectedRevision },
            );
        const body = await readBody(response);
        const sync = parseSyncEnvelope(body);
        generation =
          sync?.syncGeneration ?? errorBodyGeneration(body) ?? generation;
        if (response.status === 409 && sync?.status === 'revision-mismatch') {
          preview = sync;
          ready(
            'The marketplace changed since the preview. Review the new pinned revision and confirm again.',
          );
        } else if (response.ok && sync?.applied && sync.status === 'applied') {
          complete(sync.revision);
        } else if (response.status >= 400 && response.status < 500) {
          preview = null;
          ready(responseError(body, 'Marketplace confirmation failed.'));
        } else {
          confirmationUncertain = true;
          publish({
            phase: 'uncertain',
            error: responseError(
              body,
              'Marketplace confirmation returned an unexpected response.',
            ),
          });
        }
      } catch {
        confirmationUncertain = true;
        await reconcile();
      } finally {
        lease.uncertain = confirmationUncertain;
        if (!lease.uncertain && identities.get(key) === lease)
          identities.delete(key);
        cleanupDisarmed = false;
        release?.();
        if (disposed) await cleanup();
      }
    },
    async cancel() {
      if (disposed) return;
      session.dispose();
      await cleanupPromise;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      state = { phase: 'closed' };
      listeners.clear();
      if (typeof window !== 'undefined')
        window.removeEventListener('pagehide', onPageHide);
      cleanupPromise = cleanup();
    },
  };
  if (typeof window !== 'undefined')
    window.addEventListener('pagehide', onPageHide);
  return {
    ...session,
    submit: (input) => held(() => session.submit(input)),
    retryPreview: () => held(() => session.retryPreview()),
    confirm: () => held(() => session.confirm()),
  };
}
