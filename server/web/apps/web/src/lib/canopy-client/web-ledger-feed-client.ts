import type { CanopyCapabilities } from '@canopy/app-core';
import type { LedgerFeedClient } from '@canopy/app-core/ledger';
import {
  LEDGER_MIRROR_CAPABILITIES_HEADER,
  LEDGER_MIRROR_OPERATIONS_CAPABILITY,
  LedgerMirrorEntryResponseV2Schema,
  LedgerMirrorSearchResponseV2Schema,
  LedgerSyncErrorResponseSchema,
  type LedgerMirrorSearchRequestV2,
} from '@canopy/protocol/ledger-sync';
import {
  ledgerActorLabelFromMirror,
  ledgerFeedRowFromMirror,
  ledgerFeedSearchFilters,
  ledgerMirrorHistoryRevision,
  ledgerViewEntryFromMirror,
  type LedgerFeedPage,
  type LedgerViewResult,
} from '@canopy/protocol/ledger-view';
import { fetchBackendUrl } from '@/lib/backend-api/base';

/**
 * What the web declares for the Feed: it reads the mirror and holds no Ledger
 * of its own, so it has no local scopes, composer, changes or navigation.
 * Only the Feed page mounts it, and only while the Ledger flag is on.
 */
export const WEB_LEDGER_FEED_CAPABILITIES: Pick<
  CanopyCapabilities,
  'ledgerFeed' | 'ledgerLocal'
> = { ledgerFeed: true, ledgerLocal: false };

/** Rows per page, matching the desktop Feed. */
export const WEB_LEDGER_FEED_PAGE_SIZE = 30;

// Cursors whose search start is remembered; the oldest is forgotten first.
const SEARCH_STARTS_KEPT = 16;

// Paths are after the backend base: these are `/api/account/ledger/...`. The
// browser routes always read version 2, so global rows are included.
const SEARCH_PATH = '/account/ledger/search';

function entryPath(entryId: string, beforeRevision: number | null): string {
  const path = `/account/ledger/entries/${encodeURIComponent(entryId)}`;
  return beforeRevision === null
    ? path
    : `${path}?beforeRevision=${String(beforeRevision)}`;
}

type WebLedgerFetch = (path: string, init: RequestInit) => Promise<Response>;

const UNREADABLE: LedgerViewResult<never> = {
  status: 'error',
  reason: 'UNKNOWN',
  message: "Couldn't reach the Feed.",
};

const ENTRY_NOT_AVAILABLE: LedgerViewResult<never> = {
  status: 'error',
  reason: 'NOT_FOUND',
  message: 'This entry is no longer available.',
};

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    return null;
  }
}

/**
 * A refused read. The flag being off reads as the Ledger being off; an
 * expired cursor starts the search over; a sign-in or permission failure is
 * an error, never an empty Feed.
 */
async function failureFor(
  response: Response,
): Promise<LedgerViewResult<never>> {
  const parsed = LedgerSyncErrorResponseSchema.safeParse(
    await readJson(response),
  );
  const code = parsed.success ? parsed.data.error.code : null;
  if (code === 'ledger_cursor_expired') {
    return {
      status: 'error',
      reason: 'CURSOR_EXPIRED',
      message: 'The search ended. Search again.',
    };
  }
  if (code === 'ledger_not_found') return ENTRY_NOT_AVAILABLE;
  if (response.status === 404)
    return { status: 'unavailable', reason: 'disabled' };
  if (response.status === 401 || response.status === 403) {
    return {
      status: 'error',
      reason: 'FORBIDDEN',
      message: 'Sign in again to see the Feed.',
    };
  }
  return UNREADABLE;
}

/**
 * The web Feed's reads, through the browser-session mirror routes. Every row
 * is another device's or a teammate's, so every row is read only. Nothing is
 * cached here or persisted; the store holding it lives as long as the page.
 */
export function createWebLedgerFeedClient(options?: {
  readonly fetchImpl?: WebLedgerFetch;
  readonly now?: () => number;
  /** Only the entries of this workflow run's agents (CAN-6422). */
  readonly pipelineExecutionId?: string;
}): LedgerFeedClient {
  const fetchImpl: WebLedgerFetch =
    options?.fetchImpl ?? ((path, init) => fetchBackendUrl(path, init));
  const now = options?.now ?? Date.now;
  // When each cursor's search started. The mirror seals a search's filters
  // into its cursor, so every page counts the period back from that start,
  // as the desktop Feed's session does.
  const searchStarts = new Map<string, number>();

  const send = async (
    path: string,
    init: RequestInit,
  ): Promise<Response | null> => {
    try {
      const headers = new Headers(init.headers);
      headers.set(
        LEDGER_MIRROR_CAPABILITIES_HEADER,
        LEDGER_MIRROR_OPERATIONS_CAPABILITY,
      );
      return await fetchImpl(path, {
        cache: 'no-store',
        ...init,
        headers,
      });
    } catch {
      return null;
    }
  };

  return {
    async listFeedWork() {
      return { status: 'unavailable', reason: 'no_scope' };
    },

    async searchFeed(request): Promise<LedgerViewResult<LedgerFeedPage>> {
      // The web holds nothing of its own to show for this device.
      if (request.audience === 'this_device') {
        return {
          status: 'ok',
          value: {
            rows: [],
            actors: [],
            nextCursor: null,
            hasMore: false,
            notice: null,
          },
        };
      }
      const cursor = request.peek === true ? undefined : request.cursor;
      const startedAt =
        (cursor === undefined ? undefined : searchStarts.get(cursor)) ?? now();
      const body: LedgerMirrorSearchRequestV2 = {
        ...ledgerFeedSearchFilters(request.query, request.filters, startedAt),
        audience: request.audience,
        includeArchived: request.filters.includeArchived,
        ...(options?.pipelineExecutionId === undefined
          ? {}
          : { pipelineExecutionId: options.pipelineExecutionId }),
        sort: 'updated_desc',
        limit: WEB_LEDGER_FEED_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      };
      const response = await send(SEARCH_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response === null) return UNREADABLE;
      if (!response.ok) return failureFor(response);
      const page = LedgerMirrorSearchResponseV2Schema.safeParse(
        await readJson(response),
      );
      if (!page.success) return UNREADABLE;
      const { nextCursor } = page.data;
      if (request.peek !== true && nextCursor !== null) {
        searchStarts.set(nextCursor, startedAt);
        if (searchStarts.size > SEARCH_STARTS_KEPT) {
          const oldest = searchStarts.keys().next();
          if (oldest.done !== true) searchStarts.delete(oldest.value);
        }
      }
      return {
        status: 'ok',
        value: {
          rows: page.data.entries.map(ledgerFeedRowFromMirror),
          actors: page.data.actors.map(ledgerActorLabelFromMirror),
          // A look for newer activity keeps no search to page.
          nextCursor: request.peek === true ? null : page.data.nextCursor,
          hasMore: page.data.hasMore,
          notice: null,
        },
      };
    },

    async getFeedEntry(request) {
      let beforeRevision: number | null = null;
      if (request.historyCursor !== undefined) {
        beforeRevision = ledgerMirrorHistoryRevision(request.historyCursor);
        if (beforeRevision === null) {
          return {
            status: 'error',
            reason: 'INVALID_INPUT',
            message: 'Invalid history page.',
          };
        }
      }
      const response = await send(entryPath(request.entryId, beforeRevision), {
        method: 'GET',
      });
      if (response === null) return UNREADABLE;
      // A missing entry and one this reader may not see read the same.
      if (response.status === 404) return ENTRY_NOT_AVAILABLE;
      if (!response.ok) return failureFor(response);
      const entry = LedgerMirrorEntryResponseV2Schema.safeParse(
        await readJson(response),
      );
      if (!entry.success) return UNREADABLE;
      return { status: 'ok', value: ledgerViewEntryFromMirror(entry.data) };
    },
  };
}
