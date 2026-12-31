import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import { rawPipelineDeclaresLocalOnlyTrigger } from '@canopy/pipeline-interop/portability';
import type { Prisma } from '../../../generated/client';

const PIPELINE_RESOURCE_KINDS: ReadonlySet<
  PipelinePackageManifestV1['resources'][number]['kind']
> = new Set(['child_pipeline', 'automation_pipeline']);

export const CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE =
  "A workflow in this package has a Workflow trigger, which curated workflows can't publish yet.";

export async function packageDeclaresWorkflowTrigger(
  tx: Prisma.TransactionClient,
  manifest: PipelinePackageManifestV1,
): Promise<boolean> {
  const hashes = new Set(
    manifest.resources
      .filter((resource) => PIPELINE_RESOURCE_KINDS.has(resource.kind))
      .flatMap((resource) => resource.trees)
      .flatMap((tree) => tree.entries.map((entry) => entry.sha256)),
  );
  if (hashes.size === 0) return false;
  const blobs = await tx.capabilityBlob.findMany({
    where: { sha256: { in: [...hashes] } },
    select: { sha256: true, content: true },
  });
  if (blobs.length !== hashes.size) return true;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  return blobs.some((blob) => {
    try {
      return rawPipelineDeclaresLocalOnlyTrigger(decoder.decode(blob.content));
    } catch {
      return true;
    }
  });
}
