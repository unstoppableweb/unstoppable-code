import {
  isCapabilityBundleProvenance,
  isCapabilityBundleV1,
  CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  serializeCanonicalCapabilityBundle,
  type CapabilityBundleProvenance,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  capabilityDetailsFromBundle,
  capabilityDetailsFromProvenance,
  type CloudChatCapabilityDetails,
} from '@/lib/capabilities/cloud-chat-capabilities';
import {
  canonicalBundleDigest,
  CapabilityBundleStorageError,
  hasCapabilityBundleMemory,
  openCapabilityBundle,
  sealCapabilityBundle,
  type CapabilityBundleIdentity,
} from './sealed-capability-bundle';
import { lockCapabilityBlobReferences } from '@/lib/capabilities/capability-blob-gc';
import {
  MCP_PROXY_BRAND_CLAIM_HEADER,
  verifyMcpProxyBrandClaim,
} from '@/lib/mcp-connections/proxy-brand-claim';
import { prisma } from '@/lib/prisma';
import { Prisma, type CapabilityBundle } from '../../../generated/client';

/**
 * Persistence for produced capability bundles (REG-2782), plus the read paths
 * that recover a chat's capability DETAILS (selections + warnings) from a
 * stored digest. Rows are immutable and content-addressed by digest:
 * `getOrCreateCapabilityBundle` inserts by digest with conflict-ignore semantics,
 * so a digest that already exists is returned untouched
 * (same canonical serialization ⇒ same digest ⇒ same payload, so there is
 * never anything to update).
 */

export interface GetOrCreateCapabilityBundleInput {
  bundle: CapabilityBundleV1;
  /**
   * Formatted digest the caller computed over `bundle`. It is recomputed and
   * verified before any write; a mismatch throws.
   */
  digest: string;
  /** Internal id of the user whose request produced the bundle. */
  userId: number;
  /** Required for memory: the saved chat whose owner produced this snapshot. */
  chatExternalId?: string;
}

/**
 * Idempotently stores a produced bundle, returning the row for its digest.
 *
 * The caller-provided digest is never trusted: it is recomputed here over the
 * same canonical serialization the producer digests, and a mismatch throws
 * before any DB write — otherwise a buggy caller could break the
 * content-addressed invariant (a stored digest no longer matching its
 * payload).
 *
 * Non-memory JSON is the parsed canonical serialization. Private snapshots
 * seal those exact canonical bytes and leave only a sealed-v1 marker plus
 * public plugin blob references in JSON. The wire digest always covers the
 * canonical plaintext, never the storage envelope.
 *
 * `db` lets a caller run the write inside an open transaction — the cloud
 * chat saga couples it to the unique chat-row claim so a losing claim rolls
 * the bundle row back instead of orphaning it.
 */
export async function getOrCreateCapabilityBundle(
  input: GetOrCreateCapabilityBundleInput,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<CapabilityBundle> {
  const canonical = serializeCanonicalCapabilityBundle(input.bundle);
  const computedDigest = canonicalBundleDigest(canonical);
  if (computedDigest !== input.digest) {
    throw new Error(
      `capability bundle digest mismatch: caller provided "${input.digest}" but the canonical payload digests to "${computedDigest}"`,
    );
  }
  const payload: Prisma.InputJsonValue = JSON.parse(canonical);
  if (db === prisma) {
    return prisma.$transaction((tx) =>
      persistCapabilityBundle(input, computedDigest, canonical, payload, tx),
    );
  }
  return persistCapabilityBundle(input, computedDigest, canonical, payload, db);
}

async function persistCapabilityBundle(
  input: GetOrCreateCapabilityBundleInput,
  computedDigest: string,
  canonical: string,
  payload: Prisma.InputJsonValue,
  db: Prisma.TransactionClient,
): Promise<CapabilityBundle> {
  await lockCapabilityBlobReferences(db);
  const requirements = new Map<string, number>();
  for (const tree of input.bundle.fileTrees ?? []) {
    // Memory bodies live in encrypted memory-sync, and upload directly to Core.
    if (tree.root === CAPABILITY_BUNDLE_MEMORY_TREE_ROOT) continue;
    for (const entry of tree.entries)
      requirements.set(entry.sha256, entry.size);
  }
  const hashes = [...requirements.keys()];
  const blobs =
    hashes.length === 0
      ? []
      : await db.capabilityBlob.findMany({
          where: { sha256: { in: hashes } },
          select: { sha256: true, size: true },
        });
  const valid = new Set(
    blobs
      .filter((blob) => requirements.get(blob.sha256) === blob.size)
      .map((blob) => blob.sha256),
  );
  const missing = hashes.filter((hash) => !valid.has(hash));
  if (missing.length > 0) {
    throw new Error(
      `capability bundle references missing capability blobs: ${missing.join(', ')}`,
    );
  }
  const privateSnapshot = hasCapabilityBundleMemory(input.bundle);
  let identity: CapabilityBundleIdentity | undefined;
  if (privateSnapshot) {
    if (input.chatExternalId === undefined)
      throw new CapabilityBundleStorageError();
    const chat = await db.cloudChat.findUnique({
      where: { externalId: input.chatExternalId },
      select: {
        workspace: { select: { account: { select: { userId: true } } } },
      },
    });
    if (chat?.workspace.account.userId !== input.userId)
      throw new CapabilityBundleStorageError();
    identity = {
      ownerUserId: input.userId,
      chatExternalId: input.chatExternalId,
    };
    // Scope identity is storage lifecycle fencing, not a substitute for the
    // per-turn admission policy. SHARE locks prevent publish-after-purge.
    const scopeIds =
      input.bundle.memory?.scopes.map((scope) => scope.scopeId) ?? [];
    if (scopeIds.length === 0) throw new CapabilityBundleStorageError();
    const liveScopes = await db.$queryRaw<{ externalId: string }[]>(Prisma.sql`
      SELECT external_id AS "externalId" FROM memory_sync_scopes
      WHERE user_id = ${input.userId}
        AND external_id IN (${Prisma.join(scopeIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND sync_state = 'ACTIVE'
      ORDER BY id FOR SHARE
    `);
    if (
      new Set(liveScopes.map((scope) => scope.externalId)).size !==
      new Set(scopeIds).size
    )
      throw new CapabilityBundleStorageError();
  }
  const storedPayload = privateSnapshot
    ? { storageFormat: 'sealed-v1', blobReferences: hashes }
    : payload;
  // Prisma may emulate an empty-update upsert with SELECT then INSERT.
  // ON CONFLICT DO NOTHING preserves immutable rows under concurrent claims.
  await db.capabilityBundle.createMany({
    skipDuplicates: true,
    data: {
      digest: computedDigest,
      version: input.bundle.version,
      payload: storedPayload,
      createdByUserId: input.userId,
    },
  });
  const record = await db.capabilityBundle.findUniqueOrThrow({
    where: { digest: computedDigest },
  });
  if (identity !== undefined) {
    if (
      typeof record.payload !== 'object' ||
      record.payload === null ||
      Array.isArray(record.payload) ||
      record.payload.storageFormat !== 'sealed-v1'
    )
      throw new CapabilityBundleStorageError();
    // A conflict-ignore insert preserves the FIRST ciphertext through retries/rotation.
    const sealed = sealCapabilityBundle(canonical, computedDigest, identity);
    await db.sealedCapabilityBundle.createMany({
      skipDuplicates: true,
      data: {
        digest: computedDigest,
        ...identity,
        payloadEncrypted: sealed.envelope,
        keyVersion: sealed.keyVersion,
      },
    });
    const snapshot = await db.sealedCapabilityBundle.findUniqueOrThrow({
      where: {
        digest_ownerUserId_chatExternalId: {
          digest: computedDigest,
          ...identity,
        },
      },
    });
    if (snapshot.storageVersion !== 1) throw new CapabilityBundleStorageError();
    openCapabilityBundle(
      { envelope: snapshot.payloadEncrypted, keyVersion: snapshot.keyVersion },
      computedDigest,
      identity,
    );
  } else if (
    !isCapabilityBundleV1(record.payload) ||
    hasCapabilityBundleMemory(record.payload)
  ) {
    throw new CapabilityBundleStorageError();
  }
  return record;
}

/** A stored bundle row together with its validated, typed payload. */
export interface CapabilityBundleWithPayload {
  record: CapabilityBundle;
  bundle: CapabilityBundleV1;
}

/**
 * Loads a stored bundle by digest. Returns `null` when the digest is unknown;
 * throws when a stored payload no longer passes the structural guard (an
 * integrity failure, since rows are immutable once written).
 */
export async function getCapabilityBundleByDigest(
  digest: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  identity?: CapabilityBundleIdentity,
): Promise<CapabilityBundleWithPayload | null> {
  const record = await db.capabilityBundle.findUnique({
    where: { digest },
  });
  if (!record) return null;
  if (
    typeof record.payload === 'object' &&
    record.payload !== null &&
    !Array.isArray(record.payload) &&
    record.payload.storageFormat === 'sealed-v1'
  ) {
    if (identity === undefined) throw new CapabilityBundleStorageError();
    const snapshot = await db.sealedCapabilityBundle.findUnique({
      where: { digest_ownerUserId_chatExternalId: { digest, ...identity } },
    });
    if (snapshot === null || snapshot.storageVersion !== 1)
      throw new CapabilityBundleStorageError();
    const bundle = openCapabilityBundle(
      { envelope: snapshot.payloadEncrypted, keyVersion: snapshot.keyVersion },
      digest,
      identity,
    );
    return { record, bundle };
  }
  // Reject every legacy memory payload, including a tree without its block.
  if (
    !isCapabilityBundleV1(record.payload) ||
    hasCapabilityBundleMemory(record.payload) ||
    canonicalBundleDigest(
      serializeCanonicalCapabilityBundle(record.payload),
    ) !== digest
  ) {
    throw new CapabilityBundleStorageError();
  }
  return { record, bundle: record.payload };
}

/** One row of the details projection: the two payload keys, nothing else. */
interface CapabilityBundleDetailsRow {
  readonly digest: string;
  readonly provenance: unknown;
  readonly warnings: unknown;
}

/**
 * Batch details read for listing projections: one query for N digests,
 * returning a digest-keyed map of the selections + warnings each bundle
 * carries. Unlike {@link getCapabilityBundleByDigest} it SKIPS (rather than
 * throws on) a row whose projected fields fail the structural guard — a
 * corrupt row must degrade one chat's capability details, not take down a
 * whole workspace listing.
 *
 * Deliberately raw SQL projecting INSIDE the JSON column rather than a
 * `findMany` that materializes `payload`. Details only ever need `provenance`
 * and `warnings`, while the rest of the payload carries the skill/instruction
 * contents — up to `MAX_CAPABILITY_BUNDLE_BYTES` (8 MiB) each. Workspace
 * bootstrap resolves one digest per visible chat, and there is no repository
 * bound on chat count, so a `SELECT *` here lets a populated workspace pull
 * hundreds of megabytes of JSON through one request. `payload->'provenance'`
 * keeps the transferred bytes bounded by the selection-ref caps
 * (`MAX_SELECTION_REFS` × `MAX_SELECTION_REF_LENGTH`) instead.
 */
export async function getCapabilityBundleDetailsByDigests(
  digests: readonly string[],
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<Map<string, CloudChatCapabilityDetails>> {
  const details = new Map<string, CloudChatCapabilityDetails>();
  const unique = [...new Set(digests)];
  if (unique.length === 0) return details;
  const rows = await db.$queryRaw<CapabilityBundleDetailsRow[]>(Prisma.sql`
    SELECT digest,
           payload->'provenance' AS "provenance",
           payload->'warnings' AS "warnings"
    FROM capability_bundles
    WHERE digest IN (${Prisma.join(unique)})
      AND NOT (payload ? 'memory' OR payload ? 'storageFormat')
      AND NOT jsonb_path_exists(payload, '$.fileTrees[*] ? (@.root == ".canopy/memory")')
  `);
  for (const row of rows) {
    if (!isCapabilityBundleProvenance(row.provenance)) continue;
    if (
      !Array.isArray(row.warnings) ||
      !row.warnings.every((entry): entry is string => typeof entry === 'string')
    ) {
      continue;
    }
    details.set(
      row.digest,
      capabilityDetailsFromProvenance(row.provenance, row.warnings),
    );
  }
  return details;
}

/**
 * One bundle's provenance and warnings, projected like
 * {@link getCapabilityBundleDetailsByDigests} but keeping `provenance.resolved`
 * so a caller can tell which selected refs actually reached the bundle
 * (REG-3015). Null for an unknown digest or a structurally corrupt row.
 */
export async function getCapabilityBundleProvenanceByDigest(
  digest: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  identity?: CapabilityBundleIdentity,
): Promise<{
  readonly provenance: CapabilityBundleProvenance;
  readonly warnings: readonly string[];
  /**
   * Whether a proxied server lacks the signed brand the proxy now requires
   * (REG-3042), as every bundle built before it does.
   */
  readonly unclaimedProxyServers: boolean;
} | null> {
  const rows = await db.$queryRaw<
    (CapabilityBundleDetailsRow & {
      readonly mcpServers: unknown;
      readonly storageFormat?: string;
    })[]
  >(Prisma.sql`
    SELECT digest,
           payload->'provenance' AS "provenance",
           payload->'warnings' AS "warnings",
           payload->'mcpServers' AS "mcpServers",
           payload->>'storageFormat' AS "storageFormat"
    FROM capability_bundles
    WHERE digest = ${digest}
      AND NOT (payload ? 'memory')
      AND NOT jsonb_path_exists(payload, '$.fileTrees[*] ? (@.root == ".canopy/memory")')
  `);
  const row = rows.at(0);
  if (row?.storageFormat === 'sealed-v1') {
    const stored = await getCapabilityBundleByDigest(digest, db, identity);
    if (stored === null) throw new CapabilityBundleStorageError();
    return {
      provenance: stored.bundle.provenance,
      warnings: [],
      unclaimedProxyServers: hasUnclaimedProxyServer(stored.bundle.mcpServers),
    };
  }
  if (row === undefined || !isCapabilityBundleProvenance(row.provenance)) {
    return null;
  }
  if (
    !Array.isArray(row.warnings) ||
    !row.warnings.every((entry): entry is string => typeof entry === 'string')
  ) {
    return null;
  }
  return {
    provenance: row.provenance,
    warnings: row.warnings,
    unclaimedProxyServers: hasUnclaimedProxyServer(row.mcpServers),
  };
}

/**
 * Whether a server the bundle reaches through the MCP proxy lacks a brand
 * claim the proxy would accept now: none at all, one signed for another
 * route, or one only a retired secret signed. HMAC only, no reads.
 */
function hasUnclaimedProxyServer(mcpServers: unknown): boolean {
  if (!Array.isArray(mcpServers)) return false;
  return mcpServers.some((server: unknown): boolean => {
    if (typeof server !== 'object' || server === null) return false;
    const routeId = proxyRouteId(Reflect.get(server, 'url'));
    if (routeId === null) return false;
    const headers: unknown = Reflect.get(server, 'headers');
    const claim =
      typeof headers === 'object' && headers !== null
        ? Reflect.get(headers, MCP_PROXY_BRAND_CLAIM_HEADER)
        : undefined;
    return (
      typeof claim !== 'string' ||
      verifyMcpProxyBrandClaim(routeId, claim) === null
    );
  });
}

/** The route a proxied server's URL names; null for any other URL. */
function proxyRouteId(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = /^\/api\/v1\/mcp-proxy\/([^/]+)/.exec(path);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * Details for the digest a response actually NAMES, which is not always the
 * digest its caller resolved: staging and delivery both answer the committed
 * row, so a race with a concurrent capability write can leave the chat on a
 * different bundle than the request produced. Callers pass the bundle they
 * hold in memory as `inHand`; it is used only when it IS the named one, and
 * anything else is recovered from that bundle's stored provenance.
 *
 * `undefined` — refs-only — whenever the details cannot be established: no
 * named digest, an unknown or structurally corrupt row, or a failed read. That
 * is the one safe degrade, because the alternative is pairing the named digest
 * with some other bundle's selections and warnings, which is exactly what the
 * caller is trying to avoid. A read failure must not fail the response either:
 * by the time details are derived, the stage or delivery has already committed.
 */
export async function capabilityDetailsForDigest(
  namedDigest: string | undefined,
  inHand?: { readonly digest: string; readonly bundle: CapabilityBundleV1 },
): Promise<CloudChatCapabilityDetails | undefined> {
  if (namedDigest === undefined) return undefined;
  if (inHand !== undefined && inHand.digest === namedDigest) {
    if (hasCapabilityBundleMemory(inHand.bundle)) return undefined;
    return capabilityDetailsFromBundle(inHand.bundle);
  }
  try {
    const details = await getCapabilityBundleDetailsByDigests([namedDigest]);
    return details.get(namedDigest);
  } catch {
    return undefined;
  }
}
