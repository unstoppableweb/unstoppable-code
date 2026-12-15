import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// Canopy AI-credit ledger history service (CAN-1034 / T13).
//
// Cursor-paged, read-only projection of an owner's `AiCreditLedgerEntry` rows
// into the shared `AiCreditsLedgerPage` shape the ai-credits display route
// serves. This is the Canopy-ledger analog of the UD `getLedgerByEmail`, so a
// user billed against the Canopy wallet sees their own ledger. Modeled on
// `charge-history-service.ts`.
//
// Amounts stay exact (`Prisma.Decimal`) until the DTO boundary, where the SIGNED
// `amountCredits` is converted with `.toNumber()` (negative = USAGE debit,
// positive = grant/purchase/refund). Paging is `(createdAt desc, externalId
// desc)` with the unique `externalId` as the opaque cursor, matching the
// charge-history pattern so pages stay stable across equal timestamps.
// ---------------------------------------------------------------------------

import type {
  AiCreditsAdminLedgerEntry,
  AiCreditsAdminLedgerPage,
  AiCreditsLedgerEntry,
  AiCreditsLedgerPage,
} from '@canopy/protocol';

import { findCloudSpeechModel } from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import { isCanonicalUuid } from '@/lib/uuid';

import type {
  AiCreditTransactionType,
  Prisma,
} from '../../../generated/client';
import { planDisplayNameFromKey } from './catalog';
import {
  adminAdjustmentLabel,
  displayModelVersion,
  humanizeLedgerReason,
  isKnownLedgerReason,
  safeTransactionTypeLabel,
} from './ledger-reason-labels';
import { ownerWhere, type LedgerOwner } from './ledger-types';
import {
  ALLOTMENT_CANCEL_EXPIRATION_REASON,
  ALLOTMENT_EXPIRATION_REASON,
  MEMBERSHIP_ALLOTMENT_CANCEL_EXPIRATION_REASON,
  MEMBERSHIP_ALLOTMENT_EXPIRATION_REASON,
  MEMBERSHIP_ALLOTMENT_REASON,
  MONTHLY_ALLOTMENT_REASON,
} from './on-demand-grants';
import { canEditOrg, TeamServiceError } from '../teams/team-permissions';
import { requireMembership } from '../teams/team-service';
import { BillingServiceError } from './billing-errors';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface LedgerPageOpts {
  limit?: number;
  cursor?: string | null;
  /** Require the cursor to be canonical and owned by the requested ledger. */
  strictCursor?: boolean;
}

/** Clamp a caller `limit` to `[1, MAX_LIMIT]`, defaulting when absent/invalid. */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIMIT;
  }
  const int = Math.floor(limit);
  if (int < 1) {
    return 1;
  }
  if (int > MAX_LIMIT) {
    return MAX_LIMIT;
  }
  return int;
}

interface LedgerHistoryRow {
  externalId: string;
  amountCredits: { toNumber(): number };
  reason: string;
  transactionType: AiCreditTransactionType;
  createdAt: Date;
  metadata: unknown;
}

/** Narrow an unknown JSON value to a plain object so metadata fields can be read without a cast. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read a string field from a JSON metadata blob, or null when absent/non-string. */
function readMetadataString(metadata: unknown, key: string): string | null {
  if (!isJsonObject(metadata)) {
    return null;
  }
  const value = metadata[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Read a number field from a JSON metadata blob, or null when absent/non-number.
 *
 * Tests `typeof value === 'number'` on purpose, NEVER truthiness:
 * `EXTERNAL_BILLING_GRANT_PRINCIPAL_ID` is `0`
 * (`external/mutation-endpoints.ts`), so a truthy check would silently miss
 * every ECW-originated admin grant — exactly the population whose free-text
 * reason must not reach the customer.
 */
function readMetadataNumber(metadata: unknown, key: string): number | null {
  if (!isJsonObject(metadata)) {
    return null;
  }
  const value = metadata[key];
  return typeof value === 'number' ? value : null;
}

/** Machine `reason` for a Canopy-billed LLM-proxy usage debit. */
const PROXY_USAGE_REASON = 'llm_proxy_usage';
const DIGEST_USAGE_REASON = 'digest_generation';
/** Cloud speech (`core.voice.speech.synthesize`); see `voice-speech/billing.ts`. */
const SPEECH_SYNTHESIS_REASON = 'speech_synthesis';
const DIGEST_CADENCE_LABELS: Readonly<Record<string, string>> = {
  DAILY: 'Daily',
  WEEKLY: 'Weekly',
  MONTHLY: 'Monthly',
  ON_DEMAND: 'On demand',
};

/**
 * Human-readable description for a ledger entry. Allotment grants AND their
 * cycle-boundary expiries are enriched from the entry metadata so the user can
 * see WHERE the credits came from (and what expired): the plan name for a
 * personal plan allotment, and the plan name plus funding org for a per-seat org
 * membership allotment. Proxy USAGE debits are enriched with the originating
 * workspace/worktree (when the routed desktop session attached it) plus the
 * model, e.g. `AI usage · canopy/hummingbird · DeepSeek-V4-Pro`. Rows written
 * before the metadata snapshot existed fall back to the reason label.
 *
 * CAN-2300 — this string is CUSTOMER-FACING and must never echo an operator's
 * free text. `reason` doubles as a staff audit record (an admin adjustment is
 * written as e.g. `Admin Panel - jane@ud.com - refund for bad chat`, and
 * `POST /refund` accepts free text over the external boundary), so only values
 * we recognize are allowed through:
 *
 *   1. an admin adjustment (discriminated by the presence of
 *      `grantedByAdminId`, NOT by `transactionType === 'GRANT'` — allotment and
 *      trial grants write `GRANT` too) → a direction-derived neutral label;
 *   2. the enriched branches below, all keyed on curated machine reasons;
 *   3. a curated machine reason → its label;
 *   4. anything else → the closed-enum transaction-type label.
 *
 * The raw reason remains available to staff via `getAdminLedgerPage`.
 */
function describeLedgerEntry(
  reason: string,
  metadata: unknown,
  transactionType: string,
): string {
  // (1) Admin adjustment. Runs first: its `reason` is free text by definition,
  // so no later branch may be given the chance to render it.
  if (readMetadataNumber(metadata, 'grantedByAdminId') !== null) {
    return adminAdjustmentLabel(
      readMetadataString(metadata, 'adjustmentDirection'),
    );
  }

  const planKey = readMetadataString(metadata, 'planKey');
  const planName = planKey ? planDisplayNameFromKey(planKey) : null;
  const orgName = readMetadataString(metadata, 'organizationName');

  if (reason === PROXY_USAGE_REASON) {
    const worktreeName = readMetadataString(metadata, 'worktreeName');
    const workspaceName = readMetadataString(metadata, 'workspaceName');
    const modelVersion = readMetadataString(metadata, 'modelVersion');
    // Prefer "workspace/worktree" when both are present and distinct; otherwise
    // whichever single name we have. Append the model as a final segment.
    const location =
      worktreeName && workspaceName && workspaceName !== worktreeName
        ? `${workspaceName}/${worktreeName}`
        : (worktreeName ?? workspaceName);
    const model = modelVersion ? displayModelVersion(modelVersion) : null;
    const segments = [humanizeLedgerReason(reason), location, model].filter(
      (segment): segment is string =>
        typeof segment === 'string' && segment.length > 0,
    );
    return segments.join(' · ');
  }

  if (reason === DIGEST_USAGE_REASON) {
    const cadence = readMetadataString(metadata, 'cadence');
    const cadenceLabel = cadence ? DIGEST_CADENCE_LABELS[cadence] : null;
    const modelVersion = readMetadataString(metadata, 'modelVersion');
    const model = modelVersion ? displayModelVersion(modelVersion) : null;
    return [humanizeLedgerReason(reason), orgName, cadenceLabel, model]
      .filter(
        (segment): segment is string =>
          typeof segment === 'string' && segment.length > 0,
      )
      .join(' · ');
  }

  if (reason === SPEECH_SYNTHESIS_REASON) {
    const modelVersion = readMetadataString(metadata, 'modelVersion');
    const model = modelVersion
      ? (findCloudSpeechModel(modelVersion)?.label ??
        displayModelVersion(modelVersion))
      : null;
    return [humanizeLedgerReason(reason), model]
      .filter(
        (segment): segment is string =>
          typeof segment === 'string' && segment.length > 0,
      )
      .join(' · ');
  }

  switch (reason) {
    case MEMBERSHIP_ALLOTMENT_REASON:
      if (planName && orgName) {
        return `${planName} plan credits from ${orgName}`;
      }
      if (orgName) {
        return `Plan credits from ${orgName}`;
      }
      break;
    case MEMBERSHIP_ALLOTMENT_EXPIRATION_REASON:
      if (planName && orgName) {
        return `${planName} plan credits from ${orgName} expired`;
      }
      if (orgName) {
        return `Plan credits from ${orgName} expired`;
      }
      break;
    case MONTHLY_ALLOTMENT_REASON:
      if (planName) {
        return `${planName} plan monthly credits`;
      }
      break;
    case ALLOTMENT_EXPIRATION_REASON:
      if (planName) {
        return `${planName} plan monthly credits expired`;
      }
      break;
    // Cancellation-time expiry. The copy names the CAUSE, not just the fact —
    // "expired" alone reads as a bug to someone who just canceled.
    case ALLOTMENT_CANCEL_EXPIRATION_REASON:
      if (planName) {
        return `${planName} plan monthly credits expired (plan canceled)`;
      }
      break;
    case MEMBERSHIP_ALLOTMENT_CANCEL_EXPIRATION_REASON:
      if (planName && orgName) {
        return `${planName} plan credits from ${orgName} expired (plan canceled)`;
      }
      if (orgName) {
        return `Plan credits from ${orgName} expired (plan canceled)`;
      }
      break;
  }

  // (3) A curated machine code is safe to render verbatim; (4) anything else is
  // unrecognized text and degrades to the closed-enum transaction-type label.
  return isKnownLedgerReason(reason)
    ? humanizeLedgerReason(reason)
    : safeTransactionTypeLabel(transactionType);
}

function toLedgerEntry(row: LedgerHistoryRow): AiCreditsLedgerEntry {
  return {
    id: row.externalId,
    createdAt: row.createdAt.toISOString(),
    credits: row.amountCredits.toNumber(),
    source: 'canopy',
    description: describeLedgerEntry(
      row.reason,
      row.metadata,
      row.transactionType,
    ),
  };
}

function privateProjectAttributionKey(
  userId: number,
  projectReference: string,
): string {
  return `${userId}:${projectReference}`;
}

function redactPrivateProjectAttribution(
  row: LedgerHistoryRow,
  labels: ReadonlyMap<string, string>,
  organizationExternalId: string,
): LedgerHistoryRow {
  if (row.reason !== PROXY_USAGE_REASON || !isJsonObject(row.metadata)) {
    return row;
  }
  const workspaceName = readMetadataString(row.metadata, 'workspaceName');
  const organizationProjectId = readMetadataString(
    row.metadata,
    'organizationProjectId',
  );
  const attributionUserId = readMetadataNumber(
    row.metadata,
    'attributionUserId',
  );
  const projectReference =
    organizationProjectId ??
    (workspaceName === null ? null : `name:${workspaceName}`);
  const claimedWorkOwner = readMetadataString(row.metadata, 'claimedWorkOwner');
  if (
    projectReference === null ||
    attributionUserId === null ||
    claimedWorkOwner?.toLowerCase() !==
      `org:${organizationExternalId.toLowerCase()}`
  ) {
    return row;
  }
  const label = labels.get(
    privateProjectAttributionKey(attributionUserId, projectReference),
  );
  return label === undefined
    ? row
    : { ...row, metadata: { ...row.metadata, workspaceName: label } };
}

/**
 * Privileged projection: the same safe `description` a customer sees, PLUS the
 * raw audit fields. Only staff surfaces may consume this (CAN-2300).
 */
function toAdminLedgerEntry(row: LedgerHistoryRow): AiCreditsAdminLedgerEntry {
  return {
    ...toLedgerEntry(row),
    internalReason: row.reason,
    transactionType: row.transactionType,
    grantedByAdminId: readMetadataNumber(row.metadata, 'grantedByAdminId'),
  };
}

/** One fetched page of raw rows plus the cursor for the next page. */
interface LedgerRowPage {
  page: LedgerHistoryRow[];
  nextCursor: string | undefined;
}

/**
 * Shared cursor-paged read behind both the customer and the admin projection,
 * so the two views can never diverge on ordering, clamping, or paging.
 */
async function fetchLedgerRows(
  owner: LedgerOwner,
  opts?: LedgerPageOpts,
): Promise<LedgerRowPage> {
  const limit = clampLimit(opts?.limit);
  const cursor = opts?.cursor && opts.cursor.trim() ? opts.cursor.trim() : null;
  const strictCursor = opts?.strictCursor === true;

  if (strictCursor && cursor !== null && !isCanonicalUuid(cursor)) {
    throw new BillingServiceError(400, 'The ledger cursor is invalid.');
  }

  // MCP's strict cursor mode cannot use Prisma's global unique cursor: the
  // cursor must first belong to this owner, then seek inside that same owner's
  // rows. Existing browser and staff routes keep their historical Prisma cursor
  // behavior unless they opt into this stricter contract.
  const cursorRow =
    strictCursor && cursor !== null
      ? await prisma.aiCreditLedgerEntry.findFirst({
          where: { externalId: cursor, ...ownerWhere(owner) },
          select: { externalId: true, createdAt: true },
        })
      : null;
  if (strictCursor && cursor !== null && cursorRow === null) {
    throw new BillingServiceError(404, 'Ledger entry not found');
  }

  const where: Prisma.AiCreditLedgerEntryWhereInput = {
    ...ownerWhere(owner),
    ...(!strictCursor || cursorRow === null
      ? {}
      : {
          OR: [
            { createdAt: { lt: cursorRow.createdAt } },
            {
              createdAt: cursorRow.createdAt,
              externalId: { lt: cursorRow.externalId },
            },
          ],
        }),
  };

  // take limit + 1 to detect a further page. Secondary `externalId` tiebreaker
  // matches the opaque cursor so pages stay stable across equal createdAt.
  const rows = await prisma.aiCreditLedgerEntry.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
    ...(!strictCursor && cursor !== null
      ? { cursor: { externalId: cursor }, skip: 1 }
      : {}),
    select: {
      externalId: true,
      amountCredits: true,
      reason: true,
      transactionType: true,
      createdAt: true,
      metadata: true,
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.length > 0 ? page[page.length - 1] : undefined;

  return {
    page,
    nextCursor: hasMore && last ? last.externalId : undefined,
  };
}

/**
 * One page of an owner's Canopy AI-credit ledger, newest first. The `email` on
 * the page is a display hint carried by the caller (the Canopy account email);
 * the ledger itself is keyed on the owner, not an email.
 *
 * CUSTOMER-FACING: every `description` is a safe display string
 * (see {@link describeLedgerEntry}), never an audit record.
 */
export async function getUserLedgerPage(
  owner: LedgerOwner,
  email: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsLedgerPage> {
  const { page, nextCursor } = await fetchLedgerRows(owner, opts);
  return { email, entries: page.map(toLedgerEntry), nextCursor };
}

/**
 * One page of an owner's ledger with the RAW audit fields attached
 * (`internalReason`, `transactionType`, `grantedByAdminId`) — the staff-side
 * counterpart of {@link getUserLedgerPage} over the identical query (CAN-2300).
 *
 * Callers are responsible for gating this behind a staff/admin principal; the
 * service performs no authorization of its own (same contract as
 * `getUserLedgerPage`).
 */
export async function getAdminLedgerPage(
  owner: LedgerOwner,
  email: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsAdminLedgerPage> {
  const { page, nextCursor } = await fetchLedgerRows(owner, opts);
  return { email, entries: page.map(toAdminLedgerEntry), nextCursor };
}

/**
 * One page of an ORG credit-pool ledger. OWNER/ADMIN only (matches the org
 * charge-history rule): `requireMembership` throws `TeamServiceError(404)` for
 * non-members, and a MEMBER is rejected with `TeamServiceError(403)`. On success
 * it reads the org-owned ledger via {@link getUserLedgerPage}.
 */
export async function getOrgLedgerPage(
  actor: { id: number },
  orgExternalId: string,
  email: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsLedgerPage> {
  const membership = await requireMembership(actor.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to view credit history for this organization',
    );
  }
  const { page, nextCursor } = await fetchLedgerRows(
    { organizationId: membership.orgId },
    opts,
  );
  const attributionReferences = page.flatMap(
    (
      row,
    ): Array<
      | { attributionUserId: number; organizationProjectId: string }
      | { attributionUserId: number; workspaceName: string }
    > => {
      if (row.reason !== PROXY_USAGE_REASON) return [];
      const workspaceName = readMetadataString(row.metadata, 'workspaceName');
      const organizationProjectId = readMetadataString(
        row.metadata,
        'organizationProjectId',
      );
      const attributionUserId = readMetadataNumber(
        row.metadata,
        'attributionUserId',
      );
      if (attributionUserId === null) return [];
      if (organizationProjectId !== null) {
        return [{ attributionUserId, organizationProjectId }];
      }
      return workspaceName === null
        ? []
        : [{ attributionUserId, workspaceName }];
    },
  );
  const privateProjects =
    attributionReferences.length === 0
      ? []
      : await prisma.trackedWorkspace.findMany({
          where: {
            ownerOrganizationId: membership.orgId,
            source: 'MEMBER',
            visibility: 'PRIVATE',
            OR: attributionReferences.map((reference) =>
              'organizationProjectId' in reference
                ? {
                    createdByUserId: reference.attributionUserId,
                    externalId: reference.organizationProjectId,
                  }
                : {
                    createdByUserId: reference.attributionUserId,
                    name: reference.workspaceName,
                  },
            ),
          },
          select: {
            externalId: true,
            name: true,
            createdByUserId: true,
            createdBy: { select: { name: true } },
          },
        });
  const labels = new Map<string, string>(
    privateProjects.flatMap((project): Array<[string, string]> => {
      const label = `${project.createdBy.name ?? 'Member'}'s private project`;
      return [
        [
          privateProjectAttributionKey(
            project.createdByUserId,
            project.externalId,
          ),
          label,
        ],
        [
          privateProjectAttributionKey(
            project.createdByUserId,
            `name:${project.name}`,
          ),
          label,
        ],
      ];
    }),
  );
  return {
    email,
    entries: page.map((row) =>
      toLedgerEntry(
        redactPrivateProjectAttribution(row, labels, orgExternalId),
      ),
    ),
    nextCursor,
  };
}
