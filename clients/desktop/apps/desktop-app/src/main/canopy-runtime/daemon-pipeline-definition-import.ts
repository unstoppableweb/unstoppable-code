import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
  type CanopyEffectiveManifest,
} from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  PipelineDefinitionImportParams,
  PipelineDefinitionImportResult,
  PipelineDefinitionQueryErrorCode,
} from '@canopy/protocol/canopy-core';
import type { DefinitionInstructionOptions } from './pipeline-definition-dispatch';
import { isDaemonOwnerUnavailable } from './electron-daemon-owner';

export interface DaemonPipelineOwnerImportClient {
  instruction(
    name: 'core.pipeline.definition.import',
    params: PipelineDefinitionImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionImportResult>;
  readonly manifest?: Pick<CanopyEffectiveManifest, 'has' | 'schemaRevisions'>;
  readonly signal?: AbortSignal;
}

export interface DaemonPipelineDefinitionImportOptions {
  readonly ownerClient: () => Promise<DaemonPipelineOwnerImportClient>;
}

export function markDefinitionNotSent(error: unknown): unknown {
  if (
    (typeof error === 'object' && error !== null) ||
    typeof error === 'function'
  )
    try {
      Object.defineProperty(error, Symbol.for('canopy.definition.notSent'), {
        value: true,
      });
    } catch {}
  return error;
}

export function definitionSendOptions(
  options?: DefinitionInstructionOptions,
  session?: { readonly signal?: AbortSignal },
): CanopyClientInstructionOptions | undefined {
  if (!options) return undefined;
  const { markDispatched, assertCanSend, ...clientOptions } = options;
  try {
    options.signal?.throwIfAborted();
    if (session?.signal?.aborted) throw sessionClosed(session.signal);
    if (assertCanSend) assertDefinitionMaySend(assertCanSend);
  } catch (error) {
    throw markDefinitionNotSent(error);
  }
  markDispatched?.();
  return clientOptions;
}

function assertDefinitionMaySend(assertCanSend: () => void): void {
  try {
    assertCanSend();
  } catch (error) {
    throw new CanopyClientError({
      kind: 'permission_denied',
      message: error instanceof Error ? error.message : String(error),
      retry: { kind: 'never' },
    });
  }
}

function sessionClosed(signal: AbortSignal): CanopyClientError {
  const reason: unknown = signal.reason;
  if (!(reason instanceof CanopyClientError))
    return new CanopyClientError({
      kind: 'cancelled',
      message: 'Desktop connection owner is closed.',
      retry: { kind: 'never' },
    });
  const { retry } = reason.payload;
  if (retry.kind !== 'same_request') return reason;
  return new CanopyClientError({
    ...reason.payload,
    retry: { ...retry, kind: 'same_idempotency_key' },
  });
}

export interface DaemonPipelineDefinitionImport {
  import(
    params: PipelineDefinitionImportParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionImportResult>;
  importRevision(): Promise<number>;
}

function ownerUnavailable(notOwner: boolean): CanopyOperationError {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: notOwner
      ? "This app is not the background service's owner."
      : 'No background service owner session is open.',
    retry: notOwner ? { kind: 'never' } : { kind: 'same_idempotency_key' },
  });
}

const IMPORT = 'core.pipeline.definition.import';

export function createDaemonPipelineDefinitionImport(
  options: DaemonPipelineDefinitionImportOptions,
): DaemonPipelineDefinitionImport {
  const ownerClient = async (): Promise<DaemonPipelineOwnerImportClient> => {
    try {
      return await options.ownerClient();
    } catch (error) {
      throw ownerUnavailable(isDaemonOwnerUnavailable(error));
    }
  };
  return {
    importRevision: async () => {
      const { manifest } = await ownerClient();
      if (!manifest?.has('operations', IMPORT)) return 0;
      return manifest.schemaRevisions?.get(IMPORT) ?? 1;
    },
    import: async (params, callOptions = {}) => {
      const client = await ownerClient().catch((error: unknown) => {
        throw markDefinitionNotSent(error);
      });
      return client.instruction(
        'core.pipeline.definition.import',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
  };
}
