// CAN-7524: the daemon writes the pipeline definitions, and Electron main
// only reads them. A test stands in for the daemon with core-runtime's
// definitions store over the daemon's environment, on this process's data
// root and lock, so main reads the same files the daemon writes. Test-only.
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

/** The daemon's definitions store over `dataRoot`, this process's by default. */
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

/** What main's owner session answers when a handler throws. */
const FAILED_UNEXPECTEDLY: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: null,
  message: 'The host step failed unexpectedly.',
  outputs: {},
};

/** The client instance main's definition calls reach the daemon as. */
export const DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID =
  'electron-main:pipeline-definitions';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: DAEMON_STORE_ROUTE_CLIENT_INSTANCE_ID,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
};

/** Main's owner session, which the import rides. */
const OWNER_CALLER: CanopyCallerDescriptor = {
  principalId: 'electron-main',
  clientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.ownerImport],
};

interface ComposedDaemon {
  readonly daemon: DaemonDispatcher;
  /** Ends main's owner subscription. */
  readonly close: () => Promise<void>;
}

type DaemonDispatcher = CanopyDispatcher<
  typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  Record<never, never>
>;

/**
 * A daemon's definitions over `dataRoot`, composed as core-daemon composes
 * them: its definitions host over its store there, with the definitions'
 * owner channel answered by main's owner request handler, served by the
 * core definition handlers.
 */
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
  // Main's owner subscription, declaring what main serves as main does: each
  // request it serves is answered by main's handler and settled on the
  // daemon's broker.
  const ended = new AbortController();
  const signal = ended.signal;
  if (mainOwner === false)
    return { daemon, close: (): Promise<void> => Promise.resolve() };
  const subscribed = owner.handlers.streams['worker.pipeline.hostRequests'](
    {
      serves: Object.entries(
        mainOwner.serves ?? WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
      ).map(([kind, revision]) => ({ kind, revision })),
      // Main's own clients, as main declares them (CAN-7524): another
      // client's write is not marked as main's.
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
        // As main's owner session settles it: a handler that throws answers
        // that the step failed unexpectedly, never nothing.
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

/** The daemon's definition operations, called as one caller. */
export interface DaemonCaller {
  readonly query: DaemonDispatcher['query'];
  readonly instruction: DaemonDispatcher['instruction'];
}

/**
 * Main's owner subscription on a test daemon: the revisions it serves, as an
 * older main serves fewer, or `false` for no owner, as with the CLI alone.
 */
export type DaemonStoreMainOwner =
  | { readonly serves?: Readonly<Record<string, number>> }
  | false;

/** The daemon's read of main's package install ledger (CAN-7590). */
export type DaemonPackageInstallsRead = NonNullable<
  Parameters<
    typeof createDaemonPipelineDefinitionHost
  >[0]['readPackageInstalls']
>;

/** A daemon route a suite set up, and its teardown. */
export interface DaemonStoreDefinitionRoute {
  readonly route: DaemonPipelineDefinitionRoute & PipelineDefinitionWriteRoute;
  /** The daemon's store on the route's data root, for a test's own commits. */
  readonly store: () => PipelineDefinitionStore;
  /**
   * The daemon's definitions as another caller reaches them: its queries
   * and instructions called as the desktop client `clientInstanceId`.
   */
  readonly dispatcher: (
    clientInstanceId: string,
    interfaceKind?: CanopyCallerDescriptor['interfaceKind'],
  ) => DaemonCaller;
  /** Clears the route, as `tearDownDaemonStoreDefinitionRoute` does. */
  readonly tearDown: () => Promise<void>;
}

/**
 * The route main's definition calls take. main's dispatch takes one
 * provider per module registry, so this one is set once and answers a
 * scripted route while a suite has one, else the daemon route set up here;
 * with neither, main has no route, as before a daemon owns the definitions.
 */
let current: DaemonStoreDefinitionRoute | null = null;
let scripted: PipelineDefinitionWriteRoute | null = null;
const currentRoute = (): PipelineDefinitionWriteRoute | null =>
  scripted ?? current?.route ?? null;

/**
 * Makes `route`, a suite's own scripted route, the one main's definition
 * calls take, ahead of any daemon route set up here, through the one
 * provider the module registry allows. `null` restores the daemon route,
 * or no route when none is set up.
 */
export function useScriptedDefinitionRoute(
  route: PipelineDefinitionWriteRoute | null,
): void {
  setPipelineDefinitionRouteProvider(currentRoute);
  scripted = route;
}

/**
 * Sets main's definitions route to a daemon in this process, composed as
 * core-daemon composes it, with main's own gated route and owner-session
 * import route in front. Every definition write main sends then commits
 * through the daemon's store, with main's prechecks and effects around it.
 * On `dataRoot`, or else on whichever data root the process points at when
 * main calls, one daemon for each. Replaces a route set up before.
 */
export function setUpDaemonStoreDefinitionRoute(
  options: {
    readonly dataRoot?: string;
    /**
     * The daemon's replay receipts write, the portable one by default. A
     * suite can make it fail to lose a write's receipt; a later setup then
     * composes a fresh daemon over the same root, as a restart does.
     */
    readonly writeReplays?: PipelineDefinitionReplayFileWriter;
    /** Main's owner subscription; `false` subscribes none. */
    readonly owner?: DaemonStoreMainOwner;
    /** The daemon's read of main's package install ledger, the file's by default. */
    readonly readPackageInstalls?: DaemonPackageInstallsRead;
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

/**
 * The daemon route set up here, which main's reads take as well as its
 * writes; null when none is set up.
 */
export function currentDaemonStoreDefinitionRoute():
  | DaemonStoreDefinitionRoute['route']
  | null {
  return current?.route ?? null;
}

/** Clears the daemon route set up here and ends its daemons. */
export async function tearDownDaemonStoreDefinitionRoute(): Promise<void> {
  await current?.tearDown();
}

/**
 * Sets up the route on whichever data root the process points at when main
 * calls, for a suite that keeps it for its whole run.
 */
export function registerDaemonStoreDefinitionRoute(): void {
  setUpDaemonStoreDefinitionRoute();
}
