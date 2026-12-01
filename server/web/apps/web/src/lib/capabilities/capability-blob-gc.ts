import { Prisma } from '../../../generated/client';

type CapabilityBlobReferenceDb = Pick<
  Prisma.TransactionClient,
  '$executeRaw' | '$queryRaw'
>;

// "CBGC" as a stable signed 32-bit PostgreSQL advisory-lock namespace.
const CAPABILITY_BLOB_REFERENCE_LOCK_ID = 0x43424743;

/**
 * Serialize JSON-manifest publication with orphan collection. Callers must
 * hold this transaction-scoped lock while rechecking blobs and publishing a
 * reference; collectors acquire it before their final liveness query/delete.
 */
export async function lockCapabilityBlobReferences(
  db: Pick<CapabilityBlobReferenceDb, '$queryRaw'>,
  mode: 'shared' | 'exclusive' = 'shared',
): Promise<void> {
  const lock =
    mode === 'shared'
      ? Prisma.sql`pg_advisory_xact_lock_shared(${CAPABILITY_BLOB_REFERENCE_LOCK_ID})`
      : Prisma.sql`pg_advisory_xact_lock(${CAPABILITY_BLOB_REFERENCE_LOCK_ID})`;
  await db.$queryRaw(
    Prisma.sql`
      SELECT true AS locked
      FROM (SELECT ${lock}) AS capability_blob_reference_lock
    `,
  );
}

function addManifestHashes(value: unknown, hashes: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof Reflect.get(entry, 'sha256') === 'string'
    ) {
      const sha256 = Reflect.get(entry, 'sha256');
      if (typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)) {
        hashes.add(sha256);
      }
    }
  }
}

export function capabilityBlobHashesFromManifests(
  manifests: readonly unknown[],
): string[] {
  const hashes = new Set<string>();
  for (const manifest of manifests) addManifestHashes(manifest, hashes);
  return [...hashes].sort();
}

/** Delete candidates only when no live tree or historical bundle references them. */
export async function deleteOrphanedCapabilityBlobs(
  db: CapabilityBlobReferenceDb,
  candidateHashes: readonly string[],
): Promise<void> {
  if (candidateHashes.length === 0) return;
  await lockCapabilityBlobReferences(db, 'exclusive');
  await db.$executeRaw(
    Prisma.sql`
      DELETE FROM capability_blobs AS cb
      WHERE cb.sha256 IN (${Prisma.join(candidateHashes)})
        AND NOT EXISTS (
          SELECT 1
          FROM marketplace_plugins AS mp
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(mp.claude_tree_manifest, '[]'::jsonb) ||
            COALESCE(mp.codex_projection_manifest, '[]'::jsonb)
          ) AS marketplace_entry(value)
          WHERE marketplace_entry.value->>'sha256' = cb.sha256
        )
        AND NOT EXISTS (
          SELECT 1
          FROM curated_plugins AS cp
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(cp.claude_tree_manifest, '[]'::jsonb) ||
            COALESCE(cp.codex_tree_manifest, '[]'::jsonb)
          ) AS curated_entry(value)
          WHERE curated_entry.value->>'sha256' = cb.sha256
        )
        AND NOT EXISTS (
          SELECT 1
          FROM capability_bundles AS bundle
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(bundle.payload->'fileTrees', '[]'::jsonb)
          ) AS tree(value)
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(tree.value->'entries', '[]'::jsonb)
          ) AS bundle_entry(value)
          WHERE bundle_entry.value->>'sha256' = cb.sha256
        )
        AND NOT EXISTS (
          SELECT 1 FROM capability_bundles AS bundle
          CROSS JOIN LATERAL jsonb_array_elements_text(
            COALESCE(bundle.payload->'blobReferences', '[]'::jsonb)
          ) AS reference(hash)
          WHERE reference.hash = cb.sha256
        )
        AND NOT EXISTS (
          SELECT 1
          FROM pipeline_packages AS package
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(package.manifest->'resources', '[]'::jsonb)
          ) AS resource(value)
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(resource.value->'trees', '[]'::jsonb)
          ) AS tree(value)
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(tree.value->'entries', '[]'::jsonb)
          ) AS package_entry(value)
          WHERE package_entry.value->>'sha256' = cb.sha256
        )
        AND NOT EXISTS (
          SELECT 1
          FROM pipeline_package_uploads AS upload
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(upload.manifest->'resources', '[]'::jsonb)
          ) AS resource(value)
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(resource.value->'trees', '[]'::jsonb)
          ) AS tree(value)
          CROSS JOIN LATERAL jsonb_array_elements(
            COALESCE(tree.value->'entries', '[]'::jsonb)
          ) AS upload_entry(value)
          WHERE upload.state = 'PREPARED'
            AND upload.expires_at > NOW()
            AND upload_entry.value->>'sha256' = cb.sha256
        )
    `,
  );
}
