import type { FeedItem } from '@canopy/protocol';
import type { TelemetryExpensiveRun } from '@canopy/protocol/telemetry';
import { safeErrorMeta } from '@canopy/backend-logging';
import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isCanonicalUuid } from '@/lib/uuid';
import {
  tryAuthorizeOrgTranscriptAccess,
  type OrgTranscriptAccess,
} from './authz';
import { qualifyingTurnSql } from './session-selection';

/**
 * Entry points into the Transcripts pages (feed session cards, the member
 * profile's sessions). Viewer-specific: callers apply these after any shared
 * hydration or cache, never inside it, since the links exist only for owners
 * with the flag on.
 *
 * Routes start `startTranscriptLinkAccess` as soon as the viewer and org are
 * known, so the authorization overlaps the feed or usage work and only one
 * small indexed lookup remains after it. That also runs the authorization for
 * responses that end up with nothing to link, or that the route rejects; it
 * never replaces the route's own authorization. A refused viewer costs that
 * authorization and no lookup. Links are best-effort: a failed authorization
 * or lookup returns the items without links, so it never fails the Timeline
 * or usage response it decorates.
 */

const logger = loggerFor('org-transcripts');

/** Pairs per lookup statement, well under the driver's bind-parameter limit. */
const LINK_LOOKUP_CHUNK = 1000;

/** Runs a link lookup, answering null (no links) when it throws. */
async function bestEffortLinks<T>(lookup: () => Promise<T>): Promise<T | null> {
  try {
    return await lookup();
  } catch (error) {
    logger.warn('Transcript link lookup failed', safeErrorMeta(error));
    return null;
  }
}

/**
 * Starts the link authorization for a viewer. Never rejects: a refused
 * viewer or a failed check answers null, so a route may drop the promise.
 */
export function startTranscriptLinkAccess(
  viewerUserId: number,
  orgExternalId: string,
): Promise<OrgTranscriptAccess | null> {
  return bestEffortLinks(() =>
    tryAuthorizeOrgTranscriptAccess(viewerUserId, orgExternalId),
  );
}

interface WorktreeChatPair {
  worktreeExternalId: string;
  clientChatId: string;
}

/**
 * Canonical session IDs for `(worktree external ID, clientChatId)` pairs,
 * keyed `worktreeExternalId:clientChatId` as the caller wrote them: the
 * lowest-id qualifying turn of the session up to now, the list's own rule.
 * Pairs whose worktree ID isn't a canonical UUID can't match a worktree and
 * are skipped without costing the others their links.
 */
export async function canonicalSessionIdsForWorktreeChats(
  access: OrgTranscriptAccess,
  pairs: readonly WorktreeChatPair[],
): Promise<Map<string, string>> {
  const unique = new Map<string, WorktreeChatPair>();
  for (const pair of pairs) {
    if (!isCanonicalUuid(pair.worktreeExternalId)) continue;
    unique.set(`${pair.worktreeExternalId}:${pair.clientChatId}`, pair);
  }
  const result = new Map<string, string>();
  if (unique.size === 0) return result;
  const now = new Date();
  const all = [...unique.values()];
  for (let start = 0; start < all.length; start += LINK_LOOKUP_CHUNK) {
    const chunk = all.slice(start, start + LINK_LOOKUP_CHUNK);
    const rows = await prisma.$queryRaw<
      {
        worktree_external_id: string;
        client_chat_id: string;
        session_id: string;
      }[]
    >`
      SELECT DISTINCT ON (v.worktree_external_id, v.client_chat_id)
             v.worktree_external_id, v.client_chat_id,
             t.external_id::text AS session_id
      FROM (VALUES ${Prisma.join(
        chunk.map(
          (pair) =>
            Prisma.sql`(${pair.worktreeExternalId}::text, ${pair.clientChatId}::text)`,
        ),
      )}) AS v(worktree_external_id, client_chat_id)
      JOIN worktrees w ON w.external_id = v.worktree_external_id::uuid
      JOIN transcript_turns t
        ON t.worktree_id = w.id AND t.client_chat_id = v.client_chat_id
      WHERE ${qualifyingTurnSql(access.orgId, 't')}
        AND t.completed_at <= ${now}
      ORDER BY v.worktree_external_id, v.client_chat_id, t.id`;
    for (const row of rows) {
      result.set(
        `${row.worktree_external_id}:${row.client_chat_id}`,
        row.session_id,
      );
    }
  }
  return result;
}

/**
 * Sets `transcriptSessionId` on each `agent_session` item whose session has a
 * qualifying turn, for an owner with the flag on. One field carries both
 * conditions; other viewers get the items unchanged. `access` comes from
 * `startTranscriptLinkAccess`.
 */
export async function withFeedTranscriptLinks(
  access: Promise<OrgTranscriptAccess | null>,
  items: readonly FeedItem[],
): Promise<FeedItem[]> {
  const sessions = items.flatMap((item) =>
    item.type === 'agent_session' && item.worktreeId !== null
      ? [
          {
            worktreeExternalId: item.worktreeId,
            clientChatId: item.clientChatId,
          },
        ]
      : [],
  );
  if (sessions.length === 0) return [...items];
  const ids = await bestEffortLinks(async () => {
    const granted = await access;
    return granted === null
      ? null
      : canonicalSessionIdsForWorktreeChats(granted, sessions);
  });
  if (ids === null) return [...items];
  return items.map((item) => {
    if (item.type !== 'agent_session') return item;
    const id = ids.get(`${item.worktreeId}:${item.clientChatId}`);
    return id === undefined ? item : { ...item, transcriptSessionId: id };
  });
}

/**
 * Sets `transcriptSessionId` (or null) on each expensive run for an owner
 * with the flag on; other viewers get the runs unchanged. A run's
 * `sessionId` is `worktreeExternalId:sessionKey`, and only a session keyed by
 * its `clientChatId` can have a transcript. `access` comes from
 * `startTranscriptLinkAccess`.
 */
export async function withExpensiveRunTranscriptLinks(
  access: Promise<OrgTranscriptAccess | null>,
  runs: readonly TelemetryExpensiveRun[],
): Promise<TelemetryExpensiveRun[]> {
  if (runs.length === 0) return [...runs];
  const pairs = runs.flatMap((run) => {
    const prefix = `${run.worktreeId}:`;
    return run.sessionId.startsWith(prefix)
      ? [
          {
            worktreeExternalId: run.worktreeId,
            clientChatId: run.sessionId.slice(prefix.length),
          },
        ]
      : [];
  });
  const ids = await bestEffortLinks(async () => {
    const granted = await access;
    return granted === null
      ? null
      : canonicalSessionIdsForWorktreeChats(granted, pairs);
  });
  if (ids === null) return [...runs];
  return runs.map((run) => ({
    ...run,
    transcriptSessionId: ids.get(run.sessionId) ?? null,
  }));
}
