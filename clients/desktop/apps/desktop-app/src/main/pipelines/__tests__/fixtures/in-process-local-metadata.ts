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

/** The daemon service over the test's data root for goldens without a daemon. */
function service(): ReturnType<typeof createPipelineLocalMetadataService> {
  const store = createPipelineLocalMetadataStore(
    createDaemonPipelineLocalMetadataEnvironment({
      dataRoot: getDataDir(),
      flushDirectorySync,
    }),
    DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
  );
  return createPipelineLocalMetadataService({
    store,
    codec: DAEMON_PIPELINE_LOCAL_METADATA_CODEC,
    fence: createPipelineLocalMetadataFence({
      withStoredPipelineDefinitionLock,
      readStoredPipelineIndexStatus,
      inspectStoredPipelineDocument,
    }),
  });
}

export const inProcessUserPipelineMetadataRead: typeof Client.queryUserPipelineMetadata =
  (definitionIds, projection) =>
    Promise.resolve(service().read(definitionIds, projection));

export const inProcessUserPipelineMetadataUpdate: typeof Client.updateUserPipelineMetadata =
  (definitionId, patches, expectedRevision) => {
    const result = service().update({
      definitionId,
      expectedRevision,
      patches: [...patches],
    });
    return Promise.resolve({
      outcome: result.outcome,
      ...(result.entry !== undefined && {
        entry: pipelineLocalMetadataCodec.normalizeEntry(result.entry),
      }),
    });
  };
