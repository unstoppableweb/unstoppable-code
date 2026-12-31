import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { CanopyClientQueryOptions } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  DAEMON_PIPELINE_DEFINITION_PLATFORMS,
  isDaemonPipelineDefinitionOwner,
} from '@canopy/core-runtime/node/pipeline';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION,
  CORE_PIPELINE_DEFINITION_PREPARED_IMPORT_REVISION,
  CORE_PIPELINE_DEFINITION_UNLISTED_DELETE_REVISION,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinitionGetParams,
  type PipelineDefinitionGetResult,
  type PipelineDefinitionListParams,
  type PipelineDefinitionListResult,
  type PipelineDefinitionQueryErrorCode,
  type PipelineDefinitionReceiptGetParams,
  type PipelineDefinitionReceiptGetResult,
  type PipelineDefinitionReceiptRecordRecoveredParams,
  type PipelineDefinitionReceiptRecordRecoveredResult,
  type PipelineDefinitionReceiptUnpinParams,
  type PipelineDefinitionReceiptUnpinResult,
  type PipelineDefinitionValidateParams,
  type PipelineDefinitionValidateResult,
} from '@canopy/protocol/canopy-core';
import { ensureDaemonPipelineOwnerSettlement } from '../pipelines/daemon-pipeline-owner';
import {
  createDaemonPipelineDefinitionImport,
  definitionSendOptions,
  markDefinitionNotSent,
} from './daemon-pipeline-definition-import';
import {
  DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
  DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
} from './daemon-owner-identity';
import { recordDaemonRoute } from './daemon-route-telemetry';
import {
  getElectronDaemonConnections,
  readPublishedElectronDaemon,
  waitForElectronDaemonRelease,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  daemonOwnerLifetime,
  withDaemonOwnerLeaseReleased,
  getDaemonPipelineOwnerClient,
  isDaemonOwnerUnavailable,
  isDaemonPipelineOwnerPossible,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';
import {
  DAEMON_DEFINITION_CAPABLE_WAIT_MS,
  setPipelineDefinitionRouteProvider,
  type DefinitionInstructionOptions,
  type PipelineDefinitionWriteOperation,
  type PipelineDefinitionWriteRoute,
} from './pipeline-definition-dispatch';

/*
 * `core.pipeline.definition.*` over a daemon session (CAN-9910, CAN-5092 S1b,
 * CAN-7524). On macOS, Linux and Windows, reads and writes run on a leased
 * interface session, and import and the receipt ops run over the owner session
 * (Windows spawns hold the owner credential since CAN-5771 D19). A daemon
 * failure is a typed error; no call falls back in-process.
 *
 * The simple route (createDaemonPipelineDefinitionRoute) connects and fires
 * without checking which daemon revision is running: that is intentional for
 * the transition period where the daemon is the new writer but writes are not
 * yet gated on its version. The gated route (createGatedDaemonPipelineDefinitionRoute)
 * adds capable() version checks for the W5 ownership flip.
 */

export { DAEMON_PIPELINE_DEFINITION_PLATFORMS };

type DefinitionClient = Pick<ElectronDaemonClient, 'query' | 'instruction'> &
  Partial<Pick<ElectronDaemonClient, 'signal'>>;
type OwnerClient = Pick<ElectronDaemonOwnerClient, 'query' | 'instruction'> &
  Partial<Pick<ElectronDaemonOwnerClient, 'signal' | 'manifest'>>;
type ReceiptOwnerClient = OwnerClient &
  Pick<ElectronDaemonOwnerClient, 'manifest'>;

export interface DaemonPipelineDefinitionRouteOptions {
  /** An established interface session's client (or async getter), or null; read at each call. */
  readonly client: () =>
    | DefinitionClient
    | null
    | Promise<DefinitionClient | null>;
  /** The owner session's client; called for writes, import, and receipt ops. */
  readonly ownerClient?: () => Promise<OwnerClient>;
  /** Ensures owner request settlement (precheck/effects) is subscribed before writes. */
  readonly prepareOwner?: () => Promise<void>;
  /** Test-only platform override; defaults to the running OS. */
  readonly platform?: PlatformOperatingSystem | null;
}

export interface DaemonPipelineDefinitionRoute extends PipelineDefinitionWriteRoute {
  list(
    params: PipelineDefinitionListParams,
    options?: CanopyClientQueryOptions,
  ): Promise<PipelineDefinitionListResult>;
  get(
    params: PipelineDefinitionGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<PipelineDefinitionGetResult>;
  validate(
    params: PipelineDefinitionValidateParams,
    options?: CanopyClientQueryOptions,
  ): Promise<PipelineDefinitionValidateResult>;
  receiptGet(
    params: PipelineDefinitionReceiptGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<PipelineDefinitionReceiptGetResult>;
  receiptUnpin(
    params: PipelineDefinitionReceiptUnpinParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionReceiptUnpinResult>;
  receiptRecordRecovered(
    params: PipelineDefinitionReceiptRecordRecoveredParams,
    options?: DefinitionInstructionOptions,
  ): Promise<PipelineDefinitionReceiptRecordRecoveredResult>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

async function connected(
  options: DaemonPipelineDefinitionRouteOptions,
): Promise<DefinitionClient> {
  const client = await options.client();
  if (client) return client;
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  throw new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: 'No daemon session is open.',
    retry: { kind: 'never' },
  });
}

function ownerUnavailable(
  notOwner: boolean,
  query = false,
): CanopyOperationError {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: notOwner
      ? "This app is not the background service's owner."
      : 'No background service owner session is open.',
    retry: notOwner
      ? { kind: 'never' }
      : { kind: query ? 'same_request' : 'same_idempotency_key' },
  });
}

async function connectedOwner(
  options: DaemonPipelineDefinitionRouteOptions,
): Promise<OwnerClient> {
  if (!options.ownerClient) throw ownerUnavailable(false);
  try {
    return await options.ownerClient();
  } catch (error) {
    throw ownerUnavailable(isDaemonOwnerUnavailable(error));
  }
}

/**
 * CAN-9910: the receipt preflight. The owner session must open and advertise
 * this receipt op; any failure here is refused typed and not-sent, and a
 * query keeps a retry its schema accepts.
 */
async function receiptOwnerClient(
  options: DaemonPipelineDefinitionRouteOptions,
  operation: string,
): Promise<OwnerClient> {
  const query = operation.endsWith('.get');
  try {
    if (!options.ownerClient) throw ownerUnavailable(false, query);
    let client: OwnerClient;
    try {
      client = await options.ownerClient();
    } catch (error) {
      throw ownerUnavailable(isDaemonOwnerUnavailable(error), query);
    }
    assertOwnerServes(client, operation, query);
    return client;
  } catch (error) {
    throw markDefinitionNotSent(error);
  }
}

async function preparedOwner(
  options: DaemonPipelineDefinitionRouteOptions,
): Promise<OwnerClient> {
  if (options.prepareOwner) await options.prepareOwner();
  return connectedOwner(options);
}

export function createDaemonPipelineDefinitionRoute(
  options: DaemonPipelineDefinitionRouteOptions,
): DaemonPipelineDefinitionRoute {
  return {
    clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
    importClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
    serves(): boolean {
      const os =
        options.platform === undefined ? hostPlatform() : options.platform;
      if (os === null) return false;
      if (!DAEMON_PIPELINE_DEFINITION_PLATFORMS[os]) return false;
      return true;
    },
    claimsOwnerBeforeCommit(
      operation: PipelineDefinitionWriteOperation,
    ): boolean {
      return operation === 'upsert' || operation === 'duplicate';
    },
    // A read the daemon serves asks main's owner session for the sources
    // only main reads (CAN-9910), so that session is opened first.
    list: async (params, callOptions) => {
      await options.prepareOwner?.().catch(() => undefined);
      return (await connected(options)).query(
        'core.pipeline.definition.list',
        params,
        callOptions,
      );
    },
    get: async (params, callOptions) => {
      await options.prepareOwner?.().catch(() => undefined);
      return (await connected(options)).query(
        'core.pipeline.definition.get',
        params,
        callOptions,
      );
    },
    validate: async (params, callOptions) =>
      (await connected(options)).query(
        'core.pipeline.definition.validate',
        params,
        callOptions,
      ),
    upsert: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.upsert',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    delete: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.delete',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    duplicate: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.duplicate',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    setEnabled: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.setEnabled',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    // CAN-7523: daemon serves import to its proven owner only; uses owner session
    import: async (params, callOptions) => {
      const client = await preparedOwner(options);
      return client.instruction(
        'core.pipeline.definition.import',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    preparedImports: async () => {
      await connectedOwner(options);
    },
    remoteSet: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.remote.set',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    remoteClear: async (params, callOptions) => {
      const client = await connected(options);
      return client.instruction(
        'core.pipeline.definition.remote.clear',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    receiptGet: async (params, callOptions) => {
      const client = await receiptOwnerClient(
        options,
        'core.pipeline.definition.receipt.get',
      );
      return client.query(
        'core.pipeline.definition.receipt.get',
        params,
        callOptions,
      );
    },
    receiptUnpin: async (params, callOptions) => {
      const client = await receiptOwnerClient(
        options,
        'core.pipeline.definition.receipt.unpin',
      );
      return client.instruction(
        'core.pipeline.definition.receipt.unpin',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    receiptRecordRecovered: async (params, callOptions) => {
      const client = await receiptOwnerClient(
        options,
        'core.pipeline.definition.receipt.recordRecovered',
      );
      return client.instruction(
        'core.pipeline.definition.receipt.recordRecovered',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
  };
}

/** A connection to the daemon, with what its handshake said it serves. */
export interface DaemonDefinitionConnection extends DefinitionClient {
  /**
   * The session's signal, aborted once it closes; a write on a closed
   * session is refused before it goes out (CAN-9910).
   */
  readonly signal?: AbortSignal;
  serves(operation: string): boolean;
  /** The schema revision the daemon advertises for `operation`; 1 when none. */
  revision?(operation: string): number;
  /**
   * Closes the session, so its lease no longer keeps an older daemon from
   * its idle exit and the next probe handshakes again (CAN-9910).
   */
  release?(): Promise<void>;
  waitForRelease?(timeoutMs: number, signal?: AbortSignal): Promise<void>;
}

export interface GatedDaemonPipelineDefinitionRouteOptions {
  /** The client instance the daemon knows the connection by. */
  readonly clientInstanceId: string;
  /** The current connection, or a fresh one on `reprobe`; throws when none. */
  readonly connect: (reprobe: boolean) => Promise<DaemonDefinitionConnection>;
  /** The import, over the owner session (CAN-7523). */
  readonly import: PipelineDefinitionWriteRoute['import'];
  /** The owner session's client instance, which the import is sent as. */
  readonly importClientInstanceId: string;
  /**
   * The import's revision on the owner session (CAN-7524), which alone
   * serves the import; absent, the interface session's manifest is asked.
   */
  readonly importRevision?: () => Promise<number>;
  /**
   * Resolves once the owner subscription that answers a write's checks and
   * effects is open, opening it again if an earlier open failed (CAN-9910);
   * absent, writes don't wait for it.
   */
  readonly ownerReady?: () => Promise<void>;
  /**
   * The owner session's client, which alone serves the definition receipts
   * (CAN-9910); absent, every receipt call is refused typed.
   */
  readonly receiptOwner?: () => Promise<ReceiptOwnerClient>;
  /** How long a write waits for a daemon that serves it. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** Counts where each call ran, and each wait for an older daemon. */
  readonly record?: (
    reason: 'served' | 'not_capable' | 'not_capable_expired',
  ) => void;
}

/** An older daemon's idle grace (CAN-3767), with a margin for the next launch. */
export { DAEMON_DEFINITION_CAPABLE_WAIT_MS };
const DAEMON_DEFINITION_CAPABLE_POLL_MS = 1_000;

function noSession(cause: unknown): CanopyOperationError {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code,
      message: 'No daemon session is open.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function ownerNotSubscribed(cause: unknown): CanopyOperationError {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code,
      message:
        "The app couldn't connect to the background service to check this change, so nothing was changed. Try again in a moment.",
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

function stillUpdating(
  retry: { kind: 'same_idempotency_key' | 'same_request' } = {
    kind: 'same_idempotency_key',
  },
): CanopyOperationError {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message:
      'The background service is still updating, so nothing was changed. Try again in a moment.',
    retry,
  });
}

/**
 * CAN-9910: an owner session that does not advertise this receipt op (an
 * older daemon that still serves upsert) is refused typed and not-sent
 * before the call goes out.
 */
function assertOwnerServes(
  client: OwnerClient,
  operation: string,
  query: boolean,
): void {
  if (client.manifest?.has('operations', operation) === false)
    throw markDefinitionNotSent(
      stillUpdating(query ? { kind: 'same_request' } : undefined),
    );
}

function receiptUnsupported(): never {
  const code: PipelineDefinitionQueryErrorCode =
    'core.pipeline.targetUnavailable';
  throw new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: 'Receipt operations are not supported on this route.',
    retry: { kind: 'never' },
  });
}

/**
 * The definitions' daemon route for main's own calls once the daemon owns
 * them (CAN-7524), gated per connection on what the daemon serves. An older
 * daemon still running after an update serves none: a call waits out its
 * idle grace, as the W5 flip does (CAN-5543), and runs on the daemon that
 * replaces it, or fails typed for a same-key resend. Nothing runs in
 * process, so the daemon stays the definitions' only writer.
 */
export function createGatedDaemonPipelineDefinitionRoute(
  options: GatedDaemonPipelineDefinitionRouteOptions,
): DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute {
  const waitMs = options.waitMs ?? DAEMON_DEFINITION_CAPABLE_WAIT_MS;
  const pollMs = options.pollMs ?? DAEMON_DEFINITION_CAPABLE_POLL_MS;
  const pause = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, pollMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error('The definition call was aborted.'),
          );
        },
        { once: true },
      );
    });
  const capable = async (
    operation: string,
    signal: AbortSignal | undefined,
    required?: { readonly operation: string; readonly revision: number },
    // A query (receipt.get) gating on a write op keeps a query-safe retry.
    retry?: { kind: 'same_request' },
  ): Promise<DaemonDefinitionConnection> => {
    const deadline = Date.now() + waitMs;
    for (let reprobe = false; ; reprobe = true) {
      signal?.throwIfAborted();
      let connection: DaemonDefinitionConnection;
      try {
        connection = await options.connect(reprobe);
      } catch (error) {
        throw noSession(error);
      }
      // Whether the session serves the call is settled before a cancel is
      // honoured: a session that serves nothing is released on every path,
      // a cancel or a failed revision read included, so its lease never
      // keeps an older daemon from its idle exit (CAN-9910). A session that
      // serves the call is the shared current one and stays open.
      let served: boolean | undefined;
      try {
        served =
          connection.serves(operation) &&
          (!required ||
            (required.operation === 'core.pipeline.definition.import' &&
            options.importRevision
              ? await options.importRevision()
              : (connection.revision?.(required.operation) ?? 1)) >=
              required.revision);
        signal?.throwIfAborted();
      } finally {
        if (
          served === false ||
          (served === undefined && !connection.serves(operation))
        )
          // An older daemon idles out only once no lease holds it, and a
          // reused session never sees the daemon that replaces it.
          await connection.release?.().catch(() => undefined);
      }
      if (served) {
        options.record?.('served');
        return connection;
      }
      if (!reprobe) options.record?.('not_capable');
      if (Date.now() + pollMs > deadline) {
        options.record?.('not_capable_expired');
        throw stillUpdating(retry);
      }
      if (!connection.waitForRelease) await pause(signal);
      else
        try {
          await connection.waitForRelease(deadline - Date.now(), signal);
        } catch {
          signal?.throwIfAborted();
          options.record?.('not_capable_expired');
          throw stillUpdating(retry);
        }
    }
  };
  // A write goes out only once the owner that answers its checks and effects
  // is subscribed; a daemon whose owner can't subscribe refuses it, typed,
  // for a same-key resend, and nothing is sent.
  const writable = async (
    operation: string,
    signal: AbortSignal | undefined,
    required?: { readonly operation: string; readonly revision: number },
  ): Promise<DaemonDefinitionConnection> => {
    // Everything here runs before the instruction goes out, so every failure
    // is marked not sent (CAN-9910): nothing reached the daemon.
    try {
      const connection = await capable(operation, signal, required);
      if (options.ownerReady) {
        try {
          await options.ownerReady();
        } catch (error) {
          throw ownerNotSubscribed(error);
        }
      }
      signal?.throwIfAborted();
      return connection;
    } catch (error) {
      throw markDefinitionNotSent(error);
    }
  };
  // The receipts ride the owner session, which alone advertises them: an
  // older daemon that serves the definitions but not this receipt op is
  // refused before the call. Nothing has gone out on any failure here.
  const receiptOwner = async (
    operation: string,
    signal: AbortSignal | undefined,
  ): Promise<OwnerClient> => {
    try {
      const owner = options.receiptOwner;
      if (!owner) receiptUnsupported();
      const query = operation.endsWith('.get');
      await capable(
        'core.pipeline.definition.upsert',
        signal,
        undefined,
        query ? { kind: 'same_request' } : undefined,
      );
      let client: ReceiptOwnerClient;
      try {
        client = await owner();
      } catch (error) {
        throw ownerUnavailable(isDaemonOwnerUnavailable(error), query);
      }
      assertOwnerServes(client, operation, query);
      signal?.throwIfAborted();
      return client;
    } catch (error) {
      throw markDefinitionNotSent(error);
    }
  };
  return {
    clientInstanceId: options.clientInstanceId,
    importClientInstanceId: options.importClientInstanceId,
    // Option A: every keyed write goes to the daemon.
    serves: (): boolean => true,
    // A create, edit or copy runs only on a daemon that raises its owner
    // effect before the commit (below), so main may send it with its author.
    claimsOwnerBeforeCommit: (operation): boolean =>
      operation === 'upsert' || operation === 'duplicate',
    list: async (params, callOptions) =>
      (
        await capable('core.pipeline.definition.list', callOptions?.signal)
      ).query('core.pipeline.definition.list', params, callOptions),
    get: async (params, callOptions) =>
      (
        await capable('core.pipeline.definition.get', callOptions?.signal)
      ).query('core.pipeline.definition.get', params, callOptions),
    validate: async (params, callOptions) =>
      (
        await capable('core.pipeline.definition.validate', callOptions?.signal)
      ).query('core.pipeline.definition.validate', params, callOptions),
    upsert: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.upsert',
        callOptions?.signal,
        {
          operation: 'core.pipeline.definition.upsert',
          revision: CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION,
        },
      );
      return connection.instruction(
        'core.pipeline.definition.upsert',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    // An unlisted delete needs a daemon that accepts one (CAN-7524); a plain
    // delete still runs on a revision-1 daemon.
    delete: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.delete',
        callOptions?.signal,
        params.unlisted
          ? {
              operation: 'core.pipeline.definition.delete',
              revision: CORE_PIPELINE_DEFINITION_UNLISTED_DELETE_REVISION,
            }
          : undefined,
      );
      return connection.instruction(
        'core.pipeline.definition.delete',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    duplicate: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.duplicate',
        callOptions?.signal,
        {
          operation: 'core.pipeline.definition.duplicate',
          revision: CORE_PIPELINE_DEFINITION_OWNER_KEYED_REVISION,
        },
      );
      return connection.instruction(
        'core.pipeline.definition.duplicate',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    setEnabled: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.setEnabled',
        callOptions?.signal,
      );
      return connection.instruction(
        'core.pipeline.definition.setEnabled',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    remoteSet: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.remote.set',
        callOptions?.signal,
      );
      return connection.instruction(
        'core.pipeline.definition.remote.set',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    remoteClear: async (params, callOptions) => {
      const connection = await writable(
        'core.pipeline.definition.remote.clear',
        callOptions?.signal,
      );
      return connection.instruction(
        'core.pipeline.definition.remote.clear',
        params,
        definitionSendOptions(callOptions, connection),
      );
    },
    // The import rides the owner session, which the interface connection's
    // operations stand for: a daemon that serves the definitions serves it.
    import: async (params, callOptions) => {
      await writable('core.pipeline.definition.upsert', callOptions?.signal);
      // Checked again as it goes out: a daemon replaced while main read and
      // prepared the remote may be one that takes no prepared import.
      try {
        if (
          params.prepared !== undefined &&
          options.importRevision &&
          (await options.importRevision()) <
            CORE_PIPELINE_DEFINITION_PREPARED_IMPORT_REVISION
        )
          throw stillUpdating();
        callOptions?.signal?.throwIfAborted();
      } catch (error) {
        throw markDefinitionNotSent(error);
      }
      return options.import(params, callOptions);
    },
    // A prepared import needs a daemon that accepts `prepared` (CAN-7524):
    // an older one still running after an update is waited out, then the
    // import fails typed before the app reads or stages anything.
    // The import is owner-only, so the interface session's manifest never
    // lists it: its revision is read from the owner session's handshake.
    preparedImports: async (signal) => {
      await capable('core.pipeline.definition.upsert', signal, {
        operation: 'core.pipeline.definition.import',
        revision: CORE_PIPELINE_DEFINITION_PREPARED_IMPORT_REVISION,
      });
    },
    receiptGet: async (params, callOptions) =>
      (
        await receiptOwner(
          'core.pipeline.definition.receipt.get',
          callOptions?.signal,
        )
      ).query('core.pipeline.definition.receipt.get', params, callOptions),
    receiptUnpin: async (params, callOptions) => {
      const client = await receiptOwner(
        'core.pipeline.definition.receipt.unpin',
        callOptions?.signal,
      );
      return client.instruction(
        'core.pipeline.definition.receipt.unpin',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
    receiptRecordRecovered: async (params, callOptions) => {
      const client = await receiptOwner(
        'core.pipeline.definition.receipt.recordRecovered',
        callOptions?.signal,
      );
      return client.instruction(
        'core.pipeline.definition.receipt.recordRecovered',
        params,
        definitionSendOptions(callOptions, client),
      );
    },
  };
}

export { DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID };

let desktopRoute:
  | (DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute)
  | undefined;
/**
 * The lifetime main's definitions session is leased under, the same for
 * every route that leases it (CAN-9910): the connection cache closes a
 * session asked for under another lifetime, so a read must never close the
 * session a write is still out on.
 */
export function desktopDefinitionsSessionLifetime(): AbortSignal {
  return daemonOwnerLifetime();
}

/**
 * Main's definitions route, or `null` where the compiled rows keep the
 * definitions out of the daemon (CAN-7524). Built once. Only a capable daemon
 * gets the owner subscription that answers its checks and effects.
 */
export function getDesktopPipelineDefinitionRoute():
  | (DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute)
  | null {
  if (
    !isDaemonPipelineDefinitionOwner(hostOperatingSystem(), STORAGE_OWNERSHIP)
  )
    return null;
  if (!desktopRoute) {
    // Loaded here: the owner requests import the desktop's sources, which
    // read this route. Registered once; the subscription opens per write.
    const ownerRequestsReady = (): Promise<void> =>
      import('../pipelines/daemon-definition-owner-requests').then(
        ({ registerDaemonDefinitionOwnerRequests }) => {
          registerDaemonDefinitionOwnerRequests();
        },
      );
    const importRoute = createDaemonPipelineDefinitionImport({
      ownerClient: getDaemonPipelineOwnerClient,
    });
    desktopRoute = createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
      importClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
      connect: async (reprobe) => {
        const { authorityId } = await getElectronDaemonFilesContext();
        const session = await getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
            authorityId,
            interfaceKind: 'desktop',
            grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
          },
          desktopDefinitionsSessionLifetime(),
          reprobe ? { reprobe: true } : undefined,
        );
        const { client } = session;
        return {
          query: client.query.bind(client),
          instruction: client.instruction.bind(client),
          signal: client.signal,
          serves: (operation): boolean =>
            client.manifest.has('operations', operation),
          revision: (operation): number =>
            client.manifest.schemaRevisions?.get(operation) ?? 1,
          release: (): Promise<void> => session.close(),
          // Observe publication without renewing the old daemon's idle timer.
          waitForRelease: async (
            timeoutMs,
            signal = new AbortController().signal,
          ): Promise<void> => {
            const published = await readPublishedElectronDaemon(signal);
            if (published)
              await withDaemonOwnerLeaseReleased(client.identity, () =>
                waitForElectronDaemonRelease(published, timeoutMs, signal),
              );
          },
        };
      },
      import: (params, callOptions) => importRoute.import(params, callOptions),
      importRevision: () => importRoute.importRevision(),
      receiptOwner: getDaemonPipelineOwnerClient,
      // Opens the owner subscription again when an earlier open failed, as
      // one that raced the daemon's start does.
      ownerReady: () =>
        ownerRequestsReady().then(ensureDaemonPipelineOwnerSettlement),
      record: (reason) => recordDaemonRoute('pipeline_definitions', reason),
    });
  }
  return desktopRoute;
}

/** Sends main's definition writes to the daemon route; set once at startup. */
export function registerDesktopPipelineDefinitionRoute(): void {
  setPipelineDefinitionRouteProvider(getDesktopPipelineDefinitionRoute);
}

/** Opens or reuses main's leased daemon session for definition reads. */
async function desktopDefinitionClient(): Promise<ElectronDaemonClient> {
  const {
    getElectronDaemonConnections: conns,
    getElectronDaemonFilesContext: ctx,
  } = await import('./electron-daemon-access');
  const { authorityId } = await ctx();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: DESKTOP_PIPELINE_DEFINITIONS_CLIENT_INSTANCE_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  };
  return (await conns().get(caller, desktopDefinitionsSessionLifetime()))
    .client;
}

/**
 * Ensures the daemon is running and returns main's proven owner client.
 * `getDaemonPipelineOwnerClient` is attach-only, so if this process has not
 * spawned a daemon yet, open the interface session first to ensure one runs.
 */
export async function desktopDefinitionOwnerClient(): Promise<OwnerClient> {
  if (!isDaemonPipelineOwnerPossible()) {
    await desktopDefinitionClient().catch(() => undefined);
  }
  return getDaemonPipelineOwnerClient();
}

/** Registers the definitions owner handler and ensures the hostRequests stream is open. */
async function prepareDesktopDefinitionOwner(): Promise<void> {
  const [
    { registerDaemonDefinitionOwnerRequests },
    { ensureDaemonPipelineOwnerSettlement: ensureSettlement },
  ] = await Promise.all([
    import('../pipelines/daemon-definition-owner-requests'),
    import('../pipelines/daemon-pipeline-owner'),
  ]);
  registerDaemonDefinitionOwnerRequests();
  await ensureSettlement().catch(() => undefined);
}

/** Production desktop route to `core-daemon` for `core.pipeline.definition.*`. */
export function createDesktopDaemonPipelineDefinitionRoute(): DaemonPipelineDefinitionRoute {
  return createDaemonPipelineDefinitionRoute({
    client: desktopDefinitionClient,
    ownerClient: desktopDefinitionOwnerClient,
    prepareOwner: prepareDesktopDefinitionOwner,
  });
}
