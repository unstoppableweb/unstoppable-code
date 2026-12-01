import {
  PIPELINE_PACKAGE_VERSION,
  countCapabilityPackageDistinctFiles,
  groupCapabilityPackageProviderTwins,
  isCapabilityPackageSubjectBinding,
  listCapabilityPackageExecutablePaths,
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
  type PipelinePackageSummary,
} from '@canopy/protocol/pipelines';

interface PipelinePackageSummaryLink {
  package: { digest: string; manifest: unknown };
}

function isValidPipelinePackageManifest(
  value: unknown,
): value is PipelinePackageManifestV1 {
  return validatePipelinePackageManifest(value).ok;
}

export function toPipelinePackageSummary(
  link: PipelinePackageSummaryLink | null | undefined,
): PipelinePackageSummary | undefined {
  if (!link || !isValidPipelinePackageManifest(link.package.manifest)) {
    return undefined;
  }
  return summarizePipelinePackage(link.package.digest, link.package.manifest);
}

/**
 * Pure manifest -> reviewable-summary projection for self-contained pipeline
 * packages. Kept in its own module (rather than in `pipeline-package-service`)
 * because `pipeline-api` needs it while staying free of the Prisma client:
 * importing the service pulls `@/lib/prisma` in at module scope.
 */
export function summarizePipelinePackage(
  digest: string,
  manifest: PipelinePackageManifestV1,
): PipelinePackageSummary {
  const affectedSteps = new Map<
    string,
    Array<{ jobId: string; stepId: string }>
  >();
  for (const binding of manifest.bindings) {
    // A whole-share binding has no step to attribute: its resources belong to
    // the subject itself, so the summary lists them with no location.
    if (isCapabilityPackageSubjectBinding(binding)) continue;
    for (const resourceId of binding.resourceIds) {
      const steps = affectedSteps.get(resourceId) ?? [];
      steps.push({ jobId: binding.jobId, stepId: binding.stepId });
      affectedSteps.set(resourceId, steps);
    }
  }
  // A skill packaged for both providers is one item to a reader, so twins
  // share a row, named by their Claude invocation, with each file counted once.
  const groups = groupCapabilityPackageProviderTwins(manifest.resources);
  const resources = groups.flatMap((group) => {
    const [lead] = group;
    if (!lead) return [];
    const counts = countCapabilityPackageDistinctFiles(group);
    const executableFiles = Array.from(
      new Set(group.flatMap(listCapabilityPackageExecutablePaths)),
    ).sort();
    const steps = new Map(
      group
        .flatMap((resource) => affectedSteps.get(resource.id) ?? [])
        .map((step) => [`${step.jobId}\0${step.stepId}`, step]),
    );
    return [
      {
        id: lead.id,
        displayName: lead.displayName,
        kind: lead.kind,
        sourceLabel: lead.sourceLabel,
        fileCount: counts.files,
        totalBytes: counts.bytes,
        affectedSteps: Array.from(steps.values()),
        ...(executableFiles.length > 0 ? { executableFiles } : {}),
      },
    ];
  });
  const totals = countCapabilityPackageDistinctFiles(manifest.resources);
  return {
    digest,
    version: PIPELINE_PACKAGE_VERSION,
    resources,
    environmentRequirements: manifest.environmentRequirements,
    ...(manifest.publisherNotes
      ? { publisherNotes: manifest.publisherNotes }
      : {}),
    totalFiles: totals.files,
    totalBytes: totals.bytes,
  };
}
