// ---------------------------------------------------------------------------
// On-PR provenance writer (CAN-383).
//
// After a telemetry ingest commits, annotate each org-connected PR with a
// single Canopy-owned comment carrying the run's provenance rollup (intent,
// models, cost, tokens, gated run link). Diff stats are intentionally omitted —
// GitHub already shows them natively on the same PR. The comment is idempotent:
// a hidden marker lets a re-sync find and PATCH the existing comment instead of
// duplicating it, and the open->merge lifecycle refreshes it in place.
//
// Purely additive and best-effort: a failed GitHub write must never affect
// telemetry ingest, the feed, or any other PR's write. Every PR write is
// isolated (`Promise.allSettled` + per-PR try/catch), the whole writer is
// wrapped so it can never reject into the ingest path, and comment state is
// persisted ONLY after a confirmed 2xx so a failure naturally retries.
//
// Privacy (CAN-373): assembled only from plaintext rollup metadata + a
// membership-gated run link. Intent text is `Plan.summary`/`title` (public-safe)
// and never the encrypted body. No token, comment body, or PII is ever logged.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { buildOwnerScopeFilter } from '@/lib/telemetry/telemetry-rollup';
import { enrichPrProvenance, type PrProvenance } from '@/lib/feed/feed-hydrate';
import { feedScopeFromOwner } from '@/lib/feed/feed-publish';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';
import {
  getIssueComment,
  isGitHubApiError,
  isGitHubInstallationTokenError,
  listIssueComments,
  parsePrUrl,
  patchIssueComment,
  postIssueComment,
} from './app-client';
import { resolveOrganizationGitHubConnection } from './org-connection';
import { resolveBrandFromHost } from '@/lib/brand';
// Shared with the desktop reconciliation sweep that writes this id; see the
// constant's doc comment for why it is protocol-owned rather than duplicated.
import { PR_RECONCILIATION_CLIENT_LOCAL_ID } from '@canopy/protocol/telemetry';

const logger = loggerFor('pr-provenance-writer');

/**
 * Hidden marker version; bump if the comment schema changes materially.
 *
 * NOTE: the marker is part of the hashed body, so bumping this — or changing
 * the brand display name — invalidates every stored `provenanceBodyHash` and
 * triggers exactly one fleet-wide re-PATCH of all existing comments. That is
 * intended when the rendering genuinely changed; do not bump it casually.
 */
const PROVENANCE_MARKER_VERSION = 'v1';
/** Re-post throttle window (mirrors the CAN-405 authoritative PR TTL). */
const PROVENANCE_WRITE_TTL_MS = 5 * 60 * 1000;
/**
 * How stale a confirmed post may get before the content-hash skip is bypassed
 * and we PATCH anyway.
 *
 * The hash skip returns before the PATCH, and that PATCH is the only call that
 * surfaces the 404 driving `clearProvenanceCommentId()` + re-post. Without a
 * bypass, a comment deleted (or hand-edited) on GitHub after the rollup went
 * stable would never be restored, because the rollup of a merged PR stops
 * changing and the hash matches forever. This revalidation keeps that self-heal
 * alive at a negligible cost: one PATCH per comment per day, versus one per
 * comment per 5-minute TTL before the hash skip existed.
 */
const PROVENANCE_REVALIDATE_MS = 24 * 60 * 60 * 1000;
/** Max concurrent GitHub comment writes (mirrors the CAN-405 fetch cap). */
const PROVENANCE_WRITE_CONCURRENCY = 5;
/**
 * Max PR rows one ingest may consider. The candidate set grows monotonically
 * per worktree (and unboundedly on the synthetic reconciliation container), so
 * an unbounded scan turns a single ingest into a fleet-wide GitHub rewrite.
 */
const PROVENANCE_MAX_PRS_PER_INGEST = 50;

interface CommittedPrRow {
  id: number;
  externalId: string;
  worktreeId: number;
  prUrl: string;
  mergedAt: Date | null;
  provenanceCommentId: bigint | null;
  provenancePostedAt: Date | null;
  /** sha256 hex of the body last written to GitHub; null on legacy rows. */
  provenanceBodyHash: string | null;
  /**
   * Non-null: `WorktreePullRequest.worktree` is a required Prisma relation
   * (`worktreeId Int` + cascade FK). Kept narrow on purpose so the reserved-name
   * guard below is compile-time enforced rather than silently optional-chained.
   */
  worktree: { clientLocalId: string };
}

export interface WritePrProvenanceParams {
  user: CurrentCanopyApiUser;
  ownerData: SharedResourceOwnerData;
  /** Internal worktree ids touched by the committed ingest. */
  worktreeIds: readonly number[];
}

/** Hidden idempotency marker unique to a PR (public-safe external id). */
function provenanceMarker(prExternalId: string): string {
  return `<!-- canopy-provenance:${PROVENANCE_MARKER_VERSION} pr=${prExternalId} -->`;
}

/** Resolve the deployment's canonical public origin for absolute run links. */
function publicOrigin(): string | null {
  const configured = process.env.BETTER_AUTH_URL;
  if (!configured || configured.trim().length === 0) {
    return null;
  }
  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

/**
 * Externally-visible product name for the comment copy. The post-commit ingest
 * path has no request/host context, so use the deployment's configured default
 * brand — whitelabel builds render their own name instead of a hard-coded one.
 */
function brandDisplayName(): string {
  // `resolveBrandFromHost(null)` always returns the default brand; the fallback
  // literal is an unreachable type guard (`apps/web/src/lib` is not scanned by
  // the user-facing branding check).
  return resolveBrandFromHost(null)?.displayName ?? 'Canopy';
}

/** Inserted after `@`/`#` to break GitHub mention/reference autolinking. */
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

/** Break `@mention`/`#ref` autolinking so user text can't notify accounts. */
function neutralizeMentions(value: string): string {
  return value.replace(/([@#])/g, `$1${ZERO_WIDTH_SPACE}`);
}

/**
 * Sanitize user-controlled text for a markdown table cell: strip newlines,
 * escape table-breaking pipes/backslashes, and neutralize mentions.
 */
function sanitizeTableCell(value: string): string {
  return neutralizeMentions(
    value
      .replace(/[\r\n]+/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|'),
  ).trim();
}

export interface ProvenanceCommentParams {
  brandName: string;
  marker: string;
  intentSummary: string | null;
  planTitle: string | null;
  /** Relative path to the plan view (`/plans/{id}` or
   * `/plans/implemented/{id}`); linkified only against an absolute origin. */
  planUrl: string | null;
  /** All distinct primary-work models; header pluralizes when >1. */
  models: string[];
  totalCostUsd: number | null;
  totalTokens: number | null;
  runUrl: string | null;
}

/** Build the markdown comment body with a hidden idempotency marker. */
export function buildProvenanceCommentBody(
  params: ProvenanceCommentParams,
): string {
  const lines: string[] = [
    params.marker,
    '',
    `### ${params.brandName} summary`,
    '',
  ];
  lines.push(
    params.intentSummary && params.intentSummary.trim().length > 0
      ? neutralizeMentions(params.intentSummary.trim())
      : `This PR was produced with ${params.brandName} agent assistance.`,
  );
  lines.push('');

  const rows: string[] = [];
  if (params.models.length > 0) {
    // Pluralize the header when more than one model did the work; GitHub already
    // shows the diff stats natively, so no `Changes` row is rendered.
    const header = params.models.length > 1 ? 'Models' : 'Model';
    const value = params.models
      .map((model) => sanitizeTableCell(model))
      .join(', ');
    rows.push(`| ${header} | ${value} |`);
  }
  if (params.totalCostUsd !== null) {
    rows.push(`| Cost | $${params.totalCostUsd.toFixed(2)} |`);
  }
  if (params.totalTokens !== null) {
    rows.push(`| Tokens | ${params.totalTokens.toLocaleString('en-US')} |`);
  }
  if (params.planTitle || params.planUrl) {
    const label = params.planTitle
      ? sanitizeTableCell(params.planTitle)
      : 'View plan';
    // Only linkify against an absolute origin; a relative `/plans/...` would
    // resolve against github.com in the posted comment (same guard as the run
    // link below), so fall back to the plain label when none is configured.
    const origin = params.planUrl ? publicOrigin() : null;
    const cell =
      params.planUrl && origin
        ? `[${label}](${origin}${params.planUrl})`
        : label;
    rows.push(`| Plan | ${cell} |`);
  }
  if (rows.length > 0) {
    lines.push('| Metric | Value |', '| --- | --- |', ...rows, '');
  }

  if (params.runUrl) {
    // Only render an absolute link. Without a configured origin the relative
    // `/runs/...` would resolve against github.com in the posted comment, so
    // omit the link rather than emit a wrong destination.
    const origin = publicOrigin();
    if (origin) {
      lines.push(`[View run](${origin}${params.runUrl})`, '');
    }
  }

  lines.push(
    '<sub>Rollup metadata only. No transcript or prompt content is included.</sub>',
  );
  return lines.join('\n');
}

/**
 * Does this rollup contain anything worth saying on a PR?
 *
 * Deliberately computed from the very same `ProvenanceCommentParams` the
 * renderer above branches on — not from the upstream `PrProvenance` — so the
 * predicate and the rendering cannot drift apart. Without it, a rollup with
 * nothing in it renders only the generic fallback line, which is a public
 * claim of agent involvement backed by zero evidence.
 *
 * Semantics worth knowing, scoped to the cost/token fields only: the cost query
 * is `COALESCE(SUM(...), 0)` under a `GROUP BY`, so a worktree with zero
 * completed turns produces NO row (`totalCostUsd === null`), while a worktree
 * with turns that happened to cost nothing produces `0`. That is why the
 * cost/token checks are `!== null` rather than truthiness: a `$0.00 / 0 tokens`
 * table is evidence of an observed run and SHOULD post.
 *
 * That null-vs-zero rule explains the cost/token arms in isolation; it does NOT
 * describe the predicate as a whole. Plan and run fields are independent
 * evidence, so a rollup with a correlated plan but no completed turns still
 * posts.
 */
export function hasProvenanceEvidence(
  params: ProvenanceCommentParams,
): boolean {
  return (
    params.models.length > 0 ||
    params.totalCostUsd !== null ||
    params.totalTokens !== null ||
    // `intentSummary` is `planSummary ?? planTitle`, so today it is implied by
    // the `planTitle` arm below (`Plan.title` is non-nullable). Listed anyway
    // so the predicate cannot silently start gating out real rendered content
    // if that schema detail ever changes.
    Boolean(params.intentSummary) ||
    Boolean(params.planTitle) ||
    Boolean(params.planUrl) ||
    Boolean(params.runUrl)
  );
}

/**
 * Stable content fingerprint of a rendered comment body. The body is a pure
 * function of the rollup + marker + brand with nothing time-varying in it, so
 * hash equality is exactly the "nothing changed, do not PATCH" predicate.
 */
function bodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * Decide whether to (re)write this PR's provenance comment. Write when it was
 * never posted, when the last post predates a subsequent merge (finalize the
 * open->merge transition), or when the throttle window has elapsed.
 */
function shouldWrite(pr: CommittedPrRow, nowMs: number): boolean {
  if (pr.provenanceCommentId === null || pr.provenancePostedAt === null) {
    return true;
  }
  if (
    pr.mergedAt !== null &&
    pr.provenancePostedAt.getTime() < pr.mergedAt.getTime()
  ) {
    return true;
  }
  return nowMs - pr.provenancePostedAt.getTime() >= PROVENANCE_WRITE_TTL_MS;
}

async function persistPosted(
  prId: number,
  commentId: bigint,
  hash: string,
): Promise<void> {
  await prisma.worktreePullRequest.update({
    where: { id: prId },
    data: {
      provenanceCommentId: commentId,
      provenancePostedAt: new Date(),
      provenanceBodyHash: hash,
    },
  });
}

/** Reset the stored comment state so a deleted comment is re-created next time. */
async function clearProvenanceCommentId(prId: number): Promise<void> {
  await prisma.worktreePullRequest.update({
    where: { id: prId },
    data: {
      provenanceCommentId: null,
      provenancePostedAt: null,
      provenanceBodyHash: null,
    },
  });
}

/**
 * Outcome of one PR's write, for warnings the caller aggregates rather than
 * emitting per row.
 */
type WriteOnePrResult = 'done' | 'reserved-name-collision';

async function writeOnePr(
  installationId: number,
  pr: CommittedPrRow,
  provenance: PrProvenance | undefined,
  brandName: string,
  nowMs: number,
): Promise<WriteOnePrResult> {
  const parsed = parsePrUrl(pr.prUrl);
  if (!parsed) {
    return 'done';
  }
  // `enrichPrProvenance` populates an entry for EVERY requested worktree on
  // success (all-null when there is no data) and returns an empty map on any
  // error. So a missing entry means "the enrichment query failed", not "there
  // is no provenance" — unknown is not empty, and we must not comment on it.
  if (provenance === undefined) {
    return 'done';
  }
  if (!shouldWrite(pr, nowMs)) {
    return 'done';
  }

  // Prefer the collaborative shared-plan view; otherwise link the read-only
  // implemented-plan view. Either exists only when a plan was correlated.
  const planUrl = provenance.sharedPlanId
    ? `/plans/${provenance.sharedPlanId}`
    : provenance.planId
      ? `/plans/implemented/${provenance.planId}`
      : null;

  const params: ProvenanceCommentParams = {
    brandName,
    marker: provenanceMarker(pr.externalId),
    intentSummary: provenance.planSummary ?? provenance.planTitle ?? null,
    planTitle: provenance.planTitle ?? null,
    planUrl,
    models: provenance.models,
    totalCostUsd: provenance.totalCostUsd,
    totalTokens: provenance.totalTokens,
    runUrl: provenance.runUrl,
  };

  // Nothing to say: suppress before ANY GitHub call. Listing comments here
  // would burn an API request per row on exactly the rows we never touch.
  if (!hasProvenanceEvidence(params)) {
    return 'done';
  }

  // The reconciliation sweep's synthetic container recovers historical merges
  // Canopy did not necessarily produce. It has no turns by construction, so
  // the evidence gate above already covers it; reaching here means a REAL
  // worktree collided with the reserved name. Signal rather than mis-attribute.
  if (pr.worktree.clientLocalId === PR_RECONCILIATION_CLIENT_LOCAL_ID) {
    // Reported once per ingest by the caller, not once per row: this fires on
    // every ingest for every colliding PR, so a per-row warning would be
    // chronic log noise for a single underlying condition.
    return 'reserved-name-collision';
  }

  const body = buildProvenanceCommentBody(params);
  const hash = bodyHash(body);

  try {
    // Mutable so a comment discovered to be gone (404, from either the read
    // probe or the PATCH) can null it out and fall through to the shared
    // list/post tail below, which re-creates it.
    let commentId: bigint | null = pr.provenanceCommentId;

    if (commentId !== null) {
      // Nothing changed since the last confirmed write: skip the write. This
      // can never suppress a first POST (guarded by the non-null id above), and
      // a legacy row with a null hash still PATCHes once to backfill it.
      //
      // Deliberate: the IN-WINDOW skip persists nothing, so `shouldWrite` stays
      // true and the body is simply re-rendered and re-hashed each ingest (pure
      // CPU, no I/O) until the post ages past PROVENANCE_REVALIDATE_MS. At that
      // point ONE read runs, and a write to GitHub follows only if the comment
      // actually diverged or vanished.
      //
      // `provenancePostedAt` therefore means "when the current content was last
      // posted OR verified intact" — NOT "when it was last written". The
      // stale-path intact branch below banks a successful verification into it
      // on purpose; see the comment there.
      const hashMatches =
        pr.provenanceBodyHash !== null && pr.provenanceBodyHash === hash;
      const staleMs =
        pr.provenancePostedAt === null
          ? Number.POSITIVE_INFINITY
          : nowMs - pr.provenancePostedAt.getTime();

      if (hashMatches && staleMs < PROVENANCE_REVALIDATE_MS) {
        return 'done';
      }

      if (hashMatches) {
        // Stale but content-identical. Probe with a READ, never a PATCH: a
        // PATCH used as a liveness check records a content edit on GitHub every
        // time, so a periodic revalidation would grow an "edited N times"
        // history on every comment forever — the exact artifact the hash skip
        // exists to eliminate. A GET surfaces the same 404 for free, and its
        // body additionally lets us detect a hand-edited comment.
        const live = await getIssueComment(
          installationId,
          parsed.owner,
          parsed.repo,
          commentId,
        ).catch((error: unknown) => {
          // Only a comment-endpoint 404 means it was deleted on GitHub.
          // Token-mint failures must retry later without clearing provenance.
          if (
            isGitHubApiError(error) &&
            error.status === 404 &&
            !isGitHubInstallationTokenError(error)
          ) {
            return null;
          }
          throw error;
        });

        if (live === null) {
          // Deleted: drop the stale id and fall through to list/post, which
          // re-creates it. This is the self-heal the hash skip would otherwise
          // have made unreachable.
          await clearProvenanceCommentId(pr.id);
          commentId = null;
          // Byte-for-byte on purpose: the body is a deterministic render, so
          // any difference means someone edited it. This assumes GitHub returns
          // a comment body exactly as written (no line-ending or whitespace
          // normalization). If that assumption were ever wrong the symptom is
          // benign but visible — one needless PATCH per comment per
          // revalidation window — and 404 remains the only unconditional
          // trigger, so the self-heal does not depend on this comparison.
        } else if (live.body === body) {
          // Still present and byte-identical. Nothing to write — but bank the
          // successful revalidation so the next probe is a full window away
          // rather than on every subsequent ingest. This is why
          // `provenancePostedAt` means "last posted OR verified intact": it
          // advances here with no GitHub write behind it, which also keeps the
          // row from re-floating to the head of the never-posted-first
          // candidate ordering.
          await persistPosted(pr.id, commentId, hash);
          return 'done';
        }
        // Otherwise it diverged (hand-edited): fall through and PATCH it back.
      }
    }

    if (commentId !== null) {
      try {
        await patchIssueComment(
          installationId,
          parsed.owner,
          parsed.repo,
          commentId,
          body,
        );
        // Refresh the throttle marker and content hash; the id is unchanged.
        await persistPosted(pr.id, commentId, hash);
        return 'done';
      } catch (error) {
        // Token-mint failures and anything but a comment-endpoint 404
        // must retry the same comment later via the outer handler.
        if (
          !isGitHubApiError(error) ||
          error.status !== 404 ||
          isGitHubInstallationTokenError(error)
        ) {
          throw error;
        }
        // Comment-endpoint 404: it was deleted. Clear the stale id and fall
        // through to the list/post path so it self-heals instead of
        // PATCH-404ing on every future ingest.
        await clearProvenanceCommentId(pr.id);
      }
    }

    // No stored id: look for our marker comment first so a POST that succeeded
    // on GitHub but failed before we persisted the id is PATCHed on retry
    // instead of duplicated.
    const existing = await listIssueComments(
      installationId,
      parsed.owner,
      parsed.repo,
      parsed.prNumber,
    );
    const marker = provenanceMarker(pr.externalId);
    // Only trust a marker on a Bot-authored comment: the marker is public, so a
    // human collaborator could paste it, and the App has permission to edit
    // others' comments — matching on body alone would let us overwrite theirs.
    const found = existing.find(
      (comment) =>
        comment.authorType === 'Bot' && comment.body.includes(marker),
    );
    if (found) {
      await patchIssueComment(
        installationId,
        parsed.owner,
        parsed.repo,
        found.id,
        body,
      );
      await persistPosted(pr.id, BigInt(found.id), hash);
      return 'done';
    }

    const created = await postIssueComment(
      installationId,
      parsed.owner,
      parsed.repo,
      parsed.prNumber,
      body,
    );
    // Persist ONLY after the confirmed 2xx above.
    await persistPosted(pr.id, BigInt(created.id), hash);
  } catch (error) {
    // Log-don't-throw: a 403 (write scope not yet granted) / 404 / 5xx / timeout
    // is an expected, tolerable no-op. No token, comment body, or PII logged.
    logger.warn('Failed to write PR provenance comment', {
      repo: `${parsed.owner}/${parsed.repo}`,
      prNumber: parsed.prNumber,
      error,
    });
  }
  return 'done';
}

/**
 * Annotate the org-connected PRs touched by a committed ingest with their
 * provenance comment. Fully best-effort and non-blocking: no-ops when the owner
 * has no active GitHub connection, and can never reject into the ingest path.
 */
export async function writePrProvenance(
  params: WritePrProvenanceParams,
): Promise<void> {
  try {
    const connection = await resolveOrganizationGitHubConnection(
      params.ownerData,
    );
    if (!connection) {
      return;
    }

    const scope = feedScopeFromOwner(params.ownerData);
    const worktreeIds = [...new Set(params.worktreeIds)].filter((id) =>
      Number.isInteger(id),
    );
    if (worktreeIds.length === 0) {
      return;
    }

    const candidates = await prisma.worktreePullRequest.findMany({
      where: {
        worktreeId: { in: worktreeIds },
        createdByUserId: params.user.id,
        ...buildOwnerScopeFilter(scope),
      },
      select: {
        id: true,
        externalId: true,
        worktreeId: true,
        prUrl: true,
        mergedAt: true,
        provenanceCommentId: true,
        provenancePostedAt: true,
        provenanceBodyHash: true,
        worktree: { select: { clientLocalId: true } },
      },
      // The candidate set grows monotonically per worktree, so bound it.
      //
      // Never-posted rows sort FIRST, then most-recently-created. Ordering by
      // `updatedAt` alone was self-reinforcing: `persistPosted()` runs an
      // `update`, which bumps `@updatedAt`, so every revalidation re-floated
      // rows that had ALREADY been posted and kept them ahead of rows that had
      // never been posted at all. Past the cap that starves a first post
      // indefinitely, and there is no catch-up path to rescue it. `createdAt`
      // is immutable, so this ordering cannot be perturbed by our own writes.
      //
      // Fetch one row PAST the cap: that extra row is the only way to
      // distinguish "exactly `cap` candidates exist" from "there were more and
      // we truncated". Warning on `length === cap` alone would cry wolf on a
      // full-but-complete set.
      orderBy: [
        { provenancePostedAt: { sort: 'asc', nulls: 'first' } },
        { createdAt: 'desc' },
      ],
      take: PROVENANCE_MAX_PRS_PER_INGEST + 1,
    });
    if (candidates.length === 0) {
      return;
    }
    const truncated = candidates.length > PROVENANCE_MAX_PRS_PER_INGEST;
    const prs = truncated
      ? candidates.slice(0, PROVENANCE_MAX_PRS_PER_INGEST)
      : candidates;
    if (truncated) {
      // Never truncate silently. Dropped rows still have no dedicated catch-up
      // path: they re-enter a later ingest as their `provenancePostedAt` ages
      // relative to the rows this writer keeps refreshing. Acceptable because
      // the ordering above puts never-posted rows FIRST, so the cap can only
      // drop rows that already have a comment on GitHub — with one exception
      // worth knowing: rows suppressed by `hasProvenanceEvidence` never set
      // `provenancePostedAt` at all, so they stay NULL and hold the head of the
      // ordering. Harmless today (they are no-ops by construction, and ingests
      // are effectively per-worktree), but it is why this is a bound and not a
      // guarantee.
      logger.warn('PR provenance candidate set hit the per-ingest cap', {
        cap: PROVENANCE_MAX_PRS_PER_INGEST,
        touchedWorktreeCount: worktreeIds.length,
      });
    }

    const provenance = await enrichPrProvenance(
      scope,
      new Date(),
      prs.map((pr) => pr.worktreeId),
    );
    // `enrichPrProvenance` fails soft to an empty map, but a successful call
    // always returns one entry per requested worktree. An empty map with rows
    // to write therefore means enrichment failed — writing now would post
    // content-free comments. Checked explicitly rather than relying on the
    // implicit "empty means failure" invariant, which a future refactor could
    // silently break.
    if (provenance.size === 0) {
      logger.warn(
        'Skipping PR provenance writes: enrichment returned nothing',
        {
          prCount: prs.length,
        },
      );
      return;
    }

    const brandName = brandDisplayName();
    const nowMs = Date.now();
    let reservedNameCollisions = 0;
    const collidingWorktreeIds = new Set<number>();
    for (let i = 0; i < prs.length; i += PROVENANCE_WRITE_CONCURRENCY) {
      const batch = prs.slice(i, i + PROVENANCE_WRITE_CONCURRENCY);
      // allSettled (never all): one PR's failure cannot abort the others.
      const settled = await Promise.allSettled(
        batch.map((pr) =>
          writeOnePr(
            connection.installationId,
            pr,
            provenance.get(pr.worktreeId),
            brandName,
            nowMs,
          ),
        ),
      );
      settled.forEach((outcome, index) => {
        if (
          outcome.status === 'fulfilled' &&
          outcome.value === 'reserved-name-collision'
        ) {
          reservedNameCollisions += 1;
          // `settled` is index-aligned with `batch` (Promise.allSettled
          // preserves input order), so this is the row that collided.
          collidingWorktreeIds.add(batch[index].worktreeId);
        }
      });
    }
    if (collidingWorktreeIds.size > 0) {
      // Aggregated to one line per ingest, matching the cap warning: a real
      // worktree has collided with the reconciliation sweep's reserved id, so
      // its PRs are skipped rather than mis-attributed, and per-row logging
      // would repeat that on every ingest for every affected PR.
      //
      // The colliding worktree ids are carried through because the whole point
      // of this warning is to be actionable — a bare count tells an operator
      // something is wrong but not where to look.
      logger.warn(
        'Skipped provenance comments: reconciliation worktree id with evidence',
        {
          prCount: reservedNameCollisions,
          collidingWorktreeIds: [...collidingWorktreeIds],
          touchedWorktreeCount: worktreeIds.length,
        },
      );
    }
  } catch (error) {
    // Whole-writer isolation: never reject into the ingest path.
    logger.warn('PR provenance writer failed', { error });
  }
}
