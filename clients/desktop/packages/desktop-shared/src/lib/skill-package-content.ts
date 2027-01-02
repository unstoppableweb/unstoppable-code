import type {
  PipelinePackageManifestV1,
  PipelinePackageResource,
} from '@canopy/protocol/pipelines';

export function skillPackageHasContent(
  manifest: PipelinePackageManifestV1 | null | undefined,
): boolean {
  if (!manifest) return false;
  if (manifest.environmentRequirements.length > 0) return true;
  return manifest.resources.some(
    (resource) => !isBareSubjectSkill(resource, manifest.pipelineContentHash),
  );
}

function isBareSubjectSkill(
  resource: PipelinePackageResource,
  contentHash: string,
): boolean {
  return (
    resource.kind === 'standalone_skill' &&
    resource.dependencyResourceIds.length === 0 &&
    resource.trees.length > 0 &&
    resource.trees.every(
      (tree) =>
        tree.entries.length > 0 &&
        tree.entries.every(
          (entry) => entry.path === 'SKILL.md' && entry.sha256 === contentHash,
        ),
    )
  );
}
