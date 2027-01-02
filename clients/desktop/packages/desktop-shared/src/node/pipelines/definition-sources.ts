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

export function createStoredPipelineDefinitionPort(
  options: StoredPipelineDefinitionPortOptions = {},
): PipelineDefinitionSourcePort {
  return createPortableStoredPipelineDefinitionPort(
    pipelineDefinitionStore,
    options,
  );
}

export function createStoredPipelineDefinitionWriter(
  options: StoredPipelineDefinitionPortOptions = {},
): StoredPipelineDefinitionWriter {
  return createPortableStoredPipelineDefinitionWriter(
    pipelineDefinitionStore,
    options,
  );
}

export function localPipelineNormalizeOptions(): ReturnType<
  NonNullable<PipelineDefinitionServiceOptions['normalizeOptions']>
> {
  return { defaultShell: getDefaultShellTypeForCurrentProcess() };
}
