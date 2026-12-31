import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  clearProjectPipelineShareLinksInDaemon,
  getProjectPipelineShareLinkInDaemon,
  setProjectPipelineShareLinkInDaemon,
} from '../lib/daemon-pipeline-project-route';

export {
  deleteStoredPipeline as deletePipeline,
  saveStoredPipeline as savePipeline,
} from '@canopy/execution-engine/pipelines/store';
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

/*
 * The project share-link catalog, `<data>/pipelines/.project-share-links.json`,
 * is written only by the core daemon (CAN-9910 S1, row
 * pipeline_project_share_links). These are its calls; none falls back to a
 * local read or write, so without the daemon they report the failure.
 */

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Persist the author-side cloud link for a read-only project definition. */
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

/**
 * Read the recorded author-side link for one project definition, without
 * reconciling the catalog (CAN-10127). A damaged catalog or an unreadable
 * root reads as no link; an unreachable daemon rejects.
 */
export async function readProjectPipelineRemoteMetadata(
  filePath: string,
  projectRootPath: string,
): Promise<ShareRemoteMetadata | undefined> {
  return getProjectPipelineShareLinkInDaemon(filePath, projectRootPath);
}

/** Clear every project definition linked to a deleted cloud share. */
export async function clearProjectPipelineRemoteMetadataByRemoteId(
  remoteId: string,
): Promise<IPCResult<number>> {
  try {
    return {
      success: true,
      data: await clearProjectPipelineShareLinksInDaemon(remoteId),
    };
  } catch (error) {
    return { success: false, error: errorText(error) };
  }
}
