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
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
  onElectronDaemonLeaseActive,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

type DaemonSession = ElectronDaemonSession<ElectronDaemonClient>;

/** Whether a session's manifest offers this desktop the Agent definitions. */
function offersAgentDefinitions(client: {
  readonly manifest: { has(kind: 'operations', name: string): boolean };
}): boolean {
  return client.manifest.has('operations', 'core.agentDefinitions.list');
}

/**
 * Platforms routing all 10 `core.agentDefinitions.*` ops to core-daemon:
 * proven peer only (Windows main too since CAN-5771 D19). core-daemon is the
 * only writer of agent-models.json (CAN-9909): an unselected host, or an
 * attached desktop the daemon offers none of the ops, fails closed as
 * unavailable and never reads or writes the file in process. A session that
 * attached before the owner handover is replaced once (reprobe naming it).
 */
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
export interface DaemonAgentDefinitionsRouteOptions {
  readonly connect: () => Promise<AgentDefinitionsDaemonClient>;
  readonly reattachDelayMs?: number;
  readonly selectDaemon?: () => boolean;
  readonly onClose?: () => void;
  readonly onDaemonReady?: (listener: () => void) => () => void;
  readonly canAttachStream?: () => boolean;
  /**
   * Called when the daemon refuses an Agent definition operation on this
   * session (an attached, non-peer desktop). Once this process is the
   * launching peer (CAN-6986 owner handover) it replaces the session that
   * attached before the handover and resolves the replacement's client, on
   * which the call is sent once more; null when no re-attach can help.
   */
  readonly reattachAsPeer?: () => Promise<AgentDefinitionsDaemonClient | null>;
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

const MAX_REATTACH_MS = 30_000;
const UNAVAILABLE = {
  kind: 'unavailable',
  message: 'The Agent service is unavailable. Try again in a moment.',
  retry: { kind: 'same_request', delayMs: 1_000 },
} as const;
const isOperationRefusal = (e: unknown): boolean =>
  e instanceof CanopyClientError && e.payload.kind === 'capability_unavailable';
/** A call its session's replacement or close cut short: never surfaced raw. */
const isCancelled = (e: unknown): boolean =>
  (e instanceof CanopyClientError || e instanceof CanopyOperationError) &&
  e.payload.kind === 'cancelled';
/** The fail-closed answer wherever core-daemon can't serve the operation. */
const unavailable = (): CanopyClientError => new CanopyClientError(UNAVAILABLE);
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
  const reattachAsPeer =
    options.reattachAsPeer ??
    ((): Promise<AgentDefinitionsDaemonClient | null> => Promise.resolve(null));
  type Attempt<T> = (
    client: AgentDefinitionsDaemonClient,
  ) => Promise<{ readonly refused: true } | { readonly value: T }>;
  /**
   * Runs one attempt; on a refusal (the session is not the proven peer) asks
   * for one replacement session after the owner handover and runs the call
   * once more on it. Still refused, or no replacement: unavailable, never
   * answered or written in process. Two attempts at most.
   */
  const withPeerSession = async <T>(
    connectFirst: () => Promise<AgentDefinitionsDaemonClient>,
    attempt: Attempt<T>,
  ): Promise<T> => {
    const first = await attempt(await connectFirst());
    if ('value' in first) return first.value;
    const replacement = await reattachAsPeer().catch(() => null);
    if (replacement === null || closed) throw unavailable();
    markDaemonReady();
    const second = await attempt(replacement);
    if ('value' in second) return second.value;
    throw unavailable();
  };
  const sendQuery = async <K extends QName>(
    op: K,
    params: QIn<K>,
    callOptions: QOpts | undefined,
  ): Promise<QOut<K>> => {
    if (!selectDaemon()) throw unavailable();
    return withPeerSession<QOut<K>>(
      async () => {
        const client = await options.connect().catch((error: unknown) => {
          throw new CanopyOperationError(UNAVAILABLE, error);
        });
        markDaemonReady();
        return client;
      },
      async (client) => {
        try {
          return {
            value: await client.query(
              op,
              projectParams(op, params),
              callOptions,
            ),
          };
        } catch (error) {
          // An attached (non-peer) desktop is refused the read.
          if (isOperationRefusal(error)) return { refused: true };
          if (isCancelled(error)) throw unavailable();
          throw error;
        }
      },
    );
  };
  const sendWrite = async <K extends IName>(
    op: K,
    params: IIn<K>,
    callOptions: IOpts | undefined,
  ): Promise<IOut<K>> => {
    if (!selectDaemon()) throw unavailable();
    return withPeerSession<IOut<K>>(
      async () => {
        let client: AgentDefinitionsDaemonClient;
        try {
          client = await options.connect();
        } catch {
          throw unavailable();
        }
        markDaemonReady();
        return client;
      },
      async (client) => {
        // An attached (non-peer) desktop is not offered the write: unsent.
        if (!client.manifest.has('operations', op)) return { refused: true };
        try {
          return {
            value: await client.instruction(
              op,
              projectParams(op, params),
              callOptions,
            ),
          };
        } catch (error) {
          if (isCancelled(error)) throw unavailable();
          throw error;
        }
      },
    );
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

  return {
    list: (p = {}, o) => sendQuery('core.agentDefinitions.list', p, o),
    get: (p, o) => sendQuery('core.agentDefinitions.get', p, o),
    save: (p, o) => sendWrite('core.agentDefinitions.save', p, o),
    delete: (p, o) => sendWrite('core.agentDefinitions.delete', p, o),
    detectPublic: (p, o) =>
      sendQuery('core.agentDefinitions.detectPublic', p, o),
    importPublic: (p, o) =>
      sendWrite('core.agentDefinitions.importPublic', p, o),
    importReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.importReadiness', p, o),
    publicImportReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.publicImportReadiness', p, o),
    uninstallPublic: (p, o) =>
      sendWrite('core.agentDefinitions.uninstallPublic', p, o),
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
  const caller = async (): Promise<CanopyCallerDescriptor> => ({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:agent-definitions',
    authorityId: (await getElectronDaemonFilesContext()).authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_AGENT_DEFINITIONS_GRANTS.read,
      CORE_AGENT_DEFINITIONS_GRANTS.write,
    ],
  });
  // The session this route last used, and the replacements made after the
  // owner handover: their handshake carries the peer proof, so a refusal on
  // one is final and never replaced again. A plain attach is never final: on
  // the shared events lane the pool can hand back a view of a socket that
  // handshook before the handover.
  let current: DaemonSession | undefined;
  const finalSessions = new WeakSet<object>();
  const route = createDaemonAgentDefinitionsRoute({
    connect: async () => {
      const session = await getElectronDaemonConnections().get(
        await caller(),
        owner.signal,
      );
      current = session;
      return session.client;
    },
    // CAN-10353 pattern (daemon-provider-auth-route.ts, same shared lane): a
    // reopened desktop can attach to a surviving daemon before the CAN-6986
    // owner handover adopts the peer credential. Once this process is the
    // launching peer, replace that session (closing a view would leave the
    // shared socket and its pre-handover handshake in place), once more if
    // the pool hands back a view opened before the handover.
    reattachAsPeer: async () => {
      const stale = current;
      if (
        stale === undefined ||
        finalSessions.has(stale) ||
        peekElectronDaemonHost()?.owner.hasSpawned() !== true
      )
        return null;
      const descriptor = await caller();
      const replace = async (
        session: DaemonSession,
      ): Promise<DaemonSession | null> => {
        try {
          return await getElectronDaemonConnections().get(
            descriptor,
            owner.signal,
            { reprobe: true, replacing: [session] },
          );
        } catch (error) {
          // Another call still holds the stale session: the next one
          // replaces it. Unavailable until then.
          if (isCancelled(error)) return null;
          throw error;
        }
      };
      let entry = await replace(stale);
      if (entry !== null && !offersAgentDefinitions(entry.client))
        entry = await replace(entry);
      if (entry === null) return null;
      finalSessions.add(entry);
      current = entry;
      return entry.client;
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
