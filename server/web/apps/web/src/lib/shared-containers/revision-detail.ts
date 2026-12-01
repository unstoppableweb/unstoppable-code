import { isCapabilityPackageManifest } from '@canopy/protocol/pipelines';
import type {
  SharedContainerArtifactDetail,
  SharedContainerRevisionDetail,
} from '@canopy/protocol/shared-containers';
import { summarizeSharedContainerCapabilityPackage } from '@canopy/protocol/shared-containers';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

export const REVISION_DETAIL_INCLUDE = {
  parentRevision: { select: { externalId: true } },
  actorUser: { select: { externalId: true } },
  packageLink: { include: { package: true } },
} as const;

export function sharedContainerPackageClientVersion(request: Request): number {
  return readPipelinePackageClientVersion(request) ?? 0;
}

interface RevisionRow {
  externalId: string;
  revision: number;
  schemaVersion: number;
  parentRevision?: { externalId: string } | null;
  actorUser?: { externalId: string } | null;
  sourceDeviceId: string;
  artifactObjectKey: string;
  artifactHash: string;
  artifactSizeBytes: bigint;
  createdAt: Date;
  packageLink?: { package: { digest: string; manifest: unknown } } | null;
}

/** The only revision projection, including legacy/header-less negotiation. */
export function projectSharedContainerRevision(
  row: RevisionRow,
  packageClientVersion = 0,
  artifacts?: SharedContainerArtifactDetail[],
): SharedContainerRevisionDetail {
  const packageRow = row.packageLink?.package;

  return {
    id: row.externalId,
    revision: row.revision,
    schemaVersion: row.schemaVersion,
    ...(row.parentRevision
      ? { parentRevisionId: row.parentRevision.externalId }
      : {}),
    ...(row.actorUser ? { actorUserId: row.actorUser.externalId } : {}),
    sourceDeviceId: row.sourceDeviceId,
    artifactObjectKey: row.artifactObjectKey,
    artifactHash: row.artifactHash,
    artifactSizeBytes: row.artifactSizeBytes.toString(),
    ...(artifacts
      ? {
          artifacts,
          artifactCount: artifacts.length,
          totalSizeBytes: artifacts
            .reduce(
              (sum, artifact) => sum + BigInt(artifact.objectSizeBytes),
              BigInt(0),
            )
            .toString(),
        }
      : {}),
    ...(packageRow &&
    packageClientVersion >= 5 &&
    isCapabilityPackageManifest(packageRow.manifest)
      ? {
          package: summarizeSharedContainerCapabilityPackage(
            packageRow.digest,
            packageRow.manifest,
          ),
        }
      : {}),
    createdAt: row.createdAt.toISOString(),
  };
}
