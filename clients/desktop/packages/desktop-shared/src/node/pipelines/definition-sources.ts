import type {
  PipelineDefinitionServiceOptions,
  PipelineDefinitionSourcePort,
} from '@canopy/core-runtime/node/pipeline';
import {
  createStoredPipelineDefinitionPort as createPortableStoredPipelineDefinitionPort,
  createStoredPipelineDefinitionWriter as createPortableStoredPipelineDefinitionWriter,
  type StoredPipelineDefinitionPortOptions,
  type StoredPipelineDefinitionWriter,
} from '@canopy/core-runtime/node/pipeline/store';
import { pipelineDefinitionStore } from '@canopy/execution-engine/pipelines/store';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';

export type { StoredPipelineDefinitionPortOptions };

/**
 * The bundled and user definitions of the local pipeline store. The port and
 * its writer live with the store in core-runtime (CAN-5092); this binds them
 * to this process's store.
 */
export function createStoredPipelineDefinitionPort(
  options: StoredPipelineDefinitionPortOptions = {},
): PipelineDefinitionSourcePort {
  return createPortableStoredPipelineDefinitionPort(
    pipelineDefinitionStore,
    options,
  );
}

/** Writes the user definitions of this process's local pipeline store. */
export function createStoredPipelineDefinitionWriter(
  options: StoredPipelineDefinitionPortOptions = {},
): StoredPipelineDefinitionWriter {
  return createPortableStoredPipelineDefinitionWriter(
    pipelineDefinitionStore,
    options,
  );
}

/** The local host's normalization inputs, such as its default shell. */
export function localPipelineNormalizeOptions(): ReturnType<
  NonNullable<PipelineDefinitionServiceOptions['normalizeOptions']>
> {
  return { defaultShell: getDefaultShellTypeForCurrentProcess() };
}
