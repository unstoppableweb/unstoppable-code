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

/** Provenance is display-only and newer than some cached rows: absent reads as null. */
function provenanceString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Only the GitHub tree shape the server builds may become a link. */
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
  // The staged snapshot's plugin metadata. A staged (unpromoted) marketplace
  // has no persisted plugin rows, so this is the only source the confirm
  // screen can render.
  plugins: MarketplacePluginPreview[];
  // Older responses omitted plugin metadata entirely. Preserve that distinction
  // so an absent compatibility field does not look like an explicitly empty
  // preview and dead-end confirmation.
  pluginsReported: boolean;
  // Ownership token for staged cleanup DELETEs: the generation the sync
  // claimed. Null for older server responses.
  syncGeneration: number | null;
}

interface RegistrationResult {
  marketplace: RegisteredMarketplace;
  sync: MarketplaceSync;
  // False when the server adopted a concurrent registration through its
  // uniqueness conflict instead of inserting; this dialog must not arm
  // cleanup deletion for a row another request created.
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
  // Absent plugins tolerated for older server responses; present-but-invalid
  // entries reject the envelope like every other field.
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
  // Cleanup deletion arms ONLY on an explicit created: true. An absent flag
  // means an older server — one that may have auto-applied the marketplace
  // and whose DELETE route ignores the staged marker — so arming cleanup
  // there could destroy a promoted row during a rolling deploy. The safe
  // default is to own nothing (worst case: an inert row leaks).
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

/**
 * Parses the user's input through the SAME parser the registration endpoint
 * uses server-side (`parseMarketplaceSourceSpec`), so `.git` suffixes,
 * `owner/repo@ref` shorthand, and `/tree/<ref>` URLs are all normalized —
 * and refs preserved — identically on both sides. To match the shared
 * `parseGitHubRepo` grammar the ticket names, http:// URLs are upgraded to
 * https:// before parsing (preserving /tree/<ref>), and any other URL that
 * grammar accepts (extra path segments like /issues or /blob/...) falls back
 * to its bare owner/repo. This dialog registers GitHub sources only; direct
 * `marketplace.json` URL specs are rejected.
 */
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

/**
 * A failed sync's error body can still carry the generation that attempt
 * claimed (a claim happens before the failure). Reading it keeps the
 * cleanup ownership token current so a later Cancel/unmount can still
 * remove the staged row.
 */
function errorBodyGeneration(body: unknown): number | null {
  return isRecord(body) && typeof body.syncGeneration === 'number'
    ? body.syncGeneration
    : null;
}

/**
 * Cleanup DELETE URL: staged-only, plus the last observed syncGeneration as
 * an ownership token when known.
 */
function stagedDeleteUrl(
  externalId: string,
  generation: number | null,
): string {
  return `/cloud/plugin-marketplaces/${encodeURIComponent(externalId)}?staged=1${generation === null ? '' : `&generation=${String(generation)}`}`;
}

/** Preserve the selected skill when serializing a source for registration. */
function sourceString(spec: GitHubMarketplaceSourceSpec): string {
  return spec.skill === undefined
    ? `${spec.owner}/${spec.repo}${spec.ref === undefined ? '' : `@${spec.ref}`}`
    : `https://skills.sh/${spec.owner}/${spec.repo}/${spec.skill.toLowerCase()}`;
}

/**
 * Finds an already-registered marketplace with the same GitHub source, so a
 * retried submit (e.g. after a lost response) reuses the existing row instead
 * of creating a duplicate. Sources differing only in ref are distinct
 * marketplaces and never match each other. Only rows the user can act on are
 * eligible: visibility guarantees USER rows belong to the current user, while
 * SYSTEM and other creators' TEAM/ORGANIZATION rows would fail every
 * follow-up sync with 403/404 if adopted.
 */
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

/**
 * A reply the route must answer instead: a web core that does not serve the
 * operation, as an older pod mid-deploy, says nothing about the marketplace.
 */
export const unserved = (reply: {
  readonly ok: boolean;
  readonly error?: { readonly kind: string };
}): boolean => !reply.ok && reply.error?.kind === 'capability_unavailable';

/**
 * A sync refused before dispatch, as a pod from before sync revision 2
 * refuses the revision mid-rollout: no sync ran, so the route answers.
 */
export const syncRefusedUnsent = (reply: {
  readonly ok: boolean;
  readonly error?: { readonly kind: string };
}): boolean => !reply.ok && reply.error?.kind === 'invalid_argument';

/** A `core.catalog.marketplace.*` row as the route's row, for one projection. */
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

/** The route's status for a web core refusal; any other answers as a 5xx. */
const ROUTE_STATUS: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  permission_denied: 403,
  not_found: 404,
  conflict: 409,
  failed_precondition: 422,
};

/** An operation's reply as the route's response reads, so one parser serves both. */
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

/** A failed sync is the route's 422 carrying its generation; a moved revision its 409. */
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

/**
 * An add whose first sync failed after its claim: its generation, and the row
 * it left, if any, which a created one cleans up.
 */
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
  /**
   * The server answered the write with a rejection (4xx). If no row remains,
   * it registered nothing and the source may be retried.
   */
  rejected?: boolean;
}

const registrations = new WeakMap<object, Map<string, RegistrationLease>>();

export interface HttpMarketplaceSourceAddOptions {
  readonly request?: MarketplaceAddRequest;
  readonly operations?: MarketplaceSourceOperations;
  /** The host invalidates this binding before replacing the account/client. */
  readonly isCurrent?: () => boolean;
  readonly canCleanup?: () => boolean;
  /** While it serves `core.catalog.marketplace.*`, each step goes over it. */
  readonly webCore?: () =>
    | WebCoreConnection
    | null
    | Promise<WebCoreConnection | null>;
  /**
   * Keeps that connection open while a step runs: a page-scoped one would
   * otherwise close under an add or apply in flight, and its reply, the
   * staged cleanup's token, would be lost.
   */
  readonly hold?: <T>(write: () => Promise<T>) => Promise<T>;
}

/** Existing staged HTTP protocol, isolated from React and presentation. */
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
  // A hidden page (unload or bfcache) may never see its connection settle.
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
  /**
   * The web core's reply, or null when none serves the call and the route
   * answers. A connection with no live client (its signal aborted) would only
   * refuse the call unsent, so the route answers then too, as it does a sync
   * on a web core without revision 2, whose previews carry no audit. `live`
   * is the step's own check, re-read once the connection settles: a step
   * that is no longer live sends nothing, and its caller takes no route.
   */
  const viaWebCore = async (
    live: () => boolean,
    ...[method, params, callOptions]: Parameters<
      WebCoreConnection['invoker']['request']
    >
  ): Promise<WebCoreReply | null> => {
    // The sources client hands back a promise while its page's connection opens.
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
      // Unloading, only the guarded keepalive DELETE, started at once.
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
      // The account may have moved on while the web core answered.
      if (reply === null && cleanable())
        await request(stagedDeleteUrl(id, generation), {
          method: 'DELETE',
          cache: 'no-store',
          keepalive: true,
        });
    } catch {
      // Staged rows remain inert; cancellation never uses normal removal.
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
        // Only the matching settled registration is resolved here. Pending
        // writes and uncertain confirmations retain their reservation.
        if (
          lease?.uncertain &&
          !lease.confirmation &&
          identities.get(key) === lease
        ) {
          lease.uncertain = false;
          identities.delete(key);
        }
        // A read proves existence, never creation or confirmation by this session.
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
        // The server rejected the write and no row remains: nothing was
        // registered, so release the reservation for a retry.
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
      // Closed while the web core answered: no write starts after that.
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
        // A preview can describe a revision already applied by an older server
        // or another caller. Only this session's explicit confirmation may
        // complete Add or notify the picker.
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
              // The service removed the row it created: nothing to clean up.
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
      // A recovered registration may proceed after a fresh explicit preview.
      // A pending or uncertain confirmation must remain read-only.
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
        // Nothing was applied: the finally re-arms the staged cleanup.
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
          // The server rejected the confirmation; promotion is transactional,
          // so nothing was applied. Require a fresh preview before retrying.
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
  // No request starts here. The host/hook owns the session's lifetime.
  if (typeof window !== 'undefined')
    window.addEventListener('pagehide', onPageHide);
  // Each step holds the connection until its reply, and any cleanup, is handled.
  return {
    ...session,
    submit: (input) => held(() => session.submit(input)),
    retryPreview: () => held(() => session.retryPreview()),
    confirm: () => held(() => session.confirm()),
  };
}
