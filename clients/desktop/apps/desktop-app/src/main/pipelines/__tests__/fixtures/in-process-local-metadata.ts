import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  createPipelineLocalMetadataFence,
  createPipelineLocalMetadataService,
} from '@canopy/core-runtime/node/pipeline/daemon';
import { createPipelineLocalMetadataStore } from '@canopy/core-runtime/node/pipeline/store';
import {
  createDaemonPipelineLocalMetadataEnvironment,
  DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import {
  inspectStoredPipelineDocument,
  readStoredPipelineIndexStatus,
  withStoredPipelineDefinitionLock,
} from '@canopy/execution-engine/pipelines/store';
import { getDataDir } from '../../../lib/paths';
import type * as Client from '../../pipeline-local-metadata-client';
import { pipelineLocalMetadataCodec } from '../../pipeline-local-metadata-store';

/**
 * The daemon's `core.pipeline.definition.metadata.update`, run in process
 * over the test's data root (CAN-9910 O3a), for goldens that host no daemon:
 * the same service and fence, so main's standalone writes land as the
 * daemon writes them. Synchronous under its promise, as main's writes were.
 */
export const inProcessUserPipelineMetadataUpdate: typeof Client.updateUserPipelineMetadata =
  (definitionId, patches, expectedRevision) => {
    const store = createPipelineLocalMetadataStore(
      createDaemonPipelineLocalMetadataEnvironment({
        dataRoot: getDataDir(),
        flushDirectorySync,
      }),
      DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
    );
    const result = createPipelineLocalMetadataService({
      store,
      codec: DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
      fence: createPipelineLocalMetadataFence({
        withStoredPipelineDefinitionLock,
        readStoredPipelineIndexStatus,
        inspectStoredPipelineDocument,
      }),
    }).update({ definitionId, expectedRevision, patches: [...patches] });
    return Promise.resolve({
      outcome: result.outcome,
      ...(result.entry !== undefined && {
        entry: pipelineLocalMetadataCodec.normalizeEntry(result.entry),
      }),
    });
  };
