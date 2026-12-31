import {
  type DiscoverProjectPipelinesOptions,
  discoverProjectPipelineFiles as discoverWithHost,
  loadProjectPipelineWithinBounds as loadWithHost,
  readProjectPipelinesWithinBounds as readAllWithHost,
  readProjectPipelineWithinBounds as readOneWithHost,
  type DiscoverProjectPipelinesLimits,
  type DiscoveryValidation,
  type ProjectPipelineDiscovery,
  type ProjectPipelineDiscoveryHost,
  type ProjectPipelineFileLimits,
  type BoundedProjectPipelineDiscovery,
} from '@canopy/core-runtime/node/pipeline/project/discovery';
import type { Pipeline } from '@canopy/pipeline-interop/document';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import { getProjectPipelinesDirCandidates } from '../../pipelines/config-paths';
import { getDefaultShellTypeForCurrentProcess } from './default-shell';

/*
 * Project workflow discovery bound to this build's brand folders and host
 * shell, for Electron main and the CLI (CAN-9910 S1). The scans here only
 * read; the discoveries that also reconcile the project share-link catalog
 * run in the core daemon (`core.pipeline.project.discover`).
 */

export {
  getCreatedAt,
  getProjectPipelineId,
  loadProjectPipelineFromDisk,
  PROJECT_PIPELINE_FILE_LIMITS,
  ProjectPipelineFileRefusal,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  validateProjectCheckoutRoot,
} from '@canopy/core-runtime/node/pipeline/project/discovery';
export type {
  BoundedProjectPipelineDiscovery,
  BoundedProjectPipelineDocument,
  DiscoverProjectPipelinesLimits,
  DiscoverProjectPipelinesOptions,
  DiscoveryValidation,
  ProjectPipelineDiscovery,
  ProjectPipelineFileLimits,
  ProjectPipelineFileRefusalReason,
} from '@canopy/core-runtime/node/pipeline/project/discovery';

export const PROJECT_PIPELINE_DISCOVERY_HOST: ProjectPipelineDiscoveryHost = {
  projectPipelinesDirCandidates: getProjectPipelinesDirCandidates,
  defaultShell: getDefaultShellTypeForCurrentProcess,
};

/** One read-only scan; see the core-runtime module. */
export function discoverProjectPipelineFiles(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits | undefined,
  validation?: DiscoveryValidation,
  captureBoundedDocument?: (
    info: PipelineInfo,
    pipeline: Pipeline,
    serializedBytes: number,
  ) => void,
): Promise<ProjectPipelineDiscovery> {
  return discoverWithHost(
    PROJECT_PIPELINE_DISCOVERY_HOST,
    cwd,
    limits,
    validation,
    captureBoundedDocument,
  );
}

export function readProjectPipelinesWithinBounds(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
  validation?: DiscoveryValidation,
  options?: DiscoverProjectPipelinesOptions,
): Promise<BoundedProjectPipelineDiscovery> {
  return readAllWithHost(
    PROJECT_PIPELINE_DISCOVERY_HOST,
    cwd,
    limits,
    validation,
    options,
  );
}

export function readProjectPipelineWithinBounds(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
  matches: (info: Pick<PipelineInfo, 'id' | 'filename'>) => boolean,
): Promise<{ pipeline?: Pipeline; truncated: boolean; ambiguous: boolean }> {
  return readOneWithHost(PROJECT_PIPELINE_DISCOVERY_HOST, cwd, limits, matches);
}

export function loadProjectPipelineWithinBounds(
  cwd: string,
  filePath: string,
  limits?: ProjectPipelineFileLimits,
  options?: DiscoverProjectPipelinesOptions,
): Promise<Pipeline> {
  return loadWithHost(
    PROJECT_PIPELINE_DISCOVERY_HOST,
    cwd,
    filePath,
    limits,
    options,
  );
}
