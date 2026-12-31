import { realpathSync } from 'node:fs';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  createCorePipelineDefinitionHandlers,
  type PipelineDefinitionReplayFileWriter,
} from '@canopy/core-runtime/node/pipeline';
import { createDaemonPipelineDefinitionHost } from '@canopy/core-runtime/node/pipeline/daemon';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import {
  createPipelineDefinitionStore,
  createStoredPipelineDefinitionPort,
  createStoredPipelineDefinitionWriter,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import { localPipelineNormalizeOptions } from '@canopy/desktop-shared/node/pipelines/definition-sources';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { getBundledPipelinesDir } from '@canopy/execution-engine/pipelines/config-paths';
import {
  CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from '../../../canopy-runtime/daemon-owner-identity';
import { createDaemonPipelineDefinitionImport } from '../../../canopy-runtime/daemon-pipeline-definition-import';
import {
  createGatedDaemonPipelineDefinitionRoute,
  type DaemonPipelineDefinitionRoute,
} from '../../../canopy-runtime/daemon-pipeline-definition-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../../canopy-runtime/desktop-runtime-identity';
import {
  setPipelineDefinitionRouteProvider,
  type PipelineDefinitionWriteRoute,
} from '../../../canopy-runtime/pipeline-definition-dispatch';
import { answerDaemonDefinitionOwnerRequest } from '../../daemon-definition-owner-requests';

export function daemonDefinitionStore(
  dataRoot: string = getCanopyDataDir(),
): PipelineDefinitionStore {
  return createPipelineDefinitionStore(
    createDaemonPipelineDefinitionStoreEnvironment({
      platform: 'darwin',
      dataRoot,
      bundledPipelinesDir: getBundledPipelinesDir(),
      lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
      flushDirectorySync,
    }),
  );
}

const FAILED_UNEXPECTEDLY: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: 'The host step failed unexpectedly.',
  outputs: {},
};

export const DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID =
  'electron-main:pipeline-definitions';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

const OWNER_CALLER: CanopyCallerDescriptor = {
  principalId: 'electron-main',
  clientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.ownerImport],
};

interface ComposedDaemon {
  readonly daemon: DaemonDispatcher;
  readonly close: () => Promise<void>;
}

type DaemonDispatcher = CanopyDispatcher<
  typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  Record<never, never>
>;

function composeDaemon(
  dataRoot: string,
  writeReplays: PipelineDefinitionReplayFileWriter | undefined,
  mainOwner: DaemonStoreMainOwner,
  readPackageInstalls: DaemonPackageInstallsRead | undefined,
): ComposedDaemon {
  const owner = createPipelineOwnerChannel();
  const host = createDaemonPipelineDefinitionHost({
    platform: 'darwin',
    dataRoot,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    flushDirectory: (folder) => flushDirectory(folder),
    ...(writeReplays && { writeReplays }),
    ...(readPackageInstalls && { readPackageInstalls }),
    sources: () => {
      const store = daemonDefinitionStore(dataRoot);
      return Promise.resolve({
        ports: [createStoredPipelineDefinitionPort(store)],
        writer: createStoredPipelineDefinitionWriter(store),
        normalizeOptions: localPipelineNormalizeOptions,
        dataRoot,
      });
    },
    owner,
  });
  const handlers = createCorePipelineDefinitionHandlers(host);
  const daemon = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
  const ended = new AbortController();
  const signal = ended.signal;
  if (mainOwner === false)
    return { daemon, close: (): Promise<void> => Promise.resolve() };
  const subscribed = owner.handlers.streams['worker.pipeline.hostRequests'](
    {
      serves: Object.entries(
        mainOwner.serves ?? WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
      ).map(([kind, revision]) => ({ kind, revision })),
      writerClients: [
        DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID,
        DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
      ],
    },
    {} as never,
    {
      emit: (item: unknown) => {
        if (typeof item !== 'object' || item === null || 'withdrawn' in item)
          return true;
        const request = item as WorkerPipelineHostRequest;
        void answerDaemonDefinitionOwnerRequest(request, signal)
          .then(
            ({ result }) => result,
            (): WorkerPipelineHostResult => FAILED_UNEXPECTEDLY,
          )
          .then((result) =>
            owner.broker.respond(
              request.executionId,
              request.requestId,
              result,
            ),
          )
          .catch(() => undefined);
        return true;
      },
      end: () => undefined,
    } as never,
  );
  return {
    daemon,
    close: async () => {
      ended.abort();
      const unsubscribe = await subscribed;
      if (typeof unsubscribe === 'function') unsubscribe();
    },
  };
}

export interface DaemonCaller {
  readonly query: DaemonDispatcher['query'];
  readonly instruction: DaemonDispatcher['instruction'];
}

export type DaemonStoreMainOwner =
  | { readonly serves?: Readonly<Record<string, number>> }
  | false;

export type DaemonPackageInstallsRead = NonNullable<
  Parameters<
    typeof createDaemonPipelineDefinitionHost
  >[0]['readPackageInstalls']
>;

export interface DaemonStoreDefinitionRoute {
  readonly route: DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute;
  readonly store: () => PipelineDefinitionStore;
  readonly dispatcher: (
    clientInstanceId: string,
    interfaceKind?: CanopyCallerDescriptor['interfaceKind'],
  ) => DaemonCaller;
  readonly tearDown: () => Promise<void>;
}

let current: DaemonStoreDefinitionRoute | null = null;
let scripted: PipelineDefinitionWriteRoute | null = null;
const currentRoute = (): PipelineDefinitionWriteRoute | null =>
  scripted ?? current?.route ?? null;

export function useScriptedDefinitionRoute(
  route: PipelineDefinitionWriteRoute | null,
): void {
  setPipelineDefinitionRouteProvider(currentRoute);
  scripted = route;
}

export function setUpDaemonStoreDefinitionRoute(
  options: {
    readonly dataRoot?: string;
    readonly writeReplays?: PipelineDefinitionReplayFileWriter;
    readonly owner?: DaemonStoreMainOwner;
    readonly readPackageInstalls?: DaemonPackageInstallsRead;
    readonly receiptOwner?: boolean;
  } = {},
): DaemonStoreDefinitionRoute {
  setPipelineDefinitionRouteProvider(currentRoute);
  const fixedRoot =
    options.dataRoot === undefined ? undefined : realpathSync(options.dataRoot);
  const daemons = new Map<string, ComposedDaemon>();
  const daemonHere = (): DaemonDispatcher => {
    const dataRoot = fixedRoot ?? realpathSync(getCanopyDataDir());
    let composed = daemons.get(dataRoot);
    if (!composed) {
      composed = composeDaemon(
        dataRoot,
        options.writeReplays,
        options.owner ?? {},
        options.readPackageInstalls,
      );
      daemons.set(dataRoot, composed);
    }
    return composed.daemon;
  };
  const ownerImport = createDaemonPipelineDefinitionImport({
    ownerClient: () => {
      const daemon = daemonHere();
      return Promise.resolve({
        instruction: (operation, params, options) =>
          daemon.instruction(operation, params, {
            ...options,
            caller: OWNER_CALLER,
          }),
      });
    },
  });
  const receiptOwner: NonNullable<
    Parameters<
      typeof createGatedDaemonPipelineDefinitionRoute
    >[0]['receiptOwner']
  > = () => {
    const daemon = daemonHere();
    return Promise.resolve({
      query: ((operation: never, params: never, callOptions?: object) =>
        daemon.query(operation, params, {
          ...callOptions,
          caller: OWNER_CALLER,
        })) as never,
      instruction: ((operation: never, params: never, callOptions?: object) =>
        daemon.instruction(operation, params, {
          ...callOptions,
          caller: OWNER_CALLER,
        })) as never,
      manifest: { has: () => true } as never,
    });
  };
  const route = createGatedDaemonPipelineDefinitionRoute({
    clientInstanceId: DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID,
    importClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
    connect: () => {
      const daemon = daemonHere();
      return Promise.resolve({
        query: ((operation: never, params: never, options?: object) =>
          daemon.query(operation, params, {
            ...options,
            caller: CALLER,
          })) as never,
        instruction: ((operation: never, params: never, options?: object) =>
          daemon.instruction(operation, params, {
            ...options,
            caller: CALLER,
          })) as never,
        serves: (operation) =>
          Object.hasOwn(PIPELINE_DEFINITION_QUERY_DEFINITIONS, operation) ||
          Object.hasOwn(PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS, operation),
        revision: (operation) =>
          CORE_PIPELINE_DEFINITION_SCHEMA_REVISIONS[operation] ?? 1,
      });
    },
    import: (params, options) => ownerImport.import(params, options),
    ...(options.receiptOwner === true && { receiptOwner }),
  });
  const setUp: DaemonStoreDefinitionRoute = {
    route,
    store: () => daemonDefinitionStore(fixedRoot ?? getCanopyDataDir()),
    dispatcher: (clientInstanceId, interfaceKind = CALLER.interfaceKind) => {
      const caller: CanopyCallerDescriptor = {
        ...CALLER,
        clientInstanceId,
        interfaceKind,
      };
      return {
        query: (operation: never, params: never, callOptions?: object) =>
          daemonHere().query(operation, params, {
            ...callOptions,
            caller,
          }),
        instruction: (operation: never, params: never, callOptions?: object) =>
          daemonHere().instruction(operation, params, {
            ...callOptions,
            caller,
          }),
      };
    },
    tearDown: async () => {
      if (current === setUp) current = null;
      const closing = [...daemons.values()];
      daemons.clear();
      await Promise.all(closing.map((composed) => composed.close()));
    },
  };
  const previous = current;
  current = setUp;
  void previous?.tearDown();
  return setUp;
}

export function currentDaemonStoreDefinitionRoute():
  | DaemonStoreDefinitionRoute['route']
  | null {
  return current?.route ?? null;
}

export function registerDaemonStoreDefinitionRoute(): void {
  setUpDaemonStoreDefinitionRoute();
}
