import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  createPipelineLocalMetadataStore,
  type PipelineLocalMetadataStore,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  createDaemonPipelineLocalMetadataEnvironment,
  DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
} from '@canopy/core-runtime/node/pipeline/store/daemon';

/**
 * The pipeline local metadata file over the daemon's data root (CAN-9910
 * O3a), every entry kept as stored.
 */
export function createDaemonPipelineLocalMetadataStore(
  dataRoot: string,
): PipelineLocalMetadataStore<Record<string, unknown>> {
  return createPipelineLocalMetadataStore(
    createDaemonPipelineLocalMetadataEnvironment({
      dataRoot,
      flushDirectorySync,
    }),
    DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
  );
}
