import { createHash } from 'node:crypto';
import { resolveInstallIdsForRelayDevice } from '@/lib/device-relay/install-binding';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import {
  MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH,
  MAX_DESKTOP_INVENTORY_DEVICES_PER_USER,
  MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_DEVICE,
  MAX_DESKTOP_INVENTORY_READ_BYTES,
  MAX_DESKTOP_INVENTORY_READ_DOCUMENTS,
  isDesktopInventoryKind,
  isDesktopInventoryPausedReason,
  stableStringify,
  type DesktopInventoryDeleteResponse,
  type DesktopInventoryDeviceStatusRequest,
  type DesktopInventoryDeviceStatusResponse,
  type DesktopInventoryDeviceSummary,
  type DesktopInventoryPausedReason,
  type DesktopInventoryKind,
  type DesktopInventoryManifestResponse,
  type DesktopInventoryReadResponse,
  type DesktopInventoryRelayMatch,
  type DesktopInventoryStoredDocument,
  type DesktopInventorySyncAcceptedDocument,
  type DesktopInventorySyncResponse,
  type ParsedDesktopInventoryDocument,
  type ParsedDesktopInventorySyncRequest,
} from '@canopy/protocol/desktop-inventory';
import type { Prisma } from '../../../generated/client';

export function hashDesktopInventoryPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export type DesktopInventoryClient = Prisma.TransactionClient | typeof prisma;

export type SyncDesktopInventoryResult =
  | { ok: true; response: DesktopInventorySyncResponse }
  | { ok: false; status: 400 | 409; error: string };

type SyncRejection = Extract<SyncDesktopInventoryResult, { ok: false }>;

function identityKey(document: { kind: string; scopeKey: string }): string {
  return `${document.kind} ${document.scopeKey}`;
}

function toPrismaJson(payload: Record<string, unknown>): Prisma.InputJsonValue {
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(payload));
  return parsed;
}

export const MAX_CAPTURED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

function boundedCapturedAt(capturedAt: string, now: Date): Date {
  const claimed = new Date(capturedAt).getTime();
  const latest = now.getTime() + MAX_CAPTURED_AT_FUTURE_SKEW_MS;
  return new Date(Math.min(claimed, latest));
}

export async function syncDesktopInventoryDocuments(input: {
  userId: number;
  request: ParsedDesktopInventorySyncRequest;
  now?: Date;
  client?: DesktopInventoryClient;
}): Promise<SyncDesktopInventoryResult> {
  const { userId } = input;
  const { clientDeviceId, clientName, documents, removals } = input.request;
  for (const [index, document] of documents.entries()) {
    if (
      hashDesktopInventoryPayload(document.payload) !== document.contentHash
    ) {
      return {
        ok: false,
        status: 400,
        error: `documents[${index}]: contentHash does not match payload.`,
      };
    }
  }
  const now = input.now ?? new Date();

  const run = async (
    tx: DesktopInventoryClient,
  ): Promise<SyncDesktopInventoryResult> => {
    const existing =
      documents.length > 0
        ? await tx.desktopInventoryDocument.findMany({
            where: {
              userId,
              clientDeviceId,
              OR: documents.map((document) => ({
                kind: document.kind,
                scopeKey: document.scopeKey,
              })),
            },
            select: {
              id: true,
              kind: true,
              scopeKey: true,
              contentHash: true,
              capturedAt: true,
            },
          })
        : [];
    const existingByIdentity = new Map(
      existing.map((row) => [identityKey(row), row]),
    );

    const newIdentities = documents.filter(
      (document) => !existingByIdentity.has(identityKey(document)),
    ).length;
    if (newIdentities > 0) {
      const rejection = await checkStorageCaps(
        tx,
        userId,
        clientDeviceId,
        newIdentities,
      );
      if (rejection) return rejection;
    }

    const accepted: DesktopInventorySyncAcceptedDocument[] = [];
    const unchangedIds: number[] = [];
    for (const document of documents) {
      const current = existingByIdentity.get(identityKey(document));
      const capturedAt = boundedCapturedAt(document.capturedAt, now);
      if (current && current.contentHash === document.contentHash) {
        const bumped = await tx.desktopInventoryDocument.updateMany({
          where: {
            id: current.id,
            contentHash: document.contentHash,
            capturedAt: { lt: capturedAt },
          },
          data: { capturedAt },
        });
        let stillUnchanged = bumped.count > 0;
        if (!stillUnchanged) {
          const stored = await tx.desktopInventoryDocument.findUnique({
            where: { id: current.id },
            select: { contentHash: true },
          });
          stillUnchanged = stored?.contentHash === document.contentHash;
        }
        if (stillUnchanged) {
          unchangedIds.push(current.id);
          accepted.push(acceptedFor(document, true));
          continue;
        }
      }
      const data = {
        ...(clientName !== undefined ? { clientName } : {}),
        contentHash: document.contentHash,
        payload: toPrismaJson(document.payload),
        capturedAt,
        syncedAt: now,
      };
      if (current) {
        const outcome = await writeIfNotNewer(tx, current.id, capturedAt, data);
        if (outcome === 'stale') {
          unchangedIds.push(current.id);
          accepted.push(await storedAcceptance(tx, current.id, document));
          continue;
        }
        accepted.push(acceptedFor(document, false));
        continue;
      }
      const created = await tx.desktopInventoryDocument.createMany({
        data: [
          {
            userId,
            clientDeviceId,
            clientName: clientName ?? null,
            kind: document.kind,
            scopeKey: document.scopeKey,
            contentHash: document.contentHash,
            payload: toPrismaJson(document.payload),
            capturedAt,
            syncedAt: now,
          },
        ],
        skipDuplicates: true,
      });
      if (created.count === 1) {
        accepted.push(acceptedFor(document, false));
        continue;
      }
      const row = await tx.desktopInventoryDocument.findUnique({
        where: {
          userId_clientDeviceId_kind_scopeKey: {
            userId,
            clientDeviceId,
            kind: document.kind,
            scopeKey: document.scopeKey,
          },
        },
        select: { id: true },
      });
      if (!row) {
        throw new Error(
          `Inventory document ${document.kind}/${document.scopeKey} vanished between insert and lookup.`,
        );
      }
      const outcome = await writeIfNotNewer(tx, row.id, capturedAt, data);
      if (outcome === 'stale') {
        unchangedIds.push(row.id);
        accepted.push(await storedAcceptance(tx, row.id, document));
        continue;
      }
      accepted.push(acceptedFor(document, false));
    }

    if (unchangedIds.length > 0) {
      await tx.desktopInventoryDocument.updateMany({
        where: { id: { in: unchangedIds } },
        data: {
          syncedAt: now,
          ...(clientName !== undefined ? { clientName } : {}),
        },
      });
    }

    let removed = 0;
    if (removals.length > 0) {
      const result = await tx.desktopInventoryDocument.deleteMany({
        where: {
          userId,
          clientDeviceId,
          OR: removals.map((removal) => ({
            kind: removal.kind,
            scopeKey: removal.scopeKey,
          })),
        },
      });
      removed = result.count;
    }

    return { ok: true, response: { accepted, removed } };
  };
  return input.client ? run(input.client) : prisma.$transaction(run);
}

async function checkStorageCaps(
  tx: DesktopInventoryClient,
  userId: number,
  clientDeviceId: string,
  newIdentities: number,
): Promise<SyncRejection | null> {
  const deviceRows = await tx.desktopInventoryDocument.count({
    where: { userId, clientDeviceId },
  });
  if (deviceRows + newIdentities > MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_DEVICE) {
    return {
      ok: false,
      status: 409,
      error: `A device may store at most ${MAX_DESKTOP_INVENTORY_DOCUMENTS_PER_DEVICE} inventory documents.`,
    };
  }
  if (deviceRows === 0) {
    const devices = await tx.desktopInventoryDocument.findMany({
      where: { userId },
      distinct: ['clientDeviceId'],
      select: { clientDeviceId: true },
    });
    if (devices.length >= MAX_DESKTOP_INVENTORY_DEVICES_PER_USER) {
      return {
        ok: false,
        status: 409,
        error: `An account may sync inventory from at most ${MAX_DESKTOP_INVENTORY_DEVICES_PER_USER} devices.`,
      };
    }
  }
  return null;
}

function acceptedFor(
  document: ParsedDesktopInventoryDocument,
  unchanged: boolean,
): DesktopInventorySyncAcceptedDocument {
  return {
    kind: document.kind,
    scopeKey: document.scopeKey,
    contentHash: document.contentHash,
    unchanged,
  };
}

type DocumentWrite = {
  clientName?: string;
  contentHash: string;
  payload: Prisma.InputJsonValue;
  capturedAt: Date;
  syncedAt: Date;
};

async function writeIfNotNewer(
  tx: DesktopInventoryClient,
  id: number,
  capturedAt: Date,
  data: DocumentWrite,
): Promise<'written' | 'stale'> {
  const updated = await tx.desktopInventoryDocument.updateMany({
    where: { id, capturedAt: { lte: capturedAt } },
    data,
  });
  return updated.count > 0 ? 'written' : 'stale';
}

async function storedAcceptance(
  tx: DesktopInventoryClient,
  id: number,
  document: ParsedDesktopInventoryDocument,
): Promise<DesktopInventorySyncAcceptedDocument> {
  const stored = await tx.desktopInventoryDocument.findUnique({
    where: { id },
    select: { contentHash: true },
  });
  return {
    kind: document.kind,
    scopeKey: document.scopeKey,
    contentHash: stored?.contentHash ?? document.contentHash,
    unchanged: true,
  };
}

export async function listDesktopInventoryManifest(input: {
  userId: number;
  clientDeviceId: string;
}): Promise<DesktopInventoryManifestResponse> {
  const rows = await prisma.desktopInventoryDocument.findMany({
    where: { userId: input.userId, clientDeviceId: input.clientDeviceId },
    orderBy: [{ kind: 'asc' }, { scopeKey: 'asc' }],
    select: { kind: true, scopeKey: true, contentHash: true },
  });
  const documents: DesktopInventoryManifestResponse['documents'] = [];
  for (const row of rows) {
    if (!isDesktopInventoryKind(row.kind)) continue;
    documents.push({
      kind: row.kind,
      scopeKey: row.scopeKey,
      contentHash: row.contentHash,
    });
  }
  return { clientDeviceId: input.clientDeviceId, documents };
}

export async function deleteDesktopInventoryDocuments(input: {
  userId: number;
  clientDeviceId: string;
}): Promise<DesktopInventoryDeleteResponse> {
  const where = { userId: input.userId, clientDeviceId: input.clientDeviceId };
  const [documents] = await prisma.$transaction([
    prisma.desktopInventoryDocument.deleteMany({ where }),
    prisma.desktopInventoryDevice.deleteMany({ where }),
  ]);
  return { deleted: documents.count };
}

export async function recordDesktopInventoryDeviceStatus(input: {
  userId: number;
  request: DesktopInventoryDeviceStatusRequest;
  now?: Date;
}): Promise<DesktopInventoryDeviceStatusResponse> {
  const { userId } = input;
  const { clientDeviceId, uploadsPaused, reason } = input.request;
  if (!uploadsPaused || reason === undefined) {
    const cleared = await prisma.desktopInventoryDevice.updateMany({
      where: { userId, clientDeviceId },
      data: { uploadsPausedAt: null, pausedReason: null },
    });
    return { recorded: cleared.count > 0, uploadsPaused: null };
  }
  const now = input.now ?? new Date();
  try {
    return await recordDevicePause(userId, clientDeviceId, reason, now);
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    return recordDevicePause(userId, clientDeviceId, reason, now);
  }
}

async function recordDevicePause(
  userId: number,
  clientDeviceId: string,
  reason: DesktopInventoryPausedReason,
  now: Date,
): Promise<DesktopInventoryDeviceStatusResponse> {
  return prisma.$transaction(async (tx) => {
    const document = await tx.desktopInventoryDocument.findFirst({
      where: { userId, clientDeviceId },
      select: { id: true },
    });
    if (!document) return { recorded: false, uploadsPaused: null };
    const identity = { userId_clientDeviceId: { userId, clientDeviceId } };
    const existing = await tx.desktopInventoryDevice.findUnique({
      where: identity,
      select: { id: true },
    });
    let pausedAt: Date | null;
    if (existing) {
      await tx.desktopInventoryDevice.updateMany({
        where: { userId, clientDeviceId, uploadsPausedAt: null },
        data: { uploadsPausedAt: now },
      });
      const updated = await tx.desktopInventoryDevice.updateMany({
        where: { userId, clientDeviceId },
        data: { pausedReason: reason },
      });
      if (updated.count === 0) return { recorded: false, uploadsPaused: null };
      const row = await tx.desktopInventoryDevice.findUnique({
        where: identity,
        select: { uploadsPausedAt: true },
      });
      pausedAt = row?.uploadsPausedAt ?? null;
    } else {
      await sweepOrphanDeviceRows(tx, userId);
      const row = await tx.desktopInventoryDevice.create({
        data: {
          userId,
          clientDeviceId,
          uploadsPausedAt: now,
          pausedReason: reason,
        },
        select: { uploadsPausedAt: true },
      });
      pausedAt = row.uploadsPausedAt;
    }
    return {
      recorded: true,
      uploadsPaused: { since: (pausedAt ?? now).toISOString(), reason },
    };
  });
}

async function sweepOrphanDeviceRows(
  tx: DesktopInventoryClient,
  userId: number,
): Promise<void> {
  const rows = await tx.desktopInventoryDevice.findMany({
    where: { userId },
    select: { clientDeviceId: true },
  });
  if (rows.length === 0) return;
  const withDocuments = await tx.desktopInventoryDocument.findMany({
    where: {
      userId,
      clientDeviceId: { in: rows.map((row) => row.clientDeviceId) },
    },
    distinct: ['clientDeviceId'],
    select: { clientDeviceId: true },
  });
  const kept = new Set(withDocuments.map((row) => row.clientDeviceId));
  const orphans = rows
    .map((row) => row.clientDeviceId)
    .filter((clientDeviceId) => !kept.has(clientDeviceId));
  if (orphans.length === 0) return;
  await tx.desktopInventoryDevice.deleteMany({
    where: { userId, clientDeviceId: { in: orphans } },
  });
}

const DEVICE_SUMMARY_SELECT = {
  clientDeviceId: true,
  clientName: true,
  syncedAt: true,
} as const;

interface DeviceSummaryRow {
  clientDeviceId: string;
  clientName: string | null;
  syncedAt: Date;
}

function toDeviceSummary(row: DeviceSummaryRow): DesktopInventoryDeviceSummary {
  return {
    clientDeviceId: row.clientDeviceId,
    ...(row.clientName ? { clientName: row.clientName } : {}),
    lastSyncedAt: row.syncedAt.toISOString(),
  };
}

async function findLatestDeviceRow(
  userId: number,
  clientDeviceId: string,
): Promise<DeviceSummaryRow | null> {
  return prisma.desktopInventoryDocument.findFirst({
    where: { userId, clientDeviceId },
    orderBy: { syncedAt: 'desc' },
    select: DEVICE_SUMMARY_SELECT,
  });
}

async function findLatestRowForInstalls(
  userId: number,
  installIds: readonly string[],
): Promise<DeviceSummaryRow | null> {
  return prisma.desktopInventoryDocument.findFirst({
    where: {
      userId,
      OR: installIds.map((id): Prisma.DesktopInventoryDocumentWhereInput => ({
        clientDeviceId: { equals: id, mode: 'insensitive' },
      })),
    },
    orderBy: { syncedAt: 'desc' },
    select: DEVICE_SUMMARY_SELECT,
  });
}

async function resolveDesktopInventoryDevice(input: {
  userId: number;
  clientDeviceId?: string;
  relayDeviceId?: string;
}): Promise<{
  device: DesktopInventoryDeviceSummary | null;
  selectedBySoleRelayBinding: boolean;
}> {
  const { userId } = input;
  let row: DeviceSummaryRow | null;
  let selectedBySoleRelayBinding = false;
  if (input.clientDeviceId) {
    row = await findLatestDeviceRow(userId, input.clientDeviceId);
  } else {
    const installIds =
      input.relayDeviceId !== undefined
        ? await resolveInstallIdsForRelayDevice(userId, input.relayDeviceId)
        : [];
    selectedBySoleRelayBinding = installIds.length === 1;
    row =
      installIds.length > 0
        ? await findLatestRowForInstalls(userId, installIds)
        : await prisma.desktopInventoryDocument.findFirst({
            where: { userId },
            orderBy: { syncedAt: 'desc' },
            select: DEVICE_SUMMARY_SELECT,
          });
  }
  if (!row) return { device: null, selectedBySoleRelayBinding };
  const summary = toDeviceSummary(row);
  const status = await prisma.desktopInventoryDevice.findUnique({
    where: {
      userId_clientDeviceId: { userId, clientDeviceId: row.clientDeviceId },
    },
    select: { uploadsPausedAt: true, pausedReason: true },
  });
  if (
    status?.uploadsPausedAt &&
    isDesktopInventoryPausedReason(status.pausedReason)
  ) {
    return {
      device: {
        ...summary,
        uploadsPaused: {
          since: status.uploadsPausedAt.toISOString(),
          reason: status.pausedReason,
        },
      },
      selectedBySoleRelayBinding,
    };
  }
  return { device: summary, selectedBySoleRelayBinding };
}

async function proveRelayMatch(
  userId: number,
  relayDeviceId: string,
  clientDeviceId: string,
): Promise<DesktopInventoryRelayMatch | undefined> {
  const installs = await resolveInstallIdsForRelayDevice(
    userId,
    relayDeviceId,
  ).catch(() => []);
  if (installs.length === 1 && installs[0] === clientDeviceId.toLowerCase()) {
    return { relayDeviceId, clientDeviceId };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DESKTOP_INVENTORY_READ_PAGE_SIZE = 25;

export async function readDesktopInventory(input: {
  userId: number;
  clientDeviceId?: string;
  kinds: readonly DesktopInventoryKind[];
  relayDeviceId?: string;
  cursor?: DesktopInventoryReadCursor;
}): Promise<DesktopInventoryReadResponse> {
  const { device, selectedBySoleRelayBinding } =
    await resolveDesktopInventoryDevice({
      userId: input.userId,
      ...(input.cursor
        ? { clientDeviceId: input.cursor.clientDeviceId }
        : input.clientDeviceId !== undefined
          ? { clientDeviceId: input.clientDeviceId }
          : input.relayDeviceId !== undefined
            ? { relayDeviceId: input.relayDeviceId }
            : {}),
    });
  if (!device || input.kinds.length === 0) {
    return { device, documents: [] };
  }
  const documents: DesktopInventoryStoredDocument[] = [];
  let truncated = false;
  let bytes = 0;
  let cursorId: number | undefined = input.cursor?.afterId;
  let lastIncludedId: number | undefined;
  while (!truncated) {
    const page = await prisma.desktopInventoryDocument.findMany({
      where: {
        userId: input.userId,
        clientDeviceId: device.clientDeviceId,
        kind: { in: [...input.kinds] },
      },
      orderBy: { id: 'asc' },
      take: DESKTOP_INVENTORY_READ_PAGE_SIZE,
      ...(cursorId !== undefined ? { cursor: { id: cursorId }, skip: 1 } : {}),
      select: {
        id: true,
        kind: true,
        scopeKey: true,
        contentHash: true,
        capturedAt: true,
        syncedAt: true,
        payload: true,
      },
    });
    for (const row of page) {
      if (!isDesktopInventoryKind(row.kind) || !isRecord(row.payload)) continue;
      const serialized = JSON.stringify(row.payload);
      if (
        documents.length >= MAX_DESKTOP_INVENTORY_READ_DOCUMENTS ||
        bytes + Buffer.byteLength(serialized, 'utf8') >
          MAX_DESKTOP_INVENTORY_READ_BYTES
      ) {
        truncated = true;
        break;
      }
      bytes += Buffer.byteLength(serialized, 'utf8');
      lastIncludedId = row.id;
      documents.push({
        kind: row.kind,
        scopeKey: row.scopeKey,
        contentHash: row.contentHash,
        capturedAt: row.capturedAt.toISOString(),
        syncedAt: row.syncedAt.toISOString(),
        payload: row.payload,
      });
    }
    if (page.length < DESKTOP_INVENTORY_READ_PAGE_SIZE) break;
    cursorId = page[page.length - 1]?.id;
    if (cursorId === undefined) break;
  }
  documents.sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) ||
      left.scopeKey.localeCompare(right.scopeKey),
  );
  const relayMatch =
    input.relayDeviceId !== undefined &&
    (input.cursor || selectedBySoleRelayBinding)
      ? await proveRelayMatch(
          input.userId,
          input.relayDeviceId,
          device.clientDeviceId,
        )
      : undefined;
  return {
    device,
    ...(relayMatch && { relayMatch }),
    documents,
    ...(truncated && lastIncludedId !== undefined
      ? {
          truncated: true,
          nextCursor: encodeDesktopInventoryReadCursor({
            clientDeviceId: device.clientDeviceId,
            afterId: lastIncludedId,
          }),
        }
      : truncated
        ? { truncated: true }
        : {}),
  };
}

export interface DesktopInventoryReadCursor {
  clientDeviceId: string;
  afterId: number;
}

const MAX_DESKTOP_INVENTORY_ROW_ID = 2_147_483_647;

export function encodeDesktopInventoryReadCursor(
  cursor: DesktopInventoryReadCursor,
): string {
  return Buffer.from(
    JSON.stringify({ d: cursor.clientDeviceId, a: cursor.afterId }),
    'utf8',
  ).toString('base64url');
}

export function decodeDesktopInventoryReadCursor(
  value: string,
): DesktopInventoryReadCursor | null {
  if (value.length === 0 || value.length > 512) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { d: clientDeviceId, a: afterId } = parsed;
  if (
    typeof clientDeviceId !== 'string' ||
    clientDeviceId.trim().length === 0 ||
    clientDeviceId.length > MAX_DESKTOP_INVENTORY_CLIENT_DEVICE_ID_LENGTH ||
    typeof afterId !== 'number' ||
    !Number.isInteger(afterId) ||
    afterId < 1 ||
    afterId > MAX_DESKTOP_INVENTORY_ROW_ID
  ) {
    return null;
  }
  return { clientDeviceId, afterId };
}
