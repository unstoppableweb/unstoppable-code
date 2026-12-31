import type { PipelineDistributionMode } from './package';
import { isAddressableSharedPipelineRemoteId } from './shared-pipeline-id';

const PUBLIC_PIPELINE_SHARE_ID_PREFIX = 'public-share:';

export function buildPublicPipelineShareId(externalId: string): string {
  return `${PUBLIC_PIPELINE_SHARE_ID_PREFIX}${externalId}`;
}

export function parsePublicPipelineShareId(id: string): string | null {
  if (!id.startsWith(PUBLIC_PIPELINE_SHARE_ID_PREFIX)) return null;
  const externalId = id.slice(PUBLIC_PIPELINE_SHARE_ID_PREFIX.length);
  return isAddressableSharedPipelineRemoteId(externalId) ? externalId : null;
}

export interface PublicPipelineShareRevision {
  pipelineContentHash: string;
  distributionMode: PipelineDistributionMode;
  packageDigest?: string;
}

export function publicPipelineShareVersion(
  revision: PublicPipelineShareRevision,
): string {
  return [
    revision.distributionMode,
    revision.pipelineContentHash,
    ...(revision.packageDigest === undefined ? [] : [revision.packageDigest]),
  ].join(':');
}

export function parsePublicPipelineShareVersion(
  version: string,
): PublicPipelineShareRevision | null {
  const match = /^(package|definition_only):([a-f0-9]{64})(?::(.+))?$/.exec(
    version,
  );
  if (!match) return null;
  const distributionMode =
    match[1] === 'package' ? 'package' : 'definition_only';
  return {
    distributionMode,
    pipelineContentHash: match[2],
    ...(match[3] === undefined ? {} : { packageDigest: match[3] }),
  };
}
