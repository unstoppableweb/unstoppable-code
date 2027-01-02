import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  getProjectPipelineShareLinkInDaemon,
  setProjectPipelineShareLinkInDaemon,
} from '../lib/daemon-pipeline-project-route';

export {
  getStoredPipeline as getPipeline,
  getStoredPipelineBySource,
  getStoredPipelinePath as getPipelinePath,
  getStoredPipelineText as getPipelineText,
  listStoredPipelines as listPipelines,
  readStoredPipelineRevision,
  withStoredPipelineIndexSnapshot,
} from '@canopy/execution-engine/pipelines/store-read';

export { listPipelineCapabilityData } from './pipeline-capability-data';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function writeProjectPipelineRemoteMetadata(
  filePath: string,
  remote: ShareRemoteMetadata,
): Promise<IPCResult> {
  try {
    await setProjectPipelineShareLinkInDaemon(filePath, { ...remote });
    return { success: true };
  } catch (error) {
    return { success: false, error: errorText(error) };
  }
}

export async function readProjectPipelineRemoteMetadata(
  filePath: string,
  projectRootPath: string,
): Promise<ShareRemoteMetadata | undefined> {
  return getProjectPipelineShareLinkInDaemon(filePath, projectRootPath);
}
