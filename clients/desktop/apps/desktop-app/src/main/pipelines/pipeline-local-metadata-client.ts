import { randomUUID } from 'node:crypto';
import {
  CORE_PIPELINE_DEFINITION_METADATA_PROJECTION_REVISION,
  type PipelineDefinitionMetadataPatch,
  type PipelineDefinitionMetadataReadParams,
  type PipelineDefinitionMetadataReadResult,
  type PipelineDefinitionMetadataUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  pipelineLocalMetadataCodec,
  type PipelineLocalMetadata,
} from './pipeline-local-metadata-store';
import { logMainProcessWarn } from '../lib/main-process-logging';

export async function queryUserPipelineMetadata(
  definitionIds?: readonly string[],
  projection?: PipelineDefinitionMetadataReadParams['projection'],
): Promise<PipelineDefinitionMetadataReadResult> {
  try {
    const { desktopDefinitionOwnerClient } =
      await import('../canopy-runtime/daemon-pipeline-definition-owner-client');
    const client = await desktopDefinitionOwnerClient();
    const revision =
      client.manifest?.schemaRevisions?.get(
        'core.pipeline.definition.metadata.read',
      ) ?? 1;
    return await client.query('core.pipeline.definition.metadata.read', {
      ...(definitionIds && { definitionIds: [...definitionIds] }),
      ...(projection &&
        revision >= CORE_PIPELINE_DEFINITION_METADATA_PROJECTION_REVISION && {
          projection,
        }),
    });
  } catch (error) {
    logMainProcessWarn('[pipeline-local-metadata] daemon read failed', {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return { readable: false, entries: {} };
  }
}

export type UserPipelineMetadataUpdate = Omit<
  PipelineDefinitionMetadataUpdateResult,
  'entry'
> & {
  readonly entry?: PipelineLocalMetadata;
};

export async function updateUserPipelineMetadata(
  definitionId: string,
  patches: readonly PipelineDefinitionMetadataPatch[],
  expectedRevision?: number,
): Promise<UserPipelineMetadataUpdate> {
  try {
    const { desktopDefinitionOwnerClient } =
      await import('../canopy-runtime/daemon-pipeline-definition-owner-client');
    const client = await desktopDefinitionOwnerClient();
    const result = await client.instruction(
      'core.pipeline.definition.metadata.update',
      {
        definitionId,
        ...(expectedRevision !== undefined && { expectedRevision }),
        patches: [...patches],
        _meta: { idempotencyKey: randomUUID() },
      },
    );
    return {
      outcome: result.outcome,
      ...(result.entry !== undefined && {
        entry: pipelineLocalMetadataCodec.normalizeEntry(result.entry),
      }),
    };
  } catch (error) {
    logMainProcessWarn('[pipeline-local-metadata] daemon write failed', {
      kinds: patches.map((patch) => patch.kind).join(','),
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return { outcome: 'write_failed' };
  }
}

export function metadataUpdateLanded(
  result: UserPipelineMetadataUpdate,
): boolean {
  return result.outcome === 'written' || result.outcome === 'unchanged';
}
