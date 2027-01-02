import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';

export const PEER_SECRET = 'socket-peer-secret';
export const PEER_AUTH = { secret: PEER_SECRET, dataRootHash: 'a'.repeat(64) };
export const PEER_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export async function within<T>(promise: Promise<T>): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(resolve, 2_000, 'timeout');
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export type PeerScript = 'auth' | 'silent' | 'drop';
export interface SocketPeer {
  readonly kind: 'socket' | 'pipe';
  readonly path: string;
  readonly accepted: readonly Socket[];
  next(): Promise<CanopyFramedConnection>;
  allClosed(): Promise<boolean>;
  close(): Promise<void>;
}

export async function listenSocketPeer(
  script: PeerScript = 'auth',
): Promise<SocketPeer> {
  const kind = process.platform === 'win32' ? 'pipe' : 'socket';
  const dir = kind === 'socket' ? mkdtempSync('/tmp/ccn-') : undefined;
  const path = dir ? join(dir, 's') : `\\\\.\\pipe\\ccn-${randomUUID()}`;
  const accepted: Socket[] = [];
  const ready: Promise<CanopyFramedConnection>[] = [];
  const awaitingClose = new Set<Socket>();
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.on('error', () => {});
    if (script === 'drop') socket.destroy();
    if (script === 'silent') socket.resume();
    if (script !== 'auth') return;
    const connection = createCanopyFramedConnection(socket, {
      role: 'server',
      auth: PEER_AUTH,
      maxFrameBytes: PEER_MAX_FRAME_BYTES,
    });
    connection.catch(() => {});
    ready.push(connection);
  });
  server.listen(path);
  await once(server, 'listening');
  const closed = (socket: Socket): Promise<unknown> =>
    socket.closed ? Promise.resolve() : once(socket, 'close');
  return {
    kind,
    path,
    accepted,
    async next(): Promise<CanopyFramedConnection> {
      for (let i = 0; i < 400 && !ready.length; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      const connection = ready.shift();
      if (!connection) throw new Error('No connection was accepted.');
      return connection;
    },
    async allClosed(): Promise<boolean> {
      await Promise.all(
        accepted.map((socket) => {
          awaitingClose.add(socket);
          return closed(socket).finally(() => awaitingClose.delete(socket));
        }),
      );
      return true;
    },
    async close(): Promise<void> {
      const leaked = [...awaitingClose]
        .filter((socket) => !socket.closed)
        .map((socket) => ({
          destroyed: socket.destroyed,
          readableEnded: socket.readableEnded,
          writableEnded: socket.writableEnded,
          bytesRead: socket.bytesRead,
          bytesWritten: socket.bytesWritten,
        }));
      accepted.forEach((socket) => socket.destroy());
      server.close();
      await Promise.all([once(server, 'close'), ...accepted.map(closed)]);
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (leaked.length > 0) {
        throw new Error(
          `Socket peer teardown while allClosed() was still waiting: ${JSON.stringify(leaked)}`,
        );
      }
    },
  };
}
