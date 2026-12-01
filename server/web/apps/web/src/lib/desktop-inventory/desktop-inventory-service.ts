/**
 * Server-side store for the desktop's synced capability inventory (CAN-2830).
 *
 * The desktop pushes hash-diffed `DesktopInventoryDocument`s for one device;
 * this service verifies each hash against the payload it arrived with (so the
 * stored hash is always the canonical hash of the stored payload and the
 * desktop's short-circuit can be trusted), upserts changed documents, bumps
 * `syncedAt` on unchanged ones (freshness stays honest without rewriting the
 * JSON), and applies removals — all in one transaction per request.
 *
 * The browser read side resolves WHICH device to show (an explicit id, else
 * the install recorded for the selected computer's relay device, else the
 * most recently synced device) and returns that device's documents for the
 * requested kinds. `deleteDesktopInventoryDocuments` removes one
 * device's documents (and its status row) when the user turns inventory
 * sync off. `recordDesktopInventoryDeviceStatus` stores the paused-uploads
 * status a desktop reports (CAN-7262), which the read attaches to the
 * device summary.
 *
 * Design: docs/planning/2026-09-06-desktop-inventory-cloud-sync/design.md
 */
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

/** Lowercase hex SHA-256 of the canonical serialization of `payload`. */
export function hashDesktopInventoryPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/** Prisma surface the sync writes through: the global client or an outer transaction. */
export type DesktopInventoryClient = Prisma.TransactionClient | typeof prisma;

export type SyncDesktopInventoryResult =
  | { ok: true; response: DesktopInventorySyncResponse }
  | { ok: false; status: 400 | 409; error: string };

type SyncRejection = Extract<SyncDesktopInventoryResult, { ok: false }>;

function identityKey(document: { kind: string; scopeKey: string }): string {
  return `${document.kind} ${document.scopeKey}`;
}

function toPrismaJson(payload: Record<string, unknown>): Prisma.InputJsonValue {
  // Structural clone through JSON so only JSON-representable members reach
  // the column; the envelope validator already guaranteed a plain object.
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(payload));
  return parsed;
}

/**
 * How far ahead of the server clock a client capture time may claim to be.
 * Capture time arbitrates concurrent writers, so an unbounded far-future
 * value from a compromised credential could pin a document against every
 * later legitimate write; anything past the window is normalized to it.
 */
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
  /**
   * Run inside an outer transaction instead of opening one (the Remote
   * Control write-through rides the command-completion projection).
   */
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

    // Durable-storage caps (per account): a request may not create rows
    // past the per-device document cap, nor a new device past the
    // per-user device cap. Request-level limits alone would let a caller
    // grow the store without bound by varying device or scope ids.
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
        // Same content: keep the row, but let its capture time advance so a
        // later observation of unchanged data is not timestamped as old.
        // The bump is conditional on the hash we read, so a payload a
        // concurrent writer stored since then is never re-timestamped.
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
          // Either the stored capture is already at or past ours (still the
          // same content) or the payload changed under us: re-read to tell.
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
        // Fall through: arbitrate our payload against the newer row.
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
      // `skipDuplicates` turns a lost insert race into a zero count instead
      // of a unique-violation error: PostgreSQL aborts the enclosing
      // transaction on any error, so a concurrent create could otherwise
      // never be arbitrated inside the same transaction.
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
      // A concurrent writer created the row between our read and this
      // insert: arbitrate on capture time exactly as for an existing row.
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

/**
 * Write only if the row is not newer than what we bring — the predicate is
 * in the statement itself, so a concurrent newer sync committed between our
 * read and this write is never overwritten (the delayed-writer case: a
 * Remote Control completion landing after the desktop's own eager sync).
 */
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

/**
 * Acceptance for a document the store refused as stale: reports the STORED
 * hash so the caller's record converges on what the store actually holds.
 */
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

/** Prisma's unique-constraint error, matched structurally like the rest of `apps/web`. */
// ===========================================================================
// Desktop manifest
// ===========================================================================

/**
 * What the cloud holds for one device: identities and hashes only, no
 * payloads. The desktop seeds its accepted-hash record from this after a
 * restart or identity change so removals are computed against the store.
 */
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

/**
 * Remove every document the caller synced from one device (CAN-5986). The
 * desktop calls this when the user turns inventory sync off. Scoped to both
 * the user and the device, so another account's documents from the same
 * computer and this account's other devices stay. Idempotent.
 */
export async function deleteDesktopInventoryDocuments(input: {
  userId: number;
  clientDeviceId: string;
}): Promise<DesktopInventoryDeleteResponse> {
  const where = { userId: input.userId, clientDeviceId: input.clientDeviceId };
  // The device's status row goes with its documents (CAN-7262). A paused
  // report racing this delete can still leave a row with no documents: the
  // read never shows it (the device resolves from documents), the next new
  // row sweeps it, and the desktop's unpause report clears it if the
  // computer opts back in.
  const [documents] = await prisma.$transaction([
    prisma.desktopInventoryDocument.deleteMany({ where }),
    prisma.desktopInventoryDevice.deleteMany({ where }),
  ]);
  return { deleted: documents.count };
}

// ===========================================================================
// Device status (CAN-7262)
// ===========================================================================

/**
 * Record the paused-uploads status a desktop reports for one of its devices.
 *
 * Paused: stored only beside documents, so device rows stay bounded by the
 * document store's device cap; a pause for a device with no documents
 * answers `recorded: false` and writes nothing. The original `since`
 * survives repeated reports. Before a new row is created, this user's rows
 * for devices without documents are swept.
 *
 * Unpaused: clears the status; a no-op without a row.
 *
 * An accepted document PUT deliberately does not clear the status: an
 * aborted in-flight PUT can still commit after the paused report and would
 * wipe the flag while the desktop is paused. Only the desktop's own unpause
 * report, or the opt-out DELETE, clears it.
 */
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
    // Two first reports for one device can both try to create its row; the
    // loser runs again and finds the row.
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
      // Keep the first `since` across repeated reports.
      await tx.desktopInventoryDevice.updateMany({
        where: { userId, clientDeviceId, uploadsPausedAt: null },
        data: { uploadsPausedAt: now },
      });
      // `updateMany`, not `update`: an opt-out DELETE may have removed the
      // row since `findUnique`, and `update` would throw P2025 (a 500).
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

/** Delete this user's device status rows whose device has no documents. */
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

// ===========================================================================
// Browser read side
// ===========================================================================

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

/** The most recently synced document row for one device, or `null`. */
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

/**
 * The most recently synced document row among the install IDs recorded for
 * one relay device. The install IDs are UUID-shaped (`rememberRelayInstall`
 * validates them), so the case-insensitive match has no wildcard characters
 * to escape; it is needed because install rows are stored lowercased while
 * inventory keeps the case the desktop sent. The row keeps the stored case.
 */
async function findLatestRowForInstalls(
  userId: number,
  installIds: readonly string[],
): Promise<DeviceSummaryRow | null> {
  return prisma.desktopInventoryDocument.findFirst({
    where: {
      userId,
      OR: installIds.map(
        (id): Prisma.DesktopInventoryDocumentWhereInput => ({
          clientDeviceId: { equals: id, mode: 'insensitive' },
        }),
      ),
    },
    orderBy: { syncedAt: 'desc' },
    select: DEVICE_SUMMARY_SELECT,
  });
}

/**
 * Pick the device whose inventory the browser should show.
 *
 * 1. An explicitly requested device (install ID), when it has synced
 *    anything.
 * 2. Otherwise, when the reader names the selected computer's relay device
 *    (`/chat` over direct Remote Control, CAN-7441) and the account recorded
 *    install IDs for it at relay token mint (CAN-7214): the most recently
 *    synced of those installs. When none of them has synced anything the
 *    result is `null`: showing another computer's inventory is the bug this
 *    avoids. A failed install lookup throws instead of falling back.
 * 3. Otherwise the device that synced most recently: the account-level view,
 *    for a reader with no computer in context (the Plugins page and the
 *    account Plugins counts), and for a relay device with no recorded
 *    install (an older desktop, a non-UUID install ID, or a row pruned by
 *    the per-account cap). Hosted MCP's `host_inventory_get` reads the
 *    install ID and always names its device.
 *
 * `null` when the user has no synced inventory at all.
 */
async function resolveDesktopInventoryDevice(input: {
  userId: number;
  clientDeviceId?: string;
  /** The selected computer's relay device; ignored with `clientDeviceId`. */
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
    // Never query `OR: []`: it matches nothing and would turn the fallback
    // for an unrecorded relay device into "no device".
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
  // One indexed lookup on the read's poll path (CAN-7262).
  const status = await prisma.desktopInventoryDevice.findUnique({
    where: {
      userId_clientDeviceId: { userId, clientDeviceId: row.clientDeviceId },
    },
    select: { uploadsPausedAt: true, pausedReason: true },
  });
  // An unknown stored reason drops the field, never the device.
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

/** Rows fetched per page while reading; small so a stop wastes little. */
const DESKTOP_INVENTORY_READ_PAGE_SIZE = 25;

/**
 * Read the resolved device's documents for `kinds`, bounded by
 * {@link MAX_DESKTOP_INVENTORY_READ_DOCUMENTS} rows and
 * {@link MAX_DESKTOP_INVENTORY_READ_BYTES} of serialized payload so one
 * request can never materialize an arbitrarily large store. When a bound
 * cuts the list the response says `truncated` and carries `nextCursor`,
 * which a follow-up read passes back to continue from the last document
 * returned; rows are ordered by id so the sequence is stable. The cursor
 * names the device it was issued for and pins the continuation to it, so a
 * change of the default device between pages can never splice two
 * inventories or drop documents. A stored payload that is not a JSON object
 * (impossible through the ingest route, but the column does not enforce
 * it) is skipped rather than surfaced.
 */
export async function readDesktopInventory(input: {
  userId: number;
  clientDeviceId?: string;
  kinds: readonly DesktopInventoryKind[];
  /**
   * The selected computer's relay device (CAN-7441). A cursor or explicit
   * device takes precedence for selection. A relay-scoped continuation
   * still checks the binding against the device named by the cursor.
   */
  relayDeviceId?: string;
  /** Continue a truncated read (decoded from its `nextCursor`). */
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
  // Page through the rows by id so at most one small page of payloads is in
  // memory beyond what the response will carry; stop as soon as either
  // aggregate bound is reached instead of materializing the whole store.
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
  // Account fallback must stay browse-only even if a binding appears during
  // the read. A cursor pins the device but still requires a fresh proof.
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

// ===========================================================================
// Read continuation cursor
// ===========================================================================

/** What a `nextCursor` carries: the device it was issued for and where. */
export interface DesktopInventoryReadCursor {
  clientDeviceId: string;
  /** Continue after this row id. */
  afterId: number;
}

/** `DesktopInventoryDocument.id` is a Prisma `Int`: signed 32-bit. */
const MAX_DESKTOP_INVENTORY_ROW_ID = 2_147_483_647;

export function encodeDesktopInventoryReadCursor(
  cursor: DesktopInventoryReadCursor,
): string {
  return Buffer.from(
    JSON.stringify({ d: cursor.clientDeviceId, a: cursor.afterId }),
    'utf8',
  ).toString('base64url');
}

/**
 * Decode a client-supplied cursor; `null` for anything that is not exactly
 * a cursor this service issued (wrong shape, blank or oversized device id,
 * a row id outside `1..2^31-1`), so the route answers 400 instead of
 * handing Prisma an invalid value.
 */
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
