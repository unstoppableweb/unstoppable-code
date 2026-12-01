import {
  isCapabilityPackageDigest,
  isCapabilityPackageManifest,
  isPipelineContentHash,
} from '@canopy/protocol/pipelines';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { resolveContainerAccess } from './container-auth';
import { SharedContainerServiceError } from './shared-container-errors';

export interface SharedContainerPackageRead {
  organizationId?: string;
  containerId: string;
  revisionId: string;
  expectedDigest: string | null;
}

/** Reads require access to the container and a live (unretired) revision
 * whose linked package matches the expected digest; blob reads additionally
 * require the hash to be listed in that package's manifest. Knowing a digest
 * or blob hash is never treated as authorization on its own.
 */
export async function getSharedContainerRevisionPackage(
  user: CurrentCanopyApiUser,
  input: SharedContainerPackageRead,
) {
  const access = await resolveContainerAccess(
    user,
    input.containerId,
    input.organizationId,
  );
  if (
    !isUuid(input.revisionId) ||
    access.container.containerType === 'CLOUD_CHAT'
  ) {
    throw new SharedContainerServiceError(404, 'Revision not found');
  }
  if (!isCapabilityPackageDigest(input.expectedDigest)) {
    throw new SharedContainerServiceError(
      400,
      'An expected capability package digest is required',
    );
  }
  const revision = await prisma.sharedContainerRevision.findFirst({
    where: {
      containerId: access.container.id,
      externalId: input.revisionId,
      retirement: null,
    },
    select: { packageLink: { select: { package: true } } },
  });
  const packageRow = revision?.packageLink?.package;
  if (!packageRow)
    throw new SharedContainerServiceError(404, 'Revision package not found');
  if (packageRow.digest !== input.expectedDigest) {
    throw new SharedContainerServiceError(
      409,
      'Revision package digest does not match',
    );
  }
  if (!isCapabilityPackageManifest(packageRow.manifest)) {
    throw new SharedContainerServiceError(422, 'Revision package is invalid');
  }
  return { digest: packageRow.digest, manifest: packageRow.manifest };
}

/**
 * Reads one blob of an authorized revision package. `beforeContent` runs after
 * authorization and manifest membership, before any blob bytes are loaded, so
 * a caller can refuse (for example, an outdated client) without that read.
 */
export async function getSharedContainerRevisionPackageBlob<TRefusal>(
  user: CurrentCanopyApiUser,
  input: SharedContainerPackageRead,
  sha256: string,
  beforeContent?: (
    manifest: Awaited<
      ReturnType<typeof getSharedContainerRevisionPackage>
    >['manifest'],
  ) => TRefusal | null,
) {
  const download = await getSharedContainerRevisionPackage(user, input);
  if (
    !isPipelineContentHash(sha256) ||
    !download.manifest.resources.some((resource) =>
      resource.trees.some((tree) =>
        tree.entries.some((entry) => entry.sha256 === sha256),
      ),
    )
  ) {
    throw new SharedContainerServiceError(
      404,
      'Revision package blob not found',
    );
  }
  const refusal = beforeContent?.(download.manifest) ?? null;
  if (refusal !== null) return { status: 'refused' as const, refusal };
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256 },
    select: { content: true },
  });
  if (!blob)
    throw new SharedContainerServiceError(
      404,
      'Revision package blob not found',
    );
  return { status: 'ready' as const, ...download, content: blob.content };
}
