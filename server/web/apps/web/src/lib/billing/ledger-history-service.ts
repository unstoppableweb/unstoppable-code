import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';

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
  strictCursor?: boolean;
}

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

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readMetadataString(metadata: unknown, key: string): string | null {
  if (!isJsonObject(metadata)) {
    return null;
  }
  const value = metadata[key];
  return typeof value === 'string' ? value : null;
}

function readMetadataNumber(metadata: unknown, key: string): number | null {
  if (!isJsonObject(metadata)) {
    return null;
  }
  const value = metadata[key];
  return typeof value === 'number' ? value : null;
}

const PROXY_USAGE_REASON = 'llm_proxy_usage';
const DIGEST_USAGE_REASON = 'digest_generation';
const SPEECH_SYNTHESIS_REASON = 'speech_synthesis';
const DIGEST_CADENCE_LABELS: Readonly<Record<string, string>> = {
  DAILY: 'Daily',
  WEEKLY: 'Weekly',
  MONTHLY: 'Monthly',
  ON_DEMAND: 'On demand',
};

function describeLedgerEntry(
  reason: string,
  metadata: unknown,
  transactionType: string,
): string {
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

function toAdminLedgerEntry(row: LedgerHistoryRow): AiCreditsAdminLedgerEntry {
  return {
    ...toLedgerEntry(row),
    internalReason: row.reason,
    transactionType: row.transactionType,
    grantedByAdminId: readMetadataNumber(row.metadata, 'grantedByAdminId'),
  };
}

interface LedgerRowPage {
  page: LedgerHistoryRow[];
  nextCursor: string | undefined;
}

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

export async function getUserLedgerPage(
  owner: LedgerOwner,
  email: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsLedgerPage> {
  const { page, nextCursor } = await fetchLedgerRows(owner, opts);
  return { email, entries: page.map(toLedgerEntry), nextCursor };
}

export async function getAdminLedgerPage(
  owner: LedgerOwner,
  email: string,
  opts?: LedgerPageOpts,
): Promise<AiCreditsAdminLedgerPage> {
  const { page, nextCursor } = await fetchLedgerRows(owner, opts);
  return { email, entries: page.map(toAdminLedgerEntry), nextCursor };
}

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
