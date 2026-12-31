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
import { PR_RECONCILIATION_CLIENT_LOCAL_ID } from '@canopy/protocol/telemetry';

const logger = loggerFor('pr-provenance-writer');

const PROVENANCE_MARKER_VERSION = 'v1';
const PROVENANCE_WRITE_TTL_MS = 5 * 60 * 1000;
const PROVENANCE_REVALIDATE_MS = 24 * 60 * 60 * 1000;
const PROVENANCE_WRITE_CONCURRENCY = 5;
const PROVENANCE_MAX_PRS_PER_INGEST = 50;

interface CommittedPrRow {
  id: number;
  externalId: string;
  worktreeId: number;
  prUrl: string;
  mergedAt: Date | null;
  provenanceCommentId: bigint | null;
  provenancePostedAt: Date | null;
  provenanceBodyHash: string | null;
  worktree: { clientLocalId: string };
}

export interface WritePrProvenanceParams {
  user: CurrentCanopyApiUser;
  ownerData: SharedResourceOwnerData;
  worktreeIds: readonly number[];
}

function provenanceMarker(prExternalId: string): string {
  return `<!-- canopy-provenance:${PROVENANCE_MARKER_VERSION} pr=${prExternalId} -->`;
}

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

function brandDisplayName(): string {
  return resolveBrandFromHost(null)?.displayName ?? 'Canopy';
}

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function neutralizeMentions(value: string): string {
  return value.replace(/([@#])/g, `$1${ZERO_WIDTH_SPACE}`);
}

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
  planUrl: string | null;
  models: string[];
  totalCostUsd: number | null;
  totalTokens: number | null;
  runUrl: string | null;
}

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

export function hasProvenanceEvidence(
  params: ProvenanceCommentParams,
): boolean {
  return (
    params.models.length > 0 ||
    params.totalCostUsd !== null ||
    params.totalTokens !== null ||
    Boolean(params.intentSummary) ||
    Boolean(params.planTitle) ||
    Boolean(params.planUrl) ||
    Boolean(params.runUrl)
  );
}

function bodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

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
  if (provenance === undefined) {
    return 'done';
  }
  if (!shouldWrite(pr, nowMs)) {
    return 'done';
  }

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

  if (!hasProvenanceEvidence(params)) {
    return 'done';
  }

  if (pr.worktree.clientLocalId === PR_RECONCILIATION_CLIENT_LOCAL_ID) {
    return 'reserved-name-collision';
  }

  const body = buildProvenanceCommentBody(params);
  const hash = bodyHash(body);

  try {
    let commentId: bigint | null = pr.provenanceCommentId;

    if (commentId !== null) {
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
        const live = await getIssueComment(
          installationId,
          parsed.owner,
          parsed.repo,
          commentId,
        ).catch((error: unknown) => {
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
          await clearProvenanceCommentId(pr.id);
          commentId = null;
        } else if (live.body === body) {
          await persistPosted(pr.id, commentId, hash);
          return 'done';
        }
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
        await persistPosted(pr.id, commentId, hash);
        return 'done';
      } catch (error) {
        if (
          !isGitHubApiError(error) ||
          error.status !== 404 ||
          isGitHubInstallationTokenError(error)
        ) {
          throw error;
        }
        await clearProvenanceCommentId(pr.id);
      }
    }

    const existing = await listIssueComments(
      installationId,
      parsed.owner,
      parsed.repo,
      parsed.prNumber,
    );
    const marker = provenanceMarker(pr.externalId);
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
    await persistPosted(pr.id, BigInt(created.id), hash);
  } catch (error) {
    logger.warn('Failed to write PR provenance comment', {
      repo: `${parsed.owner}/${parsed.repo}`,
      prNumber: parsed.prNumber,
      error,
    });
  }
  return 'done';
}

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
          collidingWorktreeIds.add(batch[index].worktreeId);
        }
      });
    }
    if (collidingWorktreeIds.size > 0) {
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
    logger.warn('PR provenance writer failed', { error });
  }
}
