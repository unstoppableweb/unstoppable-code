import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  canonicalizePipelinePackageManifest,
  isPipelinePackageDigest,
  isCapabilityPackageManifest,
  type PipelinePackageEnvironmentRequirement,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import {
  PIPELINE_PACKAGE_GRANTS,
  type PipelinePackageReadinessGetParams,
  type PipelinePackageReadinessGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { readPipelinePackageInstalls } from '../package-installs/read';

import { reviewPackageRequirements } from './review';
export { packageProbeAvailability, type PackageProbe } from './review';

export type PackageRequirementAvailability = {
  readonly status: 'available' | 'missing' | 'unknown';
  readonly detail?: string;
};

export interface PipelinePackageReadinessHost {
  readonly dataRoot: string;
  /** Reads the raw YAML text of a stored local user pipeline, or `null` if absent. */
  readonly readStoredPipelineText: (
    pipelineId: string,
  ) => Promise<string | null> | string | null;
  /** Verifies a cached package directory against its digest, returning its manifest or `null`. */
  readonly verifyCachedPackage?: (
    packageDigest: string,
  ) => Promise<PipelinePackageManifestV1 | null>;
  /** Probes one environment requirement on this host. */
  readonly probeRequirement: (
    requirement: PipelinePackageEnvironmentRequirement,
  ) => Promise<PackageRequirementAvailability>;
}

const PACKAGE_SENTINEL = '.pipeline-package-digest';

function hashPipelineYaml(rawPipeline: string): string {
  return createHash('sha256').update(rawPipeline).digest('hex');
}

function computeManifestDigest(manifest: PipelinePackageManifestV1): string {
  const digest = createHash('sha256')
    .update(canonicalizePipelinePackageManifest(manifest))
    .digest('base64url');
  return `pp:v1:${digest}`;
}

function isValidManifest(
  value: unknown,
  expectedDigest: string,
): value is PipelinePackageManifestV1 {
  if (!isPipelinePackageDigest(expectedDigest)) return false;
  if (!isCapabilityPackageManifest(value)) return false;
  return computeManifestDigest(value) === expectedDigest;
}

async function readRegularFileUtf8(filePath: string): Promise<string | null> {
  const info = await lstat(filePath);
  if (!info.isFile()) return null;
  return readFile(filePath, 'utf8');
}

async function readRegularFileBuffer(filePath: string): Promise<Buffer | null> {
  const info = await lstat(filePath);
  if (!info.isFile()) return null;
  return readFile(filePath);
}

/**
 * Read-only verification of a cached package directory under
 * `<dataRoot>/pipeline-packages/v1/packages/<digest-body>`. Never writes or
 * mutates the cache directory.
 */
export async function verifyCachedPipelinePackageReadOnly(
  dataRoot: string,
  digest: string,
): Promise<PipelinePackageManifestV1 | null> {
  if (!isPipelinePackageDigest(digest)) return null;
  const packagePath = join(
    dataRoot,
    'pipeline-packages',
    'v1',
    'packages',
    digest.slice('pp:v1:'.length),
  );
  try {
    const sentinel = await readRegularFileUtf8(
      join(packagePath, PACKAGE_SENTINEL),
    );
    if (sentinel !== digest) return null;
    const rawManifest = await readRegularFileUtf8(
      join(packagePath, 'manifest.json'),
    );
    if (rawManifest === null) return null;
    const parsed: unknown = JSON.parse(rawManifest);
    if (!isValidManifest(parsed, digest)) return null;
    const verifiedHashes = new Set<string>();
    for (const resource of parsed.resources) {
      for (const tree of resource.trees) {
        for (const entry of tree.entries) {
          if (!verifiedHashes.has(entry.sha256)) {
            const blob = await readRegularFileBuffer(
              join(packagePath, 'blobs', entry.sha256),
            );
            if (
              blob === null ||
              blob.byteLength !== entry.size ||
              createHash('sha256').update(blob).digest('hex') !== entry.sha256
            ) {
              return null;
            }
            verifiedHashes.add(entry.sha256);
          }
          const materialized = await readRegularFileBuffer(
            join(
              packagePath,
              'materialized',
              resource.id,
              tree.provider,
              tree.rootName,
              ...entry.path.split('/'),
            ),
          );
          if (
            materialized === null ||
            materialized.byteLength !== entry.size ||
            createHash('sha256').update(materialized).digest('hex') !==
              entry.sha256
          ) {
            return null;
          }
        }
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function manifestCarriesPipeline(
  manifest: PipelinePackageManifestV1,
  pipelineContentHash: string,
): boolean {
  return (
    manifest.pipelineContentHash === pipelineContentHash ||
    manifest.resources.some(
      (resource) =>
        resource.kind === 'automation_pipeline' &&
        resource.pipelineContentHash === pipelineContentHash,
    )
  );
}

/**
 * Computes readiness for a stored local pipeline's installed package.
 * Strictly read-only: if the stored pipeline YAML or cached manifest no longer
 * matches the install record, reports `{ status: 'ready', requirements: [], staleInstall: true }`
 * without mutating the main-owned install ledger.
 */
export async function evaluatePipelinePackageReadiness(
  host: PipelinePackageReadinessHost,
  pipelineId: string,
): Promise<PipelinePackageReadinessGetResult> {
  const installs = await readPipelinePackageInstalls(host.dataRoot);
  const install = installs.find(
    (record) => record.localPipelineId === pipelineId,
  );
  if (!install) {
    return { status: 'ready', requirements: [] };
  }
  const rawPipeline = await host.readStoredPipelineText(pipelineId);
  if (
    rawPipeline === null ||
    hashPipelineYaml(rawPipeline) !== install.pipelineContentHash
  ) {
    return { status: 'ready', requirements: [], staleInstall: true };
  }
  if (install.distributionMode === 'definition_only') {
    return {
      status: 'invalid',
      distributionMode: 'definition_only',
      requirements: [],
    };
  }
  const verify =
    host.verifyCachedPackage ??
    ((digest: string): Promise<PipelinePackageManifestV1 | null> =>
      verifyCachedPipelinePackageReadOnly(host.dataRoot, digest));
  const manifest = await verify(install.packageDigest);
  if (!manifest) {
    return {
      status: 'invalid',
      distributionMode: 'package',
      requirements: [],
    };
  }
  if (!manifestCarriesPipeline(manifest, install.pipelineContentHash)) {
    return { status: 'ready', requirements: [], staleInstall: true };
  }
  const resolved = await Promise.all(
    manifest.environmentRequirements.map(async (requirement) => ({
      ...requirement,
      ...(await host.probeRequirement(requirement)),
    })),
  );
  return {
    status: resolved.some(
      (requirement) => requirement.required && requirement.status === 'missing',
    )
      ? 'setup_required'
      : 'ready',
    distributionMode: 'package',
    requirements: resolved,
    ...(manifest.publisherNotes
      ? { publisherNotes: manifest.publisherNotes }
      : {}),
  };
}

export function createCorePipelinePackageReadinessHandlers(
  host: PipelinePackageReadinessHost,
): {
  'core.pipeline.package.readiness.review': typeof reviewPackageRequirements;
  'core.pipeline.package.readiness.get': (
    params: PipelinePackageReadinessGetParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageReadinessGetResult>;
} {
  return {
    'core.pipeline.package.readiness.review': reviewPackageRequirements,
    'core.pipeline.package.readiness.get': async (params, context) => {
      if (!context.caller.grants.includes(PIPELINE_PACKAGE_GRANTS.read)) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.pipeline.callerRefused',
          message: 'Pipeline package readiness requires package read grant.',
          retry: { kind: 'never' },
        });
      }
      return evaluatePipelinePackageReadiness(host, params.pipelineId);
    },
  };
}
