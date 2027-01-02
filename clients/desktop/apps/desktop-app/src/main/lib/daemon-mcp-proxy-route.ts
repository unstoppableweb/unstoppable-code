import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  MCP_PROXY_HOST_PEER_GRANT,
  type CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type McpProxyHostReply,
  type McpProxyHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  createMcpProxyHostResponder,
  type McpProxyHostResponder,
} from '../mcp/mcp-proxy-host-responder';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_MCP_PROXY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const CLIENT_ID = 'electron-main:mcp-proxy';
const CONSUMER = 'catalog_mcp_curated';
const OP_GET_STATE = 'core.catalog.mcpServer.proxy.getState' as const;
const OP_APPLY_PORT = 'core.catalog.mcpServer.proxy.applyPort' as const;
const OP_HOST_REQUESTS = 'core.catalog.mcpServer.proxyHost.requests' as const;
const OP_HOST_RESPOND = 'core.catalog.mcpServer.proxyHost.respond' as const;

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonMcpProxy(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_MCP_PROXY_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function unavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpServer.proxy.unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function proxyCaller(authorityId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: CLIENT_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      CATALOG_GRANTS.read,
      CATALOG_GRANTS.write,
      MCP_PROXY_HOST_PEER_GRANT,
    ],
  };
}

type ProxySession = ElectronDaemonSession<ElectronDaemonClient>;

interface ActiveBridge {
  readonly session: ProxySession;
  readonly responder: McpProxyHostResponder;
  readonly close: () => void;
}

let activeBridge: ActiveBridge | undefined;
let openingBridge: Promise<ProxySession> | undefined;

function detachBridge(): void {
  const current = activeBridge;
  activeBridge = undefined;
  if (current) {
    current.responder.stop();
    current.close();
  }
}

const NOT_REACHED = 'The MCP proxy service could not be reached.';

async function acquireSession(operation: string): Promise<ProxySession> {
  if (!selectDaemonMcpProxy()) {
    throw unavailableError(
      'The MCP proxy service is unavailable on this host.',
    );
  }
  getElectronDaemonHealth().setConsumerEnabled(CONSUMER, true);
  let filesContext: { authorityId: string; canonicalDataRoot: string };
  try {
    filesContext = await getElectronDaemonFilesContext();
  } catch {
    throw unavailableError(NOT_REACHED);
  }
  if (!(await isSameDataRoot(filesContext.canonicalDataRoot, getDataDir()))) {
    throw unavailableError(
      'The MCP proxy service is bound to a different data directory.',
    );
  }
  let session: ProxySession;
  try {
    session = await getElectronDaemonConnections().get(
      proxyCaller(filesContext.authorityId),
      owner.signal,
    );
  } catch {
    throw unavailableError(NOT_REACHED);
  }
  const manifest = session.client.manifest;
  if (
    !manifest.has('operations', operation) ||
    !manifest.has('streams', OP_HOST_REQUESTS) ||
    !manifest.has('operations', OP_HOST_RESPOND)
  ) {
    throw unavailableError(
      'The running MCP proxy service does not offer this operation.',
    );
  }
  return session;
}

const live = (session: ProxySession): boolean =>
  !session.signal.aborted && !session.client.signal.aborted;

async function ensureBridge(operation: string): Promise<ProxySession> {
  const session = await acquireSession(operation);
  if (activeBridge?.session === session && live(session)) return session;
  if (openingBridge) {
    const pending = await openingBridge.catch(() => undefined);
    if (pending && activeBridge?.session === pending && live(pending))
      return pending;
  }
  const open = (async (): Promise<ProxySession> => {
    detachBridge();
    const responder = createMcpProxyHostResponder();
    const handle = await session.client.openStream(OP_HOST_REQUESTS, {
      cursor: null,
    });
    if (!live(session)) {
      responder.stop();
      handle.close();
      throw unavailableError(NOT_REACHED);
    }
    const clientSignal = session.client.signal;
    const onAbort = (): void => {
      if (activeBridge?.session === session) detachBridge();
    };
    session.signal.addEventListener('abort', onAbort, { once: true });
    clientSignal.addEventListener('abort', onAbort, { once: true });
    let attached = false;
    let endedWhileAttaching = false;
    const held: McpProxyHostRequest[] = [];
    const serve = (request: McpProxyHostRequest): void => {
      void responder.handle(
        request,
        async (reply: McpProxyHostReply, deadlineAtMs: number) => {
          if (!live(session)) return;
          await session.client.instruction(
            OP_HOST_RESPOND,
            {
              reply,
              _meta: { deadlineAt: new Date(deadlineAtMs).toISOString() },
            },
            { signal: session.client.signal },
          );
        },
      );
    };
    const unsubscribe = handle.onFrame((frame) => {
      if (!attached) {
        if (frame.kind === 'end') endedWhileAttaching = true;
        else held.push(frame.item);
        return;
      }
      if (activeBridge?.session !== session) return;
      if (frame.kind === 'end') {
        detachBridge();
        return;
      }
      serve(frame.item);
    });
    const close = (): void => {
      session.signal.removeEventListener('abort', onAbort);
      clientSignal.removeEventListener('abort', onAbort);
      unsubscribe();
      handle.close();
    };
    if (endedWhileAttaching) {
      responder.stop();
      close();
      throw unavailableError(NOT_REACHED);
    }
    activeBridge = { session, responder, close };
    attached = true;
    for (const request of held.splice(0)) serve(request);
    return session;
  })();
  openingBridge = open;
  try {
    return await open;
  } catch (error) {
    throw error instanceof CanopyOperationError
      ? error
      : unavailableError(NOT_REACHED);
  } finally {
    if (openingBridge === open) openingBridge = undefined;
  }
}

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError)
    return new CanopyOperationError(error.payload, error);
  return unavailableError(NOT_REACHED);
}

async function callDaemon<T>(
  operation: string,
  run: (session: ProxySession) => Promise<T>,
): Promise<T> {
  const session = await ensureBridge(operation);
  try {
    return await run(session);
  } catch (error) {
    if (daemonUnreachableReason(error)) detachBridge();
    throw toOperationError(error);
  }
}

export function createDaemonMcpProxyHandlers(): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      [OP_GET_STATE]: (_params, context) =>
        callDaemon(OP_GET_STATE, (session) =>
          session.client.query(OP_GET_STATE, {}, { signal: context.signal }),
        ),
    },
    instructions: {
      [OP_APPLY_PORT]: ({ port }, context) =>
        callDaemon(OP_APPLY_PORT, (session) => {
          context.markDispatched?.();
          return session.client.instruction(
            OP_APPLY_PORT,
            { port },
            { signal: context.signal },
          );
        }),
    },
  };
}
