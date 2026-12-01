import {
  ORG_TRANSCRIPT_EXPORT_CONTENT_BYTE_LIMIT,
  ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT,
  OrgTranscriptExportSchema,
  type OrgTranscriptExport,
  type OrgTranscriptExportEstimateResult,
  type OrgTranscriptExportRequestParams,
  type OrgTranscriptExportsListResult,
} from '@canopy/protocol/canopy-core';
import { Prisma } from '../../../generated/client';
import type { OrganizationTranscriptExportStatus } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { isTranscriptExportStorageConfigured } from '@/lib/telemetry/transcript-export-storage';
import { isUuid } from '@/lib/uuid';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import {
  clampListLimit,
  decodeIdCursor,
  DELETED_MEMBER,
  encodeIdCursor,
  recordOrgTranscriptAccess,
  resolveMembers,
} from './access-log';
import type { OrgTranscriptAccess } from './authz';
import { OrgTranscriptError } from './errors';
import {
  parseExportFilters,
  selectionFilters,
  toExportFilters,
} from './export-filters';
import { estimateSelection } from './session-query';

/** Export requests per owner per 24 h, across all orgs, counting every created row. */
export const EXPORT_REQUESTS_PER_DAY = 5;
/**
 * The download estimate: transcripts compress well, so the ZIP is about a
 * twentieth of the bytes it reads. Staging measured 23x on 2026-11-28 (937 MB
 * read, 40 MB ZIP), and Claude transcripts measure 25 to 27x locally.
 */
const EXPECTED_COMPRESSION_RATIO = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Namespaces this feature's advisory locks away from every other lock. */
const EXPORT_LOCK_NAMESPACE = Prisma.sql`hashtext('canopy.organization-transcript-export')`;

const EXPORT_SELECT = {
  id: true,
  externalId: true,
  status: true,
  createdAt: true,
  filtersJson: true,
  sessionCount: true,
  sizeBytes: true,
  readyAt: true,
  expiresAt: true,
  failureReason: true,
  requestedBy: {
    select: { id: true, externalId: true, name: true, email: true },
  },
} as const;

type ExportRow = Prisma.OrganizationTranscriptExportGetPayload<{
  select: typeof EXPORT_SELECT;
}>;

function publicStatus(
  status: OrganizationTranscriptExportStatus,
  expiresAt: Date | null,
  now: Date,
): OrgTranscriptExport['status'] {
  switch (status) {
    case 'QUEUED':
    case 'RUNNING':
      return 'preparing';
    case 'READY':
      return expiresAt !== null && expiresAt <= now ? 'expired' : 'ready';
    case 'FAILED':
      return 'failed';
    case 'EXPIRED':
      return 'expired';
    case 'DELETED':
      return 'deleted';
  }
}

function failureReason(
  value: string | null,
): OrgTranscriptExport['failureReason'] {
  return value === 'unreadable' ||
    value === 'too_large' ||
    value === 'storage_unavailable'
    ? value
    : null;
}

async function toExportDtos(
  orgId: number,
  rows: readonly ExportRow[],
  now: Date,
): Promise<OrgTranscriptExport[]> {
  const members = await resolveMembers(
    orgId,
    rows.map((row) => row.requestedBy),
  );
  return rows.map((row) => {
    const filters = parseExportFilters(row.filtersJson);
    return {
      id: row.externalId,
      status: publicStatus(row.status, row.expiresAt, now),
      requestedAt: row.createdAt.toISOString(),
      requestedBy:
        row.requestedBy === null
          ? DELETED_MEMBER
          : (members.get(row.requestedBy.id) ?? DELETED_MEMBER),
      from: filters?.from ?? row.createdAt.toISOString(),
      to: filters?.to ?? row.createdAt.toISOString(),
      includePlans: filters?.includePlans ?? false,
      includeSummaries: filters?.includeSummaries ?? false,
      sessionCount: row.sessionCount,
      sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
      readyAt: row.readyAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      failureReason: failureReason(row.failureReason),
    };
  });
}

async function toExportDto(
  orgId: number,
  row: ExportRow,
  now: Date,
): Promise<OrgTranscriptExport> {
  const [dto] = await toExportDtos(orgId, [row], now);
  if (dto === undefined) throw new Error('Export row disappeared.');
  return dto;
}

/**
 * Counts sessions for the dialog, by the worker's selection rule, with the
 * expected download size. Too large means more sessions or transcript bytes
 * than one export processes. The download cap is the worker's: under the
 * content cap the expected download stays far below it, so only an
 * unusually incompressible selection reaches it, and only the ZIP's real
 * size can tell.
 */
export async function estimateOrgTranscriptExport(
  access: OrgTranscriptAccess,
  params: OrgTranscriptExportRequestParams,
  now: Date = new Date(),
): Promise<OrgTranscriptExportEstimateResult> {
  const estimate = await estimateSelection(
    access.orgId,
    selectionFilters(params),
    params,
    now,
  );
  const contentBytes =
    estimate.bodyBytes + estimate.planBytes + estimate.summaryBytes;
  const approximateBytes = Math.ceil(contentBytes / EXPECTED_COMPRESSION_RATIO);
  return {
    sessionCount: estimate.sessionCount,
    approximateBytes,
    tooLarge:
      estimate.sessionCount > ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT ||
      contentBytes > ORG_TRANSCRIPT_EXPORT_CONTENT_BYTE_LIMIT,
    sessionLimit: ORG_TRANSCRIPT_EXPORT_SESSION_LIMIT,
  };
}

function isActiveExportUniqueViolation(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === 'P2002';
  }
  return (
    error instanceof Error &&
    error.message.includes(
      'organization_transcript_exports_one_active_per_org_key',
    )
  );
}

export interface CreateExportCaller {
  /** `user:<externalId>`, the idempotency namespace both paths share. */
  principalId: string;
  idempotencyKey: string;
}

export const CREATE_EXPORT_OPERATION =
  'core.organizationTranscripts.exports.create';

/**
 * Creates a QUEUED export. The size check runs outside the transaction; the
 * idempotency record, the requester lock, the rate-limit count, the
 * one-active check, the insert and the access event share one transaction, so
 * a replayed key returns the original export without a second row or event.
 * The web-core handler and the compat route both call this.
 */
export async function createOrgTranscriptExport(
  access: OrgTranscriptAccess,
  params: OrgTranscriptExportRequestParams,
  caller: CreateExportCaller,
  now: Date = new Date(),
): Promise<OrgTranscriptExport> {
  if (!isTranscriptExportStorageConfigured()) {
    throw new OrgTranscriptError(
      'capability_unavailable',
      'Export storage is not configured',
    );
  }
  const filters = toExportFilters(params);
  const estimate = await estimateOrgTranscriptExport(access, params, now);
  if (estimate.tooLarge) {
    throw new OrgTranscriptError('too_large', 'Export is too large', {
      sessionCount: estimate.sessionCount,
      sessionLimit: estimate.sessionLimit,
    });
  }
  try {
    return await withTransactionalIdempotency(
      { principalId: caller.principalId },
      { name: CREATE_EXPORT_OPERATION, result: OrgTranscriptExportSchema },
      caller.idempotencyKey,
      params,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EXPORT_LOCK_NAMESPACE}, ${access.userId}::int)`;
        const recent = await tx.organizationTranscriptExport.count({
          where: {
            requestedByUserId: access.userId,
            createdAt: { gt: new Date(now.getTime() - DAY_MS) },
          },
        });
        if (recent >= EXPORT_REQUESTS_PER_DAY) {
          throw new OrgTranscriptError(
            'rate_limited',
            'Too many export requests',
          );
        }
        const active = await tx.organizationTranscriptExport.findFirst({
          where: {
            organizationId: access.orgId,
            status: { in: ['QUEUED', 'RUNNING'] },
          },
          select: { id: true },
        });
        if (active !== null) {
          throw new OrgTranscriptError(
            'active_export_exists',
            'An export is already preparing',
          );
        }
        const row = await tx.organizationTranscriptExport.create({
          data: {
            organizationId: access.orgId,
            requestedByUserId: access.userId,
            filtersJson: filters,
            asOf: now,
            status: 'QUEUED',
            notBefore: now,
          },
          select: EXPORT_SELECT,
        });
        await recordOrgTranscriptAccess(
          access,
          {
            eventType: 'EXPORT_REQUESTED',
            exportId: row.id,
            sessionCount: estimate.sessionCount,
          },
          tx,
        );
        return toExportDto(access.orgId, row, now);
      },
    );
  } catch (error) {
    // A unique violation aborted the transaction; answer outside it.
    if (isActiveExportUniqueViolation(error)) {
      throw new OrgTranscriptError(
        'active_export_exists',
        'An export is already preparing',
      );
    }
    throw error;
  }
}

/** The Exports tab: newest first, `DELETED` hidden, with the active export and storage state. */
export async function listOrgTranscriptExports(
  access: OrgTranscriptAccess,
  input: { cursor?: string; limit?: number },
  now: Date = new Date(),
): Promise<OrgTranscriptExportsListResult> {
  const limit = clampListLimit(input.limit);
  const beforeId =
    input.cursor === undefined ? undefined : decodeIdCursor(input.cursor);
  const [rows, active] = await Promise.all([
    prisma.organizationTranscriptExport.findMany({
      where: {
        organizationId: access.orgId,
        status: { not: 'DELETED' },
        ...(beforeId === undefined ? {} : { id: { lt: beforeId } }),
      },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: EXPORT_SELECT,
    }),
    prisma.organizationTranscriptExport.findFirst({
      where: {
        organizationId: access.orgId,
        status: { in: ['QUEUED', 'RUNNING'] },
      },
      select: EXPORT_SELECT,
    }),
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    exports: await toExportDtos(access.orgId, page, now),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeIdCursor(last.id)
        : null,
    activeExport:
      active === null ? null : await toExportDto(access.orgId, active, now),
    storageAvailable: isTranscriptExportStorageConfigured(),
  };
}

export const DELETE_EXPORT_OPERATION =
  'core.organizationTranscripts.exports.delete';

/**
 * Marks an export `DELETED` and clears its wrapped key, so its object is
 * unreadable at once; the worker's sweep removes the object. An already
 * deleted export is returned unchanged; a preparing one isn't deletable.
 */
export async function deleteOrgTranscriptExport(
  access: OrgTranscriptAccess,
  exportId: string,
  caller: CreateExportCaller,
  now: Date = new Date(),
): Promise<OrgTranscriptExport> {
  if (!isUuid(exportId)) {
    throw new OrgTranscriptError('not_found', 'Export not found');
  }
  return withTransactionalIdempotency(
    { principalId: caller.principalId },
    { name: DELETE_EXPORT_OPERATION, result: OrgTranscriptExportSchema },
    caller.idempotencyKey,
    { organizationId: access.orgExternalId, exportId },
    async (tx) => {
      const row = await tx.organizationTranscriptExport.findFirst({
        where: { externalId: exportId, organizationId: access.orgId },
        select: EXPORT_SELECT,
      });
      if (row === null) {
        throw new OrgTranscriptError('not_found', 'Export not found');
      }
      if (row.status === 'DELETED') return toExportDto(access.orgId, row, now);
      if (row.status === 'QUEUED' || row.status === 'RUNNING') {
        throw new OrgTranscriptError(
          'not_deletable',
          'A preparing export cannot be deleted',
        );
      }
      const updated = await tx.organizationTranscriptExport.update({
        where: { id: row.id },
        data: { status: 'DELETED', wrappedDataKey: null },
        select: EXPORT_SELECT,
      });
      await recordOrgTranscriptAccess(
        access,
        { eventType: 'EXPORT_DELETED', exportId: row.id },
        tx,
      );
      return toExportDto(access.orgId, updated, now);
    },
  );
}
