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
import { isReadLeaseLost } from './daemon-read-lease';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { isLeaseRefusal } from './electron-daemon-worktree-access';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

type DaemonSession = ElectronDaemonSession<ElectronDaemonClient>;

function offersAgentDefinitions(client: {
  readonly manifest: { has(kind: 'operations', name: string): boolean };
}): boolean {
  return client.manifest.has('operations', 'core.agentDefinitions.list');
}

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
  readonly onClose?: () => void;
  readonly onDaemonReady?: (listener: () => void) => () => void;
  readonly canAttachStream?: () => boolean;
  readonly reattachAsPeer?: () => Promise<AgentDefinitionsDaemonClient | null>;
  readonly settleAccount?: () => Promise<unknown>;
}

type QOpt<K extends QName> = (p?: QIn<K>, o?: QOpts) => Promise<QOut<K>>;
type Q<K extends QName> = (p: QIn<K>, o?: QOpts) => Promise<QOut<K>>;
type I<K extends IName> = (p: IIn<K>, o?: IOpts) => Promise<IOut<K>>;
type Removal<K extends IName> = (
  p: IIn<K>,
  o?: IOpts,
  assertCanRemove?: () => void,
) => Promise<IOut<K>>;

export interface DaemonAgentDefinitionsRoute {
  list: QOpt<'core.agentDefinitions.list'>;
  get: Q<'core.agentDefinitions.get'>;
  listAllowed(
    options?: IOpts,
  ): Promise<IOut<'core.agentDefinitions.access.list'>>;
  getAllowed: I<'core.agentDefinitions.access.get'>;
  save: I<'core.agentDefinitions.save'>;
  delete: Removal<'core.agentDefinitions.delete'>;
  detectPublic: Q<'core.agentDefinitions.detectPublic'>;
  importPublic: I<'core.agentDefinitions.importPublic'>;
  importReadiness: Q<'core.agentDefinitions.importReadiness'>;
  publicImportReadiness: Q<'core.agentDefinitions.publicImportReadiness'>;
  uninstallPublic: Removal<'core.agentDefinitions.uninstallPublic'>;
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

export function selectDaemonAgentDefinitions(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_AGENT_DEFINITIONS_PLATFORMS[platform];
}

export function unwrapAgentDefinitionsError(error: unknown): never {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    throw new Error(error.payload.message);
  }
  throw error;
}

const REATTACH_MS = 500;
const MAX_REATTACH_MS = 30_000;
const UNAVAILABLE = {
  kind: 'unavailable',
  message: 'The Agent service is unavailable. Try again in a moment.',
  retry: { kind: 'same_request', delayMs: 1_000 },
} as const;
const isOperationRefusal = (e: unknown): boolean =>
  e instanceof CanopyClientError && e.payload.kind === 'capability_unavailable';
const isCancelled = (e: unknown): boolean =>
  (e instanceof CanopyClientError || e instanceof CanopyOperationError) &&
  e.payload.kind === 'cancelled';
const unavailable = (): CanopyClientError => new CanopyClientError(UNAVAILABLE);
const isTerminalRefusal = (e: unknown): boolean =>
  e instanceof CanopyClientError &&
  (e.payload.kind === 'capability_unavailable' ||
    e.payload.kind === 'permission_denied');

export function createDaemonAgentDefinitionsRoute(
  options: DaemonAgentDefinitionsRouteOptions,
): DaemonAgentDefinitionsRoute {
  const { canAttachStream = (): boolean => true } = options;
  const listeners = new Set<(item: EventItem) => void>();
  let daemonReadySeen = options.onDaemonReady === undefined;
  let closed = false;
  let nextDelayMs = REATTACH_MS;
  let attachedBefore = false;
  let connecting = false;
  let reattachTimer: ReturnType<typeof setTimeout> | undefined;
  let openingSignal: AbortSignal | undefined;
  let activeStream: { handle: unknown; cleanup: () => void } | undefined;
  const notifyListeners = (item: EventItem): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(item);
      } catch {}
    }
  };
  const markDaemonReady = (): void => {
    daemonReadySeen = true;
    if (!closed && listeners.size > 0 && selectDaemonAgentDefinitions())
      ensureStream();
  };
  let stopDaemonReady = options.onDaemonReady?.(() => markDaemonReady());
  const reattachAsPeer =
    options.reattachAsPeer ??
    ((): Promise<AgentDefinitionsDaemonClient | null> => Promise.resolve(null));
  type Attempt<T> = (
    client: AgentDefinitionsDaemonClient,
  ) => Promise<{ readonly refused: true } | { readonly value: T }>;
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
    if (!selectDaemonAgentDefinitions()) throw unavailable();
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
          if (isOperationRefusal(error)) return { refused: true };
          if (isCancelled(error) || isReadLeaseLost(error)) throw unavailable();
          throw error;
        }
      },
    );
  };
  const sendWrite = async <K extends IName>(
    op: K,
    params: IIn<K>,
    callOptions: IOpts | undefined,
    assertCanSend?: () => void,
  ): Promise<IOut<K>> => {
    if (!selectDaemonAgentDefinitions()) throw unavailable();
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
        if (!client.manifest.has('operations', op)) return { refused: true };
        if (
          op === 'core.agentDefinitions.access.list' ||
          op === 'core.agentDefinitions.access.get'
        )
          await options.settleAccount?.().catch(() => undefined);
        assertCanSend?.();
        try {
          return {
            value: await client.instruction(
              op,
              projectParams(op, params),
              callOptions,
            ),
          };
        } catch (error) {
          if (isCancelled(error) || isLeaseRefusal(error)) throw unavailable();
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
    if (
      !canAttach() ||
      connecting ||
      activeStream ||
      (reattachTimer !== undefined && openingSignal && !openingSignal.aborted)
    )
      return;
    clearReattachTimer();
    openingSignal = undefined;
    connecting = true;
    let suppressReattach = false;
    void options
      .connect()
      .then(async (client) => {
        if (closed || listeners.size === 0 || client.signal.aborted) return;
        openingSignal = client.signal;
        const handle = await client.openStream('core.agentDefinitions.events', {
          cursor: null,
        });
        if (closed || listeners.size === 0 || client.signal.aborted) {
          handle.close();
          return;
        }
        openingSignal = undefined;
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
        nextDelayMs = REATTACH_MS;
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
    listAllowed: (o) => sendWrite('core.agentDefinitions.access.list', {}, o),
    getAllowed: (p, o) => sendWrite('core.agentDefinitions.access.get', p, o),
    save: (p, o) => sendWrite('core.agentDefinitions.save', p, o),
    delete: (p, o, assertCanRemove) =>
      sendWrite('core.agentDefinitions.delete', p, o, assertCanRemove),
    detectPublic: (p, o) =>
      sendQuery('core.agentDefinitions.detectPublic', p, o),
    importPublic: (p, o) =>
      sendWrite('core.agentDefinitions.importPublic', p, o),
    importReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.importReadiness', p, o),
    publicImportReadiness: (p, o) =>
      sendQuery('core.agentDefinitions.publicImportReadiness', p, o),
    uninstallPublic: (p, o, assertCanRemove) =>
      sendWrite('core.agentDefinitions.uninstallPublic', p, o, assertCanRemove),
    subscribeEvents(listener): () => void {
      if (closed) return () => undefined;
      listeners.add(listener);
      if (selectDaemonAgentDefinitions()) ensureStream();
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
    settleAccount: async () => {
      if (current === undefined) return;
      const { daemonCloudAccountAdmissionIdentity } =
        await import('../canopy-cloud/daemon-account-provisioning');
      await daemonCloudAccountAdmissionIdentity(current.client);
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

export function setDaemonAgentDefinitionsRouteForTests(
  route: DaemonAgentDefinitionsRoute | undefined,
): void {
  defaultRoute?.close();
  defaultRoute = route;
}
