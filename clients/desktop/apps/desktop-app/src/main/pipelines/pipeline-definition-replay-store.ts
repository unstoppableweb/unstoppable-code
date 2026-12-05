import {
  createPipelineDefinitionReplayStore as createPortableReplayStore,
  type PipelineDefinitionReplaySidecar,
  type PipelineDefinitionReplayStore,
} from '@canopy/core-runtime/node/pipeline';
import { assertRowWritable } from '@canopy/core-runtime/node/pipeline/store';
import { dirname, join } from 'node:path';
import { getPipelineDefinitionReplaysFilePath } from '../lib/paths';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import {
  createPipelineDefinitionReplaySidecar,
  PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME,
} from './pipeline-replay-sidecar';

/**
 * The desktop's definition write receipts, through the portable store in
 * core-runtime (CAN-5092), main's durable store write, and the sealed
 * verification sidecar (CAN-8244 phase 01h2).
 */
export function createPipelineDefinitionReplayStore(
  filePath: () => string = getPipelineDefinitionReplaysFilePath,
  sidecar: PipelineDefinitionReplaySidecar = createPipelineDefinitionReplaySidecar(
    {
      filePath: () =>
        join(dirname(filePath()), PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME),
    },
  ),
): PipelineDefinitionReplayStore {
  return createPortableReplayStore({
    filePath,
    write: (file, contents) => writeStoreFileDurably(file, contents),
    assertWritable: () =>
      // The receipts file sits at the data root its owner record is under.
      assertRowWritable(
        dirname(filePath()),
        'pipeline_definition_replays',
        'electron_main',
      ),
    sidecar,
  });
}
