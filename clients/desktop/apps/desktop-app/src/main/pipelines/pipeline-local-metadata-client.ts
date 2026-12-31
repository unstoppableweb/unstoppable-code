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

/**
 * Owner-only, like the update below. An unavailable session cannot establish
 * that a definition is unowned. Never fall back to main's copy of the file.
 */
export async function queryUserPipelineMetadata(
  definitionIds?: readonly string[],
  projection?: PipelineDefinitionMetadataReadParams['projection'],
): Promise<PipelineDefinitionMetadataReadResult> {
  try {
    const { desktopDefinitionOwnerClient } =
      await import('../canopy-runtime/daemon-pipeline-definition-owner-client');
    const client = await desktopDefinitionOwnerClient();
    // Revision 1 rejects unknown fields. It still serves the original
    // complete entries over this same owner session during a handoff.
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
  /** The entry as the daemon read it back; absent when it couldn't. */
  readonly entry?: PipelineLocalMetadata;
};

/**
 * Sends a user definition's metadata patches to the daemon, its writer
 * (CAN-9910 O3a), over main's owner session. Nothing is written in main and
 * nothing falls back: a daemon that can't take the write leaves the entry as
 * it was, and the failure is logged and answered `write_failed`.
 */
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
    // Main's codec drops what it doesn't trust, as its reads do.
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

/** Whether the daemon stored the patches, or they changed nothing. */
export function metadataUpdateLanded(
  result: UserPipelineMetadataUpdate,
): boolean {
  return result.outcome === 'written' || result.outcome === 'unchanged';
}
