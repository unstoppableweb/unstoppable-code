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

export const WEB_LEDGER_FEED_CAPABILITIES: Pick<
  CanopyCapabilities,
  'ledgerFeed' | 'ledgerLocal'
> = { ledgerFeed: true, ledgerLocal: false };

export const WEB_LEDGER_FEED_PAGE_SIZE = 30;

const SEARCH_STARTS_KEPT = 16;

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
      message: 'Log in again to see the Feed.',
    };
  }
  return UNREADABLE;
}

export function createWebLedgerFeedClient(options?: {
  readonly fetchImpl?: WebLedgerFetch;
  readonly now?: () => number;
  readonly pipelineExecutionId?: string;
}): LedgerFeedClient {
  const fetchImpl: WebLedgerFetch =
    options?.fetchImpl ?? ((path, init) => fetchBackendUrl(path, init));
  const now = options?.now ?? Date.now;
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
