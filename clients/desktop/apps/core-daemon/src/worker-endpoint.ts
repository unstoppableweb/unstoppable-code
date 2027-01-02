import { once } from 'node:events';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import type {
  PlatformEndpointListener,
  PlatformEndpointServices,
} from '@canopy/core-runtime';
import {
  acceptCanopyFramedConnections,
  type CanopyControlPlaneConnectionOptions,
} from '@canopy/core-runtime/node';
import {
  CANOPY_MAX_MESSAGE_BYTES,
  createCanopyFramedConnection,
  type CanopyFramedAuthOptions,
  type CanopyFramedConnection,
} from '@canopy/core-transport';

export interface DaemonWorkerEndpoint {
  readonly path: string;
  close(): Promise<void>;
}

function workerBindingConnection(
  connection: CanopyControlPlaneConnectionOptions = {},
): CanopyControlPlaneConnectionOptions {
  const maxMessageBytes =
    connection.maxMessageBytes ?? CANOPY_MAX_MESSAGE_BYTES;
  return {
    ...connection,
    maxMessageBytes,
    peerMaxMessageBytes: connection.peerMaxMessageBytes ?? maxMessageBytes,
  };
}

export function daemonWorkerEndpointAddress(
  endpoints: PlatformEndpointServices,
  dataRoot: string,
  endpointName: string,
): string {
  return endpoints.address({ dataRoot, endpointName }).path;
}

export async function listenDaemonWorkerEndpoint(options: {
  readonly endpoints: PlatformEndpointServices;
  readonly dataRoot: string;
  readonly endpointName: string;
  readonly auth: CanopyFramedAuthOptions;
  readonly connection?: CanopyControlPlaneConnectionOptions;
  readonly onConnection: (connection: CanopyFramedConnection) => void;
}): Promise<DaemonWorkerEndpoint> {
  const { endpoints, dataRoot, endpointName } = options;
  const bound =
    endpoints.semantics === 'filesystem-socket'
      ? await endpoints.bind(endpoints.address({ dataRoot, endpointName }))
      : await endpoints.bind(endpoints.address({ dataRoot, endpointName }));
  if (bound.kind !== 'bound') throw new Error('Worker endpoint unavailable.');
  const listener: PlatformEndpointListener<{ readonly path: string }> =
    bound.listener;
  acceptCanopyFramedConnections({
    listener,
    auth: options.auth,
    connection: workerBindingConnection(options.connection),
    onConnection: options.onConnection,
  });
  return { path: listener.address.path, close: () => listener.close() };
}

export function authenticateDaemonWorkerStream(
  stream: Duplex,
  auth: CanopyFramedAuthOptions,
  connection?: CanopyControlPlaneConnectionOptions,
): Promise<CanopyFramedConnection> {
  return createCanopyFramedConnection(stream, {
    ...workerBindingConnection(connection),
    role: 'client',
    auth,
  });
}

export async function connectDaemonWorkerEndpoint(options: {
  readonly path: string;
  readonly auth: CanopyFramedAuthOptions;
  readonly signal?: AbortSignal;
  readonly connection?: CanopyControlPlaneConnectionOptions;
}): Promise<CanopyFramedConnection> {
  const socket = createConnection({ path: options.path });
  socket.on('error', () => undefined);
  const abandon = (): void => {
    socket.destroy();
  };
  options.signal?.addEventListener('abort', abandon, { once: true });
  try {
    await once(socket, 'connect', { signal: options.signal });
    return await authenticateDaemonWorkerStream(
      socket,
      options.auth,
      options.connection,
    );
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abandon);
  }
}
