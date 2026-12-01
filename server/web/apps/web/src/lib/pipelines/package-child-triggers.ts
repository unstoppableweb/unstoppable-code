import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import { rawPipelineDeclaresLocalOnlyTrigger } from '@canopy/pipeline-interop/portability';
import type { Prisma } from '../../../generated/client';

/** Package resources whose files are workflows a curated entry would run. */
const PIPELINE_RESOURCE_KINDS: ReadonlySet<
  PipelinePackageManifestV1['resources'][number]['kind']
> = new Set(['child_pipeline', 'automation_pipeline']);

/** Why a curated publication refuses a package (CAN-5782). */
export const CURATED_PACKAGE_WORKFLOW_TRIGGER_MESSAGE =
  "A workflow in this package has a Workflow trigger, which curated workflows can't publish yet.";

/**
 * Whether any workflow a package carries (a child pipeline or an
 * automation's pipeline), or an inline child inside one, declares the
 * `workflow` trigger. Shares accept one; curated publication still refuses
 * it, because desktops before v1.20.0 reject the whole curated catalog when
 * one entry has a trigger they don't know (CAN-5782 deferred item 1).
 *
 * Every file of such a resource is checked: a file that isn't a workflow
 * doesn't parse as one and reads as false, and a stray match only
 * over-refuses. A file whose content is missing fails closed.
 */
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
    // A malformed member fails closed instead of escaping as a 500.
    try {
      return rawPipelineDeclaresLocalOnlyTrigger(decoder.decode(blob.content));
    } catch {
      return true;
    }
  });
}
