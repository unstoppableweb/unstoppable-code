import type {
  BoundedProjectPipelineDiscovery,
  BoundedProjectPipelineDocument,
  DiscoverProjectPipelinesLimits,
} from '@canopy/execution-engine/node/pipelines/project-discovery';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelineProjectDiscoverResult } from '@canopy/protocol/canopy-core';
import { discoverProjectPipelinesInDaemon } from '../lib/daemon-pipeline-project-route';

/*
 * Project workflow discovery for Electron main (CAN-9910 S1). The scans that
 * only read run here from the shared execution-engine module. The three
 * discoveries below also reconcile the project share-link catalog, which
 * only the core daemon writes, so they run there over
 * `core.pipeline.project.discover`: without the daemon they reject, and main
 * never scans and reconciles on its own.
 */

export {
  getCreatedAt,
  getProjectPipelineId,
  loadProjectPipelineFromDisk,
  loadProjectPipelineWithinBounds,
  PROJECT_PIPELINE_FILE_LIMITS,
  ProjectPipelineFileRefusal,
  readProjectPipelinesWithinBounds,
  readProjectPipelineWithinBounds,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  validateProjectCheckoutRoot,
} from '@canopy/execution-engine/node/pipelines/project-discovery';
export type {
  BoundedProjectPipelineDiscovery,
  BoundedProjectPipelineDocument,
  DiscoverProjectPipelinesLimits,
  ProjectPipelineFileLimits,
  ProjectPipelineFileRefusalReason,
} from '@canopy/execution-engine/node/pipelines/project-discovery';

function rows(result: PipelineProjectDiscoverResult): PipelineInfo[] {
  // The daemon lists the rows its own discovery built (`PipelineInfo`, source
  // `project`); the wire checks their identity fields and keeps the rest.
  return result.pipelines as unknown as PipelineInfo[];
}

/** Unbounded, user-initiated discovery for the live paths. */
export async function discoverProjectPipelines(
  cwd: string,
): Promise<PipelineInfo[]> {
  return rows(await discoverProjectPipelinesInDaemon({ cwd }));
}

/**
 * Bounded discovery for unattended scans; see
 * {@link DiscoverProjectPipelinesLimits} and
 * {@link BoundedProjectPipelineDiscovery.truncated}.
 */
export async function discoverProjectPipelinesBounded(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
): Promise<BoundedProjectPipelineDiscovery> {
  const result = await discoverProjectPipelinesInDaemon({ cwd, limits });
  return { pipelines: rows(result), truncated: result.truncated };
}

/**
 * {@link discoverProjectPipelinesBounded}, also returning each listed
 * pipeline's document keyed by its `filePath`, so a caller summarizing the
 * list uses the one read discovery bounded and contained instead of reading
 * the file again (CAN-9395). The map belongs to this call only.
 */
export async function discoverProjectPipelinesBoundedWithDocuments(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
): Promise<
  BoundedProjectPipelineDiscovery & {
    documents: ReadonlyMap<string, BoundedProjectPipelineDocument>;
  }
> {
  const result = await discoverProjectPipelinesInDaemon({
    cwd,
    limits,
    withDocuments: true,
  });
  const documents = new Map<string, BoundedProjectPipelineDocument>();
  for (const document of result.documents ?? []) {
    documents.set(document.filePath, {
      pipeline: document.pipeline as unknown as Pipeline,
      serializedBytes: document.serializedBytes,
    });
  }
  return { pipelines: rows(result), truncated: result.truncated, documents };
}
