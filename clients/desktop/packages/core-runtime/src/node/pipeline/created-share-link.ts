import {
  isUnknownKeyedWriteOutcome,
  type PipelineDefinitionRemoteLink,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

/** Compensate a refused link only. A lost answer may already point at the share. */
export async function saveCreatedPipelineLink(
  remote: PipelineDefinitionRemoteLink,
  save: (remote: PipelineDefinitionRemoteLink) => Promise<unknown>,
  discard: (id: string) => Promise<unknown>,
): Promise<void> {
  try {
    await save(remote);
  } catch (error) {
    const refused =
      error instanceof CanopyOperationError &&
      error.payload.kind !== 'cancelled' &&
      !isUnknownKeyedWriteOutcome(error.payload);
    let message = refused
      ? error.payload.message
      : 'The workflow share link may have been saved.';
    if (refused) {
      try {
        await discard(remote.remoteId);
      } catch (cleanup) {
        const reason =
          cleanup instanceof Error ? cleanup.message : 'Unknown error';
        message += ` The new share ${remote.remoteId} could not be removed: ${reason}`;
      }
    }
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.pipeline.shared.failed',
      message,
      details: { linkFailure: true },
      retry: { kind: 'never' },
    });
  }
}
