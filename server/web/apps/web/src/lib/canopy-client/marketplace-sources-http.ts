import type {
  MarketplaceSource,
  MarketplaceSourceActions,
  MarketplaceSourcePlugin,
  MarketplaceSourceRemoveResult,
  MarketplaceSourceStatus,
  MarketplaceSourcesClient,
  MarketplaceSourcesSnapshot,
} from '@canopy/app-core/client';
import {
  createHttpMarketplaceSourceAddSession,
  routeRowOf,
  syncRefusedUnsent,
  unserved,
} from './marketplace-source-add-session';
import { createMarketplaceSourceOperations } from '@canopy/app-core/client';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { verifiedOfficialMarketplaceProvider } from '@canopy/ui-shared/lib/unified-plugin-entry';

const LIST_PATH = '/cloud/plugin-marketplaces';

export const MARKETPLACE_SOURCE_UNAVAILABLE_TEXT =
  'This marketplace is no longer available.';
export const MARKETPLACE_SOURCE_FORBIDDEN_TEXT =
  "You don't have permission to change this marketplace.";
export const MARKETPLACE_SOURCE_REVISION_CHANGED_TEXT =
  'This marketplace changed while you were reviewing it. Select Update again to review the latest changes.';
export const MARKETPLACE_SOURCE_UPDATE_DECLINED_TEXT =
  'Update cancelled. Nothing changed.';
const SYNC_ERROR_FALLBACK_TEXT = 'The last sync failed.';
const MARKETPLACE_SOURCE_ACCOUNT_CHANGED_TEXT =
  'You switched accounts. Nothing more was changed.';

/** A previewed update the user must accept before it is confirmed. */
export interface MarketplaceSourceUpdateReview {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly revision: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export type MarketplaceSourceUpdateReviewer = (
  review: MarketplaceSourceUpdateReview,
) => Promise<boolean>;

let registeredReviewer: MarketplaceSourceUpdateReviewer | null = null;

/**
 * The mounted Marketplaces surface registers the dialog that decides on a
 * previewed update. Without one, a preview with changes is never confirmed.
 */
export function registerMarketplaceSourceUpdateReviewer(
  reviewer: MarketplaceSourceUpdateReviewer,
): () => void {
  registeredReviewer = reviewer;
  return () => {
    if (registeredReviewer === reviewer) registeredReviewer = null;
  };
}

/** The part of a fetch `Response` this adapter reads. */
export type MarketplaceSourcesHttpResponse = Pick<
  Response,
  'ok' | 'status' | 'json'
>;

export interface HttpMarketplaceSourcesClientOptions {
  readonly fetch?: (
    path: string,
    init?: RequestInit,
  ) => Promise<MarketplaceSourcesHttpResponse>;
  readonly reviewUpdate?: MarketplaceSourceUpdateReviewer;
  readonly now?: () => Date;
  readonly isCurrent?: () => boolean;
  readonly canCleanup?: () => boolean;
  /**
   * The page's web core connection (CAN-6924): list, Update and Remove go
   * over `core.catalog.marketplace.*` while it serves them, else the routes.
   * A page whose connection is still opening hands back a promise of it.
   */
  readonly webCore?: () =>
    | WebCoreConnection
    | null
    | Promise<WebCoreConnection | null>;
  /** Keeps that connection open for an Add session's steps. */
  readonly hold?: <T>(write: () => Promise<T>) => Promise<T>;
}

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

async function readJson(
  response: MarketplaceSourcesHttpResponse,
): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    return null;
  }
}

function errorText(body: unknown, fallback: string): string {
  return (isRecord(body) && stringField(body, 'error')) || fallback;
}

function failure(
  response: MarketplaceSourcesHttpResponse,
  body: unknown,
  fallback: string,
): Error {
  if (response.status === 404) {
    return new Error(MARKETPLACE_SOURCE_UNAVAILABLE_TEXT);
  }
  if (response.status === 403) {
    return new Error(MARKETPLACE_SOURCE_FORBIDDEN_TEXT);
  }
  return new Error(errorText(body, fallback));
}

/** A web core refusal as the route's status would read (404, 403, other). */
function webCoreFailure(
  error: { readonly kind: string; readonly message: string },
  fallback: string,
): Error {
  if (error.kind === 'not_found')
    return new Error(MARKETPLACE_SOURCE_UNAVAILABLE_TEXT);
  if (error.kind === 'permission_denied')
    return new Error(MARKETPLACE_SOURCE_FORBIDDEN_TEXT);
  return new Error(error.message || fallback);
}

function sourceRoute(sourceId: string, suffix = ''): string {
  return `${LIST_PATH}/${encodeURIComponent(sourceId)}${suffix}`;
}

function toActions(value: unknown): MarketplaceSourceActions {
  // Default-deny: a response without actions offers no mutation controls.
  if (!isRecord(value)) return { update: false, remove: false };
  return { update: value.update === true, remove: value.remove === true };
}

const GITHUB_PART = /^[A-Za-z0-9_.-]+$/;

function toSourceLocation(spec: unknown): {
  kind: string;
  label: string;
  url?: string;
} {
  if (isRecord(spec) && spec.type === 'github') {
    const owner = stringField(spec, 'owner');
    const repo = stringField(spec, 'repo');
    if (owner && repo && GITHUB_PART.test(owner) && GITHUB_PART.test(repo)) {
      return {
        kind: 'github',
        label: `${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}`,
      };
    }
  }
  if (isRecord(spec) && spec.type === 'url') {
    const raw = stringField(spec, 'url');
    try {
      const parsed = raw ? new URL(raw) : null;
      if (parsed && parsed.protocol === 'https:') {
        return { kind: 'url', label: parsed.host, url: parsed.toString() };
      }
    } catch {
      // Fall through to the opaque label.
    }
    return { kind: 'url', label: 'URL' };
  }
  // A desktop's private marketplace of uploaded plugins (CAN-6176 D13),
  // named by the machine, so the same plugin on two machines tells apart.
  if (isRecord(spec) && spec.type === 'desktop') {
    return {
      kind: 'desktop',
      label: stringField(spec, 'deviceLabel') ?? 'Desktop',
    };
  }
  return { kind: 'unknown', label: 'Marketplace' };
}

function toStatus(record: JsonRecord): MarketplaceSourceStatus {
  switch (record.syncStatus) {
    case 'SYNCED':
      return { state: 'valid', errors: [] };
    case 'PENDING':
      return { state: 'syncing', errors: [] };
    default:
      // ERROR, and any status this client does not know, is never valid.
      return {
        state: 'invalid',
        errors: [
          {
            label: 'Sync',
            message:
              stringField(record, 'lastSyncError') ?? SYNC_ERROR_FALLBACK_TEXT,
          },
        ],
      };
  }
}

function toAuthor(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value;
  return isRecord(value) ? stringField(value, 'name') : undefined;
}

function toPlugin(value: unknown): MarketplaceSourcePlugin | null {
  if (!isRecord(value)) return null;
  const key = stringField(value, 'pluginKey');
  if (!key) return null;
  const description = stringField(value, 'description');
  const version = stringField(value, 'version');
  const author = toAuthor(value.author);
  const categories = stringList(value.categories);
  // Cloud sources carry no install state: installation is unsupported here.
  return {
    key,
    name: stringField(value, 'name') ?? key,
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    ...(categories.length > 0 ? { categories } : {}),
    ...(author ? { author } : {}),
  };
}

/** Projects one `GET /api/cloud/plugin-marketplaces` row; null if malformed. */
export function toCloudMarketplaceSource(
  value: unknown,
): MarketplaceSource | null {
  if (!isRecord(value)) return null;
  const id = stringField(value, 'externalId');
  if (!id) return null;
  const plugins = Array.isArray(value.plugins)
    ? value.plugins
        .map(toPlugin)
        .filter((plugin): plugin is MarketplaceSourcePlugin => plugin !== null)
    : [];
  const location = toSourceLocation(value.source);
  const lastSyncAt = stringField(value, 'lastSyncAt');
  const official = verifiedOfficialMarketplaceProvider({
    id,
    sourceUrl: location.url,
  });
  return {
    id,
    name: stringField(value, 'displayName') ?? location.label,
    kind: location.kind,
    sourceLabel: location.label,
    ...(location.url ? { sourceUrl: location.url } : {}),
    ...(official ? { officialProvider: official } : {}),
    status: toStatus(value),
    ...(lastSyncAt ? { lastUpdatedAt: lastSyncAt } : {}),
    pluginCount: plugins.length,
    actions: toActions(value.actions),
    plugins,
  };
}

interface SyncEnvelope {
  readonly status: 'preview' | 'applied' | 'revision-mismatch';
  readonly revision: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

function toSyncEnvelope(body: unknown): SyncEnvelope | null {
  if (!isRecord(body) || !isRecord(body.sync)) return null;
  const sync = body.sync;
  const status = sync.status;
  const revision = stringField(sync, 'revision');
  if (
    (status !== 'preview' &&
      status !== 'applied' &&
      status !== 'revision-mismatch') ||
    !revision
  ) {
    return null;
  }
  const diff = isRecord(sync.diff) ? sync.diff : {};
  return {
    status,
    revision,
    added: stringList(diff.added),
    removed: stringList(diff.removed),
    changed: stringList(diff.changed),
  };
}

/** A sync's envelope, or the error its caller shows. */
function envelopeOf(body: unknown): SyncEnvelope {
  const envelope = toSyncEnvelope(body);
  if (envelope?.status === 'revision-mismatch') {
    // One attempt only: a retry starts again from a fresh preview.
    throw new Error(MARKETPLACE_SOURCE_REVISION_CHANGED_TEXT);
  }
  if (envelope === null) {
    throw new Error('The marketplace returned an unexpected update result.');
  }
  return envelope;
}

/**
 * Cloud source management over the existing same-origin marketplace routes.
 * Refresh re-reads inventory and never syncs GitHub; Update is an explicit
 * preview followed by a confirmation pinned to that preview's revision.
 */
export function createHttpMarketplaceSourcesClient(
  options: HttpMarketplaceSourcesClientOptions = {},
): MarketplaceSourcesClient {
  const request = options.fetch ?? fetchBackendUrl;
  const operations = createMarketplaceSourceOperations();
  const now = options.now ?? ((): Date => new Date());

  // Once the account changes, nothing more is sent for the old one and its
  // replies are dropped: an Update's apply would go out as the new account.
  const stillCurrent = (): void => {
    if (options.isCurrent?.() === false)
      throw new Error(MARKETPLACE_SOURCE_ACCOUNT_CHANGED_TEXT);
  };

  // Refused for good, the routes stand in (CAN-6859).
  const webCore = async (): Promise<WebCoreConnection | null> => {
    const connection = (await options.webCore?.()) ?? null;
    // A page waiting for its connection may get the next account's.
    stillCurrent();
    return webCoreUnlessRefused(connection);
  };
  const forCurrentAccount =
    <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      stillCurrent();
      const result = await run(...args);
      stillCurrent();
      return result;
    };

  const listRows = forCurrentAccount(async (): Promise<unknown[]> => {
    const connection = await webCore();
    if (connection !== null) {
      const reply = await connection.invoker.request(
        'core.catalog.marketplace.list',
        {},
      );
      if (!reply.ok && !unserved(reply))
        throw webCoreFailure(reply.error, 'Marketplaces could not be loaded.');
      if (reply.ok) {
        if (!isRecord(reply.value) || !Array.isArray(reply.value.marketplaces))
          throw new Error(
            'The marketplace inventory returned an unexpected result.',
          );
        return reply.value.marketplaces.map(routeRowOf);
      }
    }
    // A switch while the web core held the call answers it unserved.
    stillCurrent();
    const response = await request(LIST_PATH, { cache: 'no-store' });
    const body = await readJson(response);
    if (!response.ok) {
      throw failure(response, body, 'Marketplaces could not be loaded.');
    }
    if (!isRecord(body) || !Array.isArray(body.marketplaces))
      throw new Error(
        'The marketplace inventory returned an unexpected result.',
      );
    return body.marketplaces;
  });

  const list = async (): Promise<MarketplaceSourcesSnapshot> => {
    const rows = await listRows();
    return {
      sources: rows
        .map(toCloudMarketplaceSource)
        .filter((source): source is MarketplaceSource => source !== null),
      lastRefreshedAt: now().toISOString(),
    };
  };

  const current = async (sourceId: string): Promise<MarketplaceSource> => {
    const source = (await list()).sources.find(
      (entry) => entry.id === sourceId,
    );
    if (!source) throw new Error(MARKETPLACE_SOURCE_UNAVAILABLE_TEXT);
    return source;
  };

  const sync = forCurrentAccount(
    async (
      sourceId: string,
      payload: { readonly confirm?: true; readonly expectedRevision?: string },
    ): Promise<SyncEnvelope> => {
      const connection = await webCore();
      if (connection !== null) {
        const reply = await connection.invoker.request(
          'core.catalog.marketplace.sync',
          {
            marketplaceId: sourceId,
            mode: payload.confirm ? 'apply' : 'preview',
            expectedRevision: payload.expectedRevision ?? null,
          },
        );
        if (!reply.ok && !unserved(reply) && !syncRefusedUnsent(reply))
          throw webCoreFailure(
            reply.error,
            'The marketplace could not be updated.',
          );
        if (reply.ok) {
          if (isRecord(reply.value) && reply.value.status === 'failed')
            throw new Error(
              stringField(reply.value, 'syncError') ?? SYNC_ERROR_FALLBACK_TEXT,
            );
          return envelopeOf({ sync: reply.value });
        }
      }
      // A switch while the web core held the call answers it unserved.
      stillCurrent();
      const response = await request(sourceRoute(sourceId, '/sync'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await readJson(response);
      if (
        toSyncEnvelope(body)?.status !== 'revision-mismatch' &&
        !response.ok
      ) {
        throw failure(response, body, 'The marketplace could not be updated.');
      }
      return envelopeOf(body);
    },
  );

  /** True once it is gone (the route's 404 included), false if it stayed. */
  const deleteSource = forCurrentAccount(
    async (sourceId: string): Promise<boolean> => {
      const connection = await webCore();
      if (connection !== null) {
        const reply = await connection.invoker.request(
          'core.catalog.marketplace.delete',
          {
            marketplaceId: sourceId,
            staged: false,
            expectedSyncGeneration: null,
          },
        );
        if (reply.ok)
          return isRecord(reply.value) && reply.value.deleted === true;
        // The route's 404: already gone. Another not_found, such as the
        // connection's own, says nothing about the marketplace.
        if (reply.error.code === 'core.catalog.marketplaceNotFound')
          return true;
        if (!unserved(reply))
          throw webCoreFailure(
            reply.error,
            'The marketplace could not be removed.',
          );
      }
      // A switch while the web core held the call answers it unserved.
      stillCurrent();
      const response = await request(sourceRoute(sourceId), {
        method: 'DELETE',
        cache: 'no-store',
      });
      const body = await readJson(response);
      if (response.status === 404) return true;
      if (!response.ok) {
        throw failure(response, body, 'The marketplace could not be removed.');
      }
      return isRecord(body) && body.deleted === true;
    },
  );

  return {
    operations,
    createAddSession: (context) =>
      createHttpMarketplaceSourceAddSession({
        request,
        // Never throws on an account switch: the session checks its own
        // isCurrent and canCleanup once the connection settles.
        webCore: async () =>
          webCoreUnlessRefused((await options.webCore?.()) ?? null),
        ...(options.hold === undefined ? {} : { hold: options.hold }),
        operations,
        isCurrent: () =>
          options.isCurrent?.() !== false && context?.isCurrent() !== false,
        canCleanup: (): boolean => {
          const hostPermission = options.canCleanup?.();
          const sessionPermission = context?.canCleanup();
          return (
            hostPermission !== false &&
            sessionPermission !== false &&
            (hostPermission === true || sessionPermission === true)
          );
        },
      }),
    list,
    refreshAll: list,

    async update(sourceId) {
      const before = await current(sourceId);
      const preview = await sync(sourceId, {});
      if (preview.status === 'applied') return current(sourceId);
      const hasChanges =
        preview.added.length > 0 ||
        preview.removed.length > 0 ||
        preview.changed.length > 0;
      if (hasChanges) {
        const reviewer = options.reviewUpdate ?? registeredReviewer;
        const accepted = reviewer
          ? await reviewer({
              sourceId,
              sourceName: before.name,
              revision: preview.revision,
              added: preview.added,
              removed: preview.removed,
              changed: preview.changed,
            })
          : false;
        if (!accepted) throw new Error(MARKETPLACE_SOURCE_UPDATE_DECLINED_TEXT);
      }
      const confirmed = await sync(sourceId, {
        confirm: true,
        expectedRevision: preview.revision,
      });
      if (confirmed.status !== 'applied') {
        throw new Error(
          'The marketplace returned an unexpected update result.',
        );
      }
      return current(sourceId);
    },

    async remove(sourceId): Promise<MarketplaceSourceRemoveResult> {
      if ((await deleteSource(sourceId)) === true) return { removed: true };
      // Nothing was deleted: report the authoritative state, not a guess.
      const survivor = (await list()).sources.find(
        (entry) => entry.id === sourceId,
      );
      if (!survivor) return { removed: true };
      throw new Error('The marketplace could not be removed.');
    },
  };
}
