import { duplexPair } from 'node:stream';

import { CanopyTransportError } from './codec';
import {
  createCanopyFramedConnection,
  type CanopyFramedConnectionOptions,
} from './connection';
import type { CanopyFramedConnection } from './types';

export interface CanopyInMemoryFramedPairOptions {
  readonly secret?: string;
  readonly dataRootHash?: string;
  readonly clientSecret?: string;
  readonly clientDataRootHash?: string;
  readonly maxFrameBytes?: number;
  readonly maxMessageBytes?: number;
  readonly maxBufferedMessages?: number;
  readonly maxBufferedBytes?: number;
}

export interface CanopyFramedPair {
  readonly client: CanopyFramedConnection;
  readonly server: CanopyFramedConnection;
  readonly clientWire: { write(chunk: Uint8Array): unknown };
  readonly loseNextReply?: () => void;
}

const DEFAULT_DATA_ROOT_HASH = '0'.repeat(64);

export async function createInMemoryFramedPair(
  options: CanopyInMemoryFramedPairOptions = {},
): Promise<CanopyFramedPair> {
  const [clientWire, serverWire] = duplexPair();
  const secret = options.secret ?? 'in-memory-secret';
  const dataRootHash = options.dataRootHash ?? DEFAULT_DATA_ROOT_HASH;
  const shared: Omit<CanopyFramedConnectionOptions, 'role' | 'auth'> = {
    maxFrameBytes: options.maxFrameBytes,
    maxMessageBytes: options.maxMessageBytes,
    peerMaxMessageBytes: options.maxMessageBytes,
    maxBufferedMessages: options.maxBufferedMessages,
    maxBufferedBytes: options.maxBufferedBytes,
  };
  const endBoth = (error: unknown): never => {
    clientWire.end();
    serverWire.end();
    throw error;
  };
  const [client, server] = await Promise.allSettled([
    createCanopyFramedConnection(clientWire, {
      ...shared,
      role: 'client',
      auth: {
        secret: options.clientSecret ?? secret,
        dataRootHash: options.clientDataRootHash ?? dataRootHash,
      },
    }).catch(endBoth),
    createCanopyFramedConnection(serverWire, {
      ...shared,
      role: 'server',
      auth: { secret, dataRootHash },
    }).catch(endBoth),
  ]);
  if (client.status === 'rejected') {
    if (server.status === 'fulfilled') server.value.close();
    throw toTransportError(client.reason);
  }
  if (server.status === 'rejected') {
    client.value.close();
    throw toTransportError(server.reason);
  }
  return { client: client.value, server: server.value, clientWire };
}

function toTransportError(reason: unknown): CanopyTransportError {
  return reason instanceof CanopyTransportError
    ? reason
    : new CanopyTransportError({
        kind: 'internal',
        message: 'In-memory pair failed.',
        retry: { kind: 'never' },
      });
}
