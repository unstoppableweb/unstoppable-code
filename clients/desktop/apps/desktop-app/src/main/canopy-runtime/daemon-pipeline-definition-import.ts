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

/*
 * `core.pipeline.definition.import` over Electron main's daemon owner
 * connection (CAN-7523). Owner proof alone grants the import: a deliberate,
 * approved exception to the rule that owner proof does not establish trust,
 * until E1 (CAN-4729) designates trusted connections and this grant moves to
 * that designation. Sent only over Electron main's owner connection; Portal and
 * remote installs go through main.
 *
 * Unselected: no production caller uses it until the definitions move to the
 * daemon. A refusal is never applied in Electron main instead.
 */

/**
 * The one call the import makes on the owner session: what
 * `ElectronDaemonOwnerClient` carries and the leased peer client cannot.
 */
export interface DaemonPipelineOwnerImportClient {
  instruction(
    name: 'core.pipeline.definition.import',
    params: PipelineDefinitionImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<PipelineDefinitionImportResult>;
  /** What the owner session's handshake said it serves. */
  readonly manifest?: Pick<CanopyEffectiveManifest, 'has' | 'schemaRevisions'>;
  /** The owner session's signal, aborted once it closes. */
  readonly signal?: AbortSignal;
}

export interface DaemonPipelineDefinitionImportOptions {
  /** The owner session's client; read at each call. */
  readonly ownerClient: () => Promise<DaemonPipelineOwnerImportClient>;
}

/**
 * Marks a write's failure as raised before its instruction went out
 * (CAN-9910), so the dispatcher reports it as not sent rather than unknown.
 * Read by `isDefinitionNotSent` in pipeline-definition-dispatch.ts through
 * the same registered symbol, which keeps the modules' imports as they are.
 * A value that can't carry the mark stays unmarked, so it reads as before.
 */
export function markDefinitionNotSent(error: unknown): unknown {
  if (
    (typeof error === 'object' && error !== null) ||
    typeof error === 'function'
  )
    try {
      Object.defineProperty(error, Symbol.for('canopy.definition.notSent'), {
        value: true,
      });
    } catch {
      // A frozen error keeps reading as possibly sent.
    }
  return error;
}

/**
 * Keep the local dispatch callback out of the client options. A write on a
 * session that has closed is refused here, before it is marked dispatched:
 * the Electron session fence would refuse it with nothing forwarded
 * (electron-daemon-connection.ts), so it reads as not sent (CAN-9910).
 */
export function definitionSendOptions(
  options?: DefinitionInstructionOptions,
  session?: { readonly signal?: AbortSignal },
): CanopyClientInstructionOptions | undefined {
  if (!options) return undefined;
  const { markDispatched, ...clientOptions } = options;
  try {
    options.signal?.throwIfAborted();
    if (session?.signal?.aborted) throw sessionClosed(session.signal);
  } catch (error) {
    throw markDefinitionNotSent(error);
  }
  markDispatched?.();
  return clientOptions;
}

/**
 * The answer on a closed session: its reason, or the fence's cancel. A close
 * reason asking for the same request is answered keyed, as the client's own
 * instruction answers it (`forDefinition`, packages/core-client/src/client.ts):
 * every write sent here is keyed, so its delivery resends it under its key on
 * the next session rather than stopping (CAN-9910).
 */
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
  /**
   * The import's schema revision the owner session advertises (CAN-7524):
   * 0 where the session does not serve the import, 1 where it lists no
   * revision. The import is owner-only, so only the owner session's
   * handshake can say whether the daemon takes a prepared one.
   */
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
    // Nothing was sent: the same key is safe once a session opens, and
    // retrying cannot make this app the owner.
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
