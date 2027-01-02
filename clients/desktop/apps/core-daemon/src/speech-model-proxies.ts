import { connect, isIP, type Socket } from 'node:net';
import { SpeechModelInstallError } from '@canopy/core-runtime/dictation';
import type { SpeechModelProxy } from '@canopy/protocol/canopy-core';
import { effectivePort, normalizeEgressHost } from './environment-proxy';

const SOCKS_CONNECT = 1;
export const PROXY_TIMEOUT_MS = 30_000;

export type SpeechModelHop =
  | { readonly kind: 'direct' }
  | { readonly kind: 'http'; readonly proxy: URL }
  | {
      readonly kind: 'socks4' | 'socks5';
      readonly host: string;
      readonly port: number;
    };

function urlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

export function speechModelHopUrl(hop: SpeechModelHop): string | null {
  if (hop.kind === 'direct') return null;
  return hop.kind === 'http'
    ? hop.proxy.origin
    : `http://${urlHost(hop.host)}:${String(hop.port)}`;
}

function withKnownSignIn(proxy: URL, known: URL | null): URL {
  return known !== null &&
    known.protocol === proxy.protocol &&
    normalizeEgressHost(known.hostname) ===
      normalizeEgressHost(proxy.hostname) &&
    effectivePort(known) === effectivePort(proxy)
    ? known
    : proxy;
}

export function speechModelHops(
  target: URL,
  proxies: readonly SpeechModelProxy[] | undefined,
  environmentProxy: () => URL | null,
): readonly (() => SpeechModelHop)[] {
  const fromEnvironment = (): SpeechModelHop => {
    const proxy = environmentProxy();
    return proxy === null ? { kind: 'direct' } : { kind: 'http', proxy };
  };
  const listed = proxies?.find(({ origin }) => origin === target.origin);
  if (!listed) return [fromEnvironment];
  if (listed.hops.length === 0)
    throw new SpeechModelInstallError(
      'network',
      "The proxy set on this computer is of a kind the speech model download can't use.",
    );
  const knownSignIn = (): URL | null => {
    try {
      return environmentProxy();
    } catch {
      return null;
    }
  };
  return listed.hops.map((hop) => (): SpeechModelHop => {
    if (hop.kind === 'direct') return fromEnvironment();
    if (hop.kind === 'socks4' || hop.kind === 'socks5')
      return { kind: hop.kind, host: hop.host, port: hop.port };
    return {
      kind: 'http',
      proxy: withKnownSignIn(
        new URL(`${hop.kind}://${urlHost(hop.host)}:${String(hop.port)}`),
        knownSignIn(),
      ),
    };
  });
}

function reader(socket: Socket): (length: number) => Promise<Buffer> {
  return async (length) => {
    for (;;) {
      const chunk: unknown = socket.read(length);
      if (Buffer.isBuffer(chunk) && chunk.length === length) return chunk;
      if (socket.readableEnded || socket.destroyed)
        throw new Error('The SOCKS proxy closed the connection.');
      await new Promise<void>((resolve, reject) => {
        const settle = (error?: Error): void => {
          socket.off('readable', onReadable);
          socket.off('end', onReadable);
          socket.off('close', onReadable);
          socket.off('error', settle);
          if (error) reject(error);
          else resolve();
        };
        const onReadable = (): void => settle();
        socket.once('readable', onReadable);
        socket.once('end', onReadable);
        socket.once('close', onReadable);
        socket.once('error', settle);
      });
    }
  };
}

function refused(): SpeechModelInstallError {
  return new SpeechModelInstallError(
    'network',
    'The SOCKS proxy refused the speech model download.',
  );
}

function portBytes(port: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(port);
  return bytes;
}

async function greetSocks5(
  socket: Socket,
  host: string,
  port: number,
): Promise<void> {
  const read = reader(socket);
  socket.write(Buffer.from([5, 1, 0]));
  const [version, method] = await read(2);
  if (version !== 5) throw refused();
  if (method !== 0)
    throw new SpeechModelInstallError(
      'network',
      "The SOCKS proxy asks for a user name and password, which the speech model download can't send.",
    );
  const name = Buffer.from(host, 'utf8');
  socket.write(
    Buffer.concat([
      Buffer.from([5, SOCKS_CONNECT, 0, 3, name.length]),
      name,
      portBytes(port),
    ]),
  );
  const [, status, , addressKind] = await read(4);
  if (status !== 0) throw refused();
  const addressLength =
    addressKind === 1 ? 4 : addressKind === 4 ? 16 : (await read(1))[0];
  await read((addressLength ?? 0) + 2);
}

async function greetSocks4(
  socket: Socket,
  host: string,
  port: number,
): Promise<void> {
  socket.write(
    Buffer.concat([
      Buffer.from([4, SOCKS_CONNECT]),
      portBytes(port),
      Buffer.from([0, 0, 0, 1, 0]),
      Buffer.from(host, 'utf8'),
      Buffer.from([0]),
    ]),
  );
  const [, status] = await reader(socket)(8);
  if (status !== 0x5a) throw refused();
}

export async function openSocksTunnel(
  hop: Extract<SpeechModelHop, { kind: 'socks4' | 'socks5' }>,
  target: URL,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Socket> {
  signal.throwIfAborted();
  const socket = connect({ host: hop.host, port: hop.port });
  const stop = (): void => {
    socket.destroy(new Error('The download was stopped.'));
  };
  const swallow = (): void => undefined;
  socket.on('error', swallow);
  signal.addEventListener('abort', stop, { once: true });
  socket.once('close', () => signal.removeEventListener('abort', stop));
  const timer = setTimeout(
    () => socket.destroy(new Error('The SOCKS proxy did not answer in time.')),
    timeoutMs,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const host = normalizeEgressHost(target.hostname);
    const port = Number(effectivePort(target));
    if (hop.kind === 'socks5') await greetSocks5(socket, host, port);
    else await greetSocks4(socket, host, port);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
