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

export interface GetOrCreateCapabilityBundleInput {
  bundle: CapabilityBundleV1;
  digest: string;
  userId: number;
  chatExternalId?: string;
}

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

export interface CapabilityBundleWithPayload {
  record: CapabilityBundle;
  bundle: CapabilityBundleV1;
}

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

interface CapabilityBundleDetailsRow {
  readonly digest: string;
  readonly provenance: unknown;
  readonly warnings: unknown;
}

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

export async function getCapabilityBundleProvenanceByDigest(
  digest: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  identity?: CapabilityBundleIdentity,
): Promise<{
  readonly provenance: CapabilityBundleProvenance;
  readonly warnings: readonly string[];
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
