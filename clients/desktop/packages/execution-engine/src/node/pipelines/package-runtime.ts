import * as path from 'node:path';
import type {
  PipelinePackageCapabilityOverlay,
  PipelinePackageExecutionSnapshot,
} from '../../types/pipeline';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import {
  capabilityPackageBindingKey,
  capabilityPackageStepBindingKey,
} from '@canopy/protocol/pipelines';
import { assertPipelinePackageMatchesYaml } from './package-contract';
import {
  copyVerifiedPipelinePackage,
  verifyCachedPipelinePackage,
} from './package-cache';

export function buildPipelinePackageOverlay(
  packageDigest: string,
  packagePath: string,
  manifest: PipelinePackageManifestV1,
): PipelinePackageCapabilityOverlay {
  return {
    packageDigest,
    resources: manifest.resources.flatMap((resource) =>
      resource.trees.map((tree) => ({
        ...(resource.installedItemRef
          ? { installedItemRef: resource.installedItemRef }
          : {}),
        virtualSourceId: `pipeline-package:${packageDigest}/${resource.id}`,
        resourceId: resource.id,
        provider: tree.provider,
        rootPath: path.join(
          packagePath,
          'materialized',
          resource.id,
          tree.provider,
          tree.rootName,
        ),
        kind: resource.kind,
        displayName: resource.displayName,
        invocationKeys: resource.invocationKeys,
      })),
    ),
  };
}

export async function snapshotPipelinePackageForExecution(input: {
  digest: string;
  rawPipeline: string;
  manifest: PipelinePackageManifestV1;
  cachedPackagePath: string;
  executionDirectory: string;
}): Promise<PipelinePackageExecutionSnapshot> {
  assertPipelinePackageMatchesYaml(input.manifest, input.rawPipeline);
  const destination = pipelinePackageSnapshotPath(input.executionDirectory);
  await copyVerifiedPipelinePackage({
    source: input.cachedPackagePath,
    destination,
    digest: input.digest,
    manifest: input.manifest,
  });
  return {
    digest: input.digest,
    pipelineContentHash: input.manifest.pipelineContentHash,
    cachedPackagePath: destination,
    bindings: input.manifest.bindings,
    capturedAt: new Date().toISOString(),
  };
}

export function pipelinePackageSnapshotPath(
  executionDirectory: string,
): string {
  return path.join(executionDirectory, 'pipeline-package');
}

async function verifiedSnapshotManifest(
  snapshot: PipelinePackageExecutionSnapshot,
): Promise<PipelinePackageManifestV1> {
  const manifest = await verifyCachedPipelinePackage(
    snapshot.cachedPackagePath,
    snapshot.digest,
  );
  if (
    !manifest ||
    manifest.pipelineContentHash !== snapshot.pipelineContentHash ||
    JSON.stringify(manifest.bindings) !== JSON.stringify(snapshot.bindings)
  ) {
    throw new Error('Pipeline package execution snapshot is invalid');
  }
  return manifest;
}

export async function loadPipelinePackageExecutionOverlay(
  snapshot: PipelinePackageExecutionSnapshot | undefined,
): Promise<PipelinePackageCapabilityOverlay | undefined> {
  if (!snapshot) return undefined;
  return buildPipelinePackageOverlay(
    snapshot.digest,
    snapshot.cachedPackagePath,
    await verifiedSnapshotManifest(snapshot),
  );
}

export async function copyPipelinePackageExecutionSnapshot(input: {
  snapshot: PipelinePackageExecutionSnapshot;
  executionDirectory: string;
}): Promise<PipelinePackageExecutionSnapshot> {
  const manifest = await verifiedSnapshotManifest(input.snapshot);
  const destination = pipelinePackageSnapshotPath(input.executionDirectory);
  await copyVerifiedPipelinePackage({
    source: input.snapshot.cachedPackagePath,
    destination,
    digest: input.snapshot.digest,
    manifest,
  });
  return {
    ...input.snapshot,
    cachedPackagePath: destination,
    capturedAt: new Date().toISOString(),
  };
}

export function filterPipelinePackageOverlayForStep(
  overlay: PipelinePackageCapabilityOverlay,
  bindings: PipelinePackageManifestV1['bindings'],
  jobId: string,
  stepId: string,
): PipelinePackageCapabilityOverlay | undefined {
  return filterPackageOverlayForBindingKey(
    overlay,
    bindings,
    capabilityPackageStepBindingKey(jobId, stepId),
  );
}

export function filterPackageOverlayForBindingKey(
  overlay: PipelinePackageCapabilityOverlay,
  bindings: PipelinePackageManifestV1['bindings'],
  bindingKey: string,
): PipelinePackageCapabilityOverlay | undefined {
  const resourceIds = new Set(
    bindings.find(
      (binding) => capabilityPackageBindingKey(binding) === bindingKey,
    )?.resourceIds ?? [],
  );
  const resources = overlay.resources.filter((resource) =>
    resourceIds.has(resource.resourceId),
  );
  return resources.length > 0
    ? { packageDigest: overlay.packageDigest, resources }
    : undefined;
}
