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

export {
  getCreatedAt,
  getProjectPipelineId,
  loadProjectPipelineFromDisk,
  loadProjectPipelineWithinBounds,
  ProjectPipelineFileRefusal,
  readProjectPipelinesWithinBounds,
  readProjectPipelineWithinBounds,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  validateProjectCheckoutRoot,
} from '@canopy/execution-engine/node/pipelines/project-discovery';
export type { DiscoverProjectPipelinesLimits } from '@canopy/execution-engine/node/pipelines/project-discovery';

function rows(result: PipelineProjectDiscoverResult): PipelineInfo[] {
  return result.pipelines as unknown as PipelineInfo[];
}

export async function discoverProjectPipelines(
  cwd: string,
): Promise<PipelineInfo[]> {
  return rows(await discoverProjectPipelinesInDaemon({ cwd }));
}

export async function discoverProjectPipelinesBounded(
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
): Promise<BoundedProjectPipelineDiscovery> {
  const result = await discoverProjectPipelinesInDaemon({ cwd, limits });
  return { pipelines: rows(result), truncated: result.truncated };
}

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
