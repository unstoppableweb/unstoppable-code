import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { CanopyClientQueryOptions } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { DAEMON_PIPELINE_DEFINITION_PLATFORMS } from '@canopy/core-runtime/node/pipeline';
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
  type DefinitionInstructionOptions,
  type PipelineDefinitionWriteRoute,
} from './pipeline-definition-dispatch';

export { DAEMON_PIPELINE_DEFINITION_PLATFORMS };

type DefinitionClient = Pick<ElectronDaemonClient, 'query' | 'instruction'> &
  Partial<Pick<ElectronDaemonClient, 'signal'>>;
type OwnerClient = Pick<ElectronDaemonOwnerClient, 'query' | 'instruction'> &
  Partial<Pick<ElectronDaemonOwnerClient, 'signal' | 'manifest'>>;
type ReceiptOwnerClient = OwnerClient &
  Pick<ElectronDaemonOwnerClient, 'manifest'>;

export interface DaemonPipelineDefinitionRouteOptions {
  readonly client: () => Promise<DefinitionClient>;
  readonly ownerClient: () => Promise<OwnerClient>;
  readonly prepareOwner: () => Promise<void>;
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

export type DesktopDaemonPipelineDefinitionRoute = Pick<
  DaemonPipelineDefinitionRoute,
  | 'serves'
  | 'list'
  | 'get'
  | 'validate'
  | 'import'
  | 'receiptGet'
  | 'receiptUnpin'
  | 'receiptRecordRecovered'
>;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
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

async function receiptOwnerClient(
  options: DaemonPipelineDefinitionRouteOptions,
  operation: string,
): Promise<OwnerClient> {
  const query = operation.endsWith('.get');
  try {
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
  await options.prepareOwner();
  try {
    return await options.ownerClient();
  } catch (error) {
    throw ownerUnavailable(isDaemonOwnerUnavailable(error));
  }
}

function createDaemonPipelineDefinitionRoute(
  options: DaemonPipelineDefinitionRouteOptions,
): DesktopDaemonPipelineDefinitionRoute {
  return {
    serves(): boolean {
      const os = hostPlatform();
      if (os === null) return false;
      if (!DAEMON_PIPELINE_DEFINITION_PLATFORMS[os]) return false;
      return true;
    },
    list: async (params, callOptions) => {
      await options.prepareOwner().catch(() => undefined);
      return (await options.client()).query(
        'core.pipeline.definition.list',
        params,
        callOptions,
      );
    },
    get: async (params, callOptions) => {
      await options.prepareOwner().catch(() => undefined);
      return (await options.client()).query(
        'core.pipeline.definition.get',
        params,
        callOptions,
      );
    },
    validate: async (params, callOptions) =>
      (await options.client()).query(
        'core.pipeline.definition.validate',
        params,
        callOptions,
      ),
    import: async (params, callOptions) => {
      const client = await preparedOwner(options);
      return client.instruction(
        'core.pipeline.definition.import',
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

export interface DaemonDefinitionConnection extends DefinitionClient {
  readonly signal?: AbortSignal;
  serves(operation: string): boolean;
  revision?(operation: string): number;
  release?(): Promise<void>;
  waitForRelease?(timeoutMs: number, signal?: AbortSignal): Promise<void>;
}

export interface GatedDaemonPipelineDefinitionRouteOptions {
  readonly clientInstanceId: string;
  readonly connect: (reprobe: boolean) => Promise<DaemonDefinitionConnection>;
  readonly import: PipelineDefinitionWriteRoute['import'];
  readonly importClientInstanceId: string;
  readonly importRevision?: () => Promise<number>;
  readonly ownerReady?: () => Promise<void>;
  readonly receiptOwner?: () => Promise<ReceiptOwnerClient>;
  readonly record?: (
    reason: 'served' | 'not_capable' | 'not_capable_expired',
  ) => void;
}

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

export function createGatedDaemonPipelineDefinitionRoute(
  options: GatedDaemonPipelineDefinitionRouteOptions,
): DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute {
  const pause = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, DAEMON_DEFINITION_CAPABLE_POLL_MS);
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
    retry?: { kind: 'same_request' },
  ): Promise<DaemonDefinitionConnection> => {
    const deadline = Date.now() + DAEMON_DEFINITION_CAPABLE_WAIT_MS;
    for (let reprobe = false; ; reprobe = true) {
      signal?.throwIfAborted();
      let connection: DaemonDefinitionConnection;
      try {
        connection = await options.connect(reprobe);
      } catch (error) {
        throw noSession(error);
      }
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
          await connection.release?.().catch(() => undefined);
      }
      if (served) {
        options.record?.('served');
        return connection;
      }
      if (!reprobe) options.record?.('not_capable');
      if (Date.now() + DAEMON_DEFINITION_CAPABLE_POLL_MS > deadline) {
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
  const writable = async (
    operation: string,
    signal: AbortSignal | undefined,
    required?: { readonly operation: string; readonly revision: number },
  ): Promise<DaemonDefinitionConnection> => {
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
    serves: (): boolean => true,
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
    import: async (params, callOptions) => {
      await writable('core.pipeline.definition.upsert', callOptions?.signal);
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
export function desktopDefinitionsSessionLifetime(): AbortSignal {
  return daemonOwnerLifetime();
}

export function getDesktopPipelineDefinitionRoute(): DaemonPipelineDefinitionRoute &
  PipelineDefinitionWriteRoute {
  if (!desktopRoute) {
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
      ownerReady: () =>
        ownerRequestsReady().then(ensureDaemonPipelineOwnerSettlement),
      record: (reason) => recordDaemonRoute('pipeline_definitions', reason),
    });
  }
  return desktopRoute;
}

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

export async function desktopDefinitionOwnerClient(): Promise<OwnerClient> {
  if (!isDaemonPipelineOwnerPossible()) {
    await desktopDefinitionClient().catch(() => undefined);
  }
  return getDaemonPipelineOwnerClient();
}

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

export function createDesktopDaemonPipelineDefinitionRoute(): DesktopDaemonPipelineDefinitionRoute {
  return createDaemonPipelineDefinitionRoute({
    client: desktopDefinitionClient,
    ownerClient: desktopDefinitionOwnerClient,
    prepareOwner: prepareDesktopDefinitionOwner,
  });
}
