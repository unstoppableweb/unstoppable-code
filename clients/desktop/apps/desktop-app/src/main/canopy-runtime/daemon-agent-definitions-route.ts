import {
  CanopyClientError,
  type CanopyClient,
  type CanopyClientInstructionOptions as IOpts,
  type CanopyClientQueryOptions as QOpts,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  createAgentDefinitionsLocalStore,
  type AgentDefinitionsLocalStore,
} from '@canopy/core-runtime/node/agent/definitions/store';
import {
  CORE_AGENT_DEFINITIONS_GRANTS,
  projectCoreAgentDefinitionsParams as projectParams,
  type CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS as IDefs,
  type CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS as QDefs,
  type CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS as SDefs,
  type CoreAgentDefinitionsEventsItem as EventItem,
  type CoreAgentDefinitionsInstructionName as IName,
  type CoreAgentDefinitionsInstructionParams as IIn,
  type CoreAgentDefinitionsInstructionResult as IOut,
  type CoreAgentDefinitionsQueryName as QName,
  type CoreAgentDefinitionsQueryParams as QIn,
  type CoreAgentDefinitionsQueryResult as QOut,
} from '@canopy/protocol/canopy-core';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { getDataDir } from '../lib/paths';

export type { AgentDefinitionsLocalStore };

/** Platforms routing all 10 `core.agentDefinitions.*` ops to core-daemon: proven peer only (Windows main too since CAN-5771 D19); an attached desktop stays in process. */
export const DAEMON_AGENT_DEFINITIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export type AgentDefinitionsDaemonClient = Pick<
  CanopyClient<typeof QDefs, typeof IDefs, typeof SDefs>,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;
type Local = AgentDefinitionsLocalStore;

export interface DaemonAgentDefinitionsRouteOptions {
  readonly connect: () => Promise<AgentDefinitionsDaemonClient>;
  readonly reattachDelayMs?: number;
  readonly selectDaemon?: () => boolean;
  readonly onClose?: () => void;
  readonly onDaemonReady?: (listener: () => void) => () => void;
  readonly canAttachStream?: () => boolean;
  readonly createLocalStore?: (onChange: (item: EventItem) => void) => Local;
}

type QOpt<K extends QName> = (p?: QIn<K>, o?: QOpts) => Promise<QOut<K>>;
type Q<K extends QName> = (p: QIn<K>, o?: QOpts) => Promise<QOut<K>>;
type I<K extends IName> = (p: IIn<K>, o?: IOpts) => Promise<IOut<K>>;

export interface DaemonAgentDefinitionsRoute {
  list: QOpt<'core.agentDefinitions.list'>;
  get: Q<'core.agentDefinitions.get'>;
  save: I<'core.agentDefinitions.save'>;
  delete: I<'core.agentDefinitions.delete'>;
  detectPublic: Q<'core.agentDefinitions.detectPublic'>;
  importPublic: I<'core.agentDefinitions.importPublic'>;
  importReadiness: Q<'core.agentDefinitions.importReadiness'>;
  publicImportReadiness: Q<'core.agentDefinitions.publicImportReadiness'>;
  uninstallPublic: I<'core.agentDefinitions.uninstallPublic'>;
  subscribeEvents(listener: (item: EventItem) => void): () => void;
  close(): void;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Whether agent-definition operations route to core-daemon on this host. */
export function selectDaemonAgentDefinitions(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_AGENT_DEFINITIONS_PLATFORMS[platform];
}

/** Unwraps a daemon protocol error into a plain `Error` for legacy IPC contracts. */
export function unwrapAgentDefinitionsError(error: unknown): never {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    throw new Error(error.payload.message);
  }
  throw error;
}

let inProcessStore: AgentDefinitionsLocalStore | undefined;
const inProcessListeners = new Set<(item: EventItem) => void>();
export function getInProcessAgentDefinitionsStore(): AgentDefinitionsLocalStore {
  return (inProcessStore ??= createAgentDefinitionsLocalStore({
    dataRoot: getDataDir(),
    normalizePluginSelections,
    os: hostPlatform(),
    onChange: (item) => {
      for (const listener of inProcessListeners) listener(item);
    },
  }));
}
const MAX_REATTACH_MS = 30_000;
const UNAVAILABLE = {
  kind: 'unavailable',
  message: 'The Agent service is unavailable. Try again in a moment.',
  retry: { kind: 'same_request', delayMs: 1_000 },
} as const;
const isReadRefusal = (e: unknown): boolean =>
  e instanceof CanopyClientError && e.payload.kind === 'capability_unavailable';
const isTerminalRefusal = (e: unknown): boolean =>
  e instanceof CanopyClientError &&
  (e.payload.kind === 'capability_unavailable' ||
    e.payload.kind === 'permission_denied');

export function createDaemonAgentDefinitionsRoute(
  options: DaemonAgentDefinitionsRouteOptions,
): DaemonAgentDefinitionsRoute {
  const {
    reattachDelayMs = 500,
    selectDaemon = (): boolean => selectDaemonAgentDefinitions(),
    canAttachStream = (): boolean => true,
  } = options;
  const listeners = new Set<(item: EventItem) => void>();
  const createLocalStore =
    options.createLocalStore ??
    ((onChange: (item: EventItem) => void): Local => {
      inProcessListeners.add(onChange);
      return getInProcessAgentDefinitionsStore();
    });
  let localStore: Local | undefined;
  let daemonReadySeen = options.onDaemonReady === undefined;
  let closed = false;
  let nextDelayMs = reattachDelayMs;
  let attachedBefore = false;
  let connecting = false;
  let reattachTimer: ReturnType<typeof setTimeout> | undefined;
  let activeStream: { handle: unknown; cleanup: () => void } | undefined;
  const notifyListeners = (item: EventItem): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(item);
      } catch {
        // One listener failing never stops sibling notifications.
      }
    }
  };
  const markDaemonReady = (): void => {
    daemonReadySeen = true;
    if (!closed && listeners.size > 0 && selectDaemon()) ensureStream();
  };
  let stopDaemonReady = options.onDaemonReady?.(() => markDaemonReady());
  const local = (): Local => (localStore ??= createLocalStore(notifyListeners));
  const sendQuery = async <K extends QName>(
    op: K,
    params: QIn<K>,
    callOptions: QOpts | undefined,
    inProcess: (store: Local) => Promise<QOut<K>>,
  ): Promise<QOut<K>> => {
    if (!selectDaemon()) return inProcess(local());
    const client = await options.connect().catch((error: unknown) => {
      throw new CanopyOperationError(UNAVAILABLE, error);
    });
    markDaemonReady();
    try {
      return await client.query(op, projectParams(op, params), callOptions);
    } catch (error) {
      if (isReadRefusal(error)) return inProcess(local());
      throw error;
    }
  };
  const sendWrite = async <K extends IName>(
    op: K,
    params: IIn<K>,
    callOptions: IOpts | undefined,
    inProcess: (store: Local) => Promise<IOut<K>>,
  ): Promise<IOut<K>> => {
    if (!selectDaemon()) return inProcess(local());
    let client: AgentDefinitionsDaemonClient;
    try {
      client = await options.connect();
      markDaemonReady();
    } catch {
      throw new CanopyClientError(UNAVAILABLE);
    }
    // An attached (non-peer) desktop is not offered the write: in process, unsent.
    if (!client.manifest.has('operations', op)) return inProcess(local());
    return client.instruction(op, projectParams(op, params), callOptions);
  };
  const canAttach = (): boolean =>
    !closed && listeners.size > 0 && daemonReadySeen && canAttachStream();
  const clearReattachTimer = (): void => {
    clearTimeout(reattachTimer);
    reattachTimer = undefined;
  };
  const scheduleReattach = (): void => {
    if (!canAttach() || reattachTimer !== undefined) return;
    reattachTimer = setTimeout(() => {
      reattachTimer = undefined;
      ensureStream();
    }, nextDelayMs);
    nextDelayMs = Math.min(nextDelayMs * 2, MAX_REATTACH_MS);
    reattachTimer.unref?.();
  };
  const detachStream = (): void => {
    const current = activeStream;
    activeStream = undefined;
    current?.cleanup();
  };

  function ensureStream(): void {
    if (!canAttach() || connecting || activeStream) return;
    connecting = true;
    let suppressReattach = false;
    void options
      .connect()
      .then(async (client) => {
        if (closed || listeners.size === 0 || client.signal.aborted) return;
        const handle = await client.openStream('core.agentDefinitions.events', {
          cursor: null,
        });
        if (closed || listeners.size === 0 || client.signal.aborted) {
          handle.close();
          return;
        }
        let endedSynchronously = false;
        let unsubscribeFrames = (): void => undefined;
        const dropAndReattach = (): void => {
          detachStream();
          scheduleReattach();
        };
        const onAbort = (): void => {
          if (activeStream?.handle === handle) dropAndReattach();
        };
        activeStream = {
          handle,
          cleanup: (): void => {
            client.signal.removeEventListener('abort', onAbort);
            unsubscribeFrames();
            handle.close();
          },
        };
        client.signal.addEventListener('abort', onAbort, { once: true });
        unsubscribeFrames = handle.onFrame((frame) => {
          if (activeStream?.handle !== handle) return;
          if (frame.kind === 'item') return notifyListeners(frame.item);
          endedSynchronously = true;
          dropAndReattach();
        });
        if (endedSynchronously || activeStream?.handle !== handle)
          return unsubscribeFrames();
        clearReattachTimer();
        nextDelayMs = reattachDelayMs;
        const reattached = attachedBefore;
        attachedBefore = true;
        if (reattached) {
          notifyListeners({
            reason: 'updated',
            agentId: null,
            changedAt: new Date().toISOString(),
          });
        }
      })
      .catch((error: unknown) => {
        if (isTerminalRefusal(error)) {
          suppressReattach = true;
          daemonReadySeen = options.onDaemonReady === undefined;
          return;
        }
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
        if (!suppressReattach && !closed && listeners.size > 0 && !activeStream)
          scheduleReattach();
      });
  }

  const ctx = (p: {
    resourceContextEnabled?: boolean;
  }): { resourceContextEnabled?: boolean } => ({
    resourceContextEnabled: p.resourceContextEnabled,
  });

  return {
    list: (p = {}, o) =>
      sendQuery('core.agentDefinitions.list', p, o, async (s) => ({
        agents: await s.list(ctx(p)),
      })),
    get: (p, o) =>
      sendQuery('core.agentDefinitions.get', p, o, async (s) => ({
        agent: await s.get(p.id, ctx(p)),
      })),
    save: (p, o) =>
      sendWrite('core.agentDefinitions.save', p, o, async (s) => ({
        agent: await s.save(p),
      })),
    delete: (p, o) =>
      sendWrite('core.agentDefinitions.delete', p, o, (s) => s.delete(p)),
    detectPublic: (p, o) =>
      sendQuery('core.agentDefinitions.detectPublic', p, o, async (s) => ({
        agent: await s.detectPublic(p),
      })),
    importPublic: (p, o) =>
      sendWrite('core.agentDefinitions.importPublic', p, o, (s) =>
        s.importPublic(p),
      ),
    importReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.importReadiness', p, o, (s) =>
        s.importReadiness(p),
      ),
    publicImportReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.publicImportReadiness', p, o, (s) =>
        s.publicImportReadiness(p),
      ),
    uninstallPublic: (p, o) =>
      sendWrite('core.agentDefinitions.uninstallPublic', p, o, (s) =>
        s.uninstallPublic(p),
      ),
    subscribeEvents(listener): () => void {
      if (closed) return () => undefined;
      listeners.add(listener);
      if (selectDaemon()) ensureStream();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearReattachTimer();
          detachStream();
        }
      };
    },
    close(): void {
      closed = true;
      listeners.clear();
      inProcessListeners.delete(notifyListeners);
      stopDaemonReady?.();
      stopDaemonReady = undefined;
      clearReattachTimer();
      detachStream();
      options.onClose?.();
    },
  };
}

let defaultRoute: DaemonAgentDefinitionsRoute | undefined;

export function getDaemonAgentDefinitionsRoute(): DaemonAgentDefinitionsRoute {
  if (defaultRoute) return defaultRoute;
  const owner = new AbortController();
  let stopDispose: (() => void) | undefined;
  const route = createDaemonAgentDefinitionsRoute({
    connect: async () => {
      const { authorityId } = await getElectronDaemonFilesContext();
      return (
        await getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:agent-definitions',
            authorityId,
            interfaceKind: 'desktop',
            grants: [
              CORE_AGENT_DEFINITIONS_GRANTS.read,
              CORE_AGENT_DEFINITIONS_GRANTS.write,
            ],
          },
          owner.signal,
        )
      ).client;
    },
    onDaemonReady: onElectronDaemonLeaseActive,
    canAttachStream: () => !getElectronDaemonHealth().isLatched(),
    onClose: () => {
      stopDispose?.();
      stopDispose = undefined;
      owner.abort();
      if (defaultRoute === route) defaultRoute = undefined;
    },
  });
  stopDispose = onElectronDaemonConnectionsDisposed(() => route.close());
  return (defaultRoute = route);
}

/** Test-only seam for injecting a route backed by a live test daemon. */
export function setDaemonAgentDefinitionsRouteForTests(
  route: DaemonAgentDefinitionsRoute | undefined,
): void {
  defaultRoute?.close();
  defaultRoute = route;
}
