import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Agent,
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { TunnelOpenFailureCode } from '@canopy/protocol/remote-control';
import { reserveServerPort } from '../../../lib/loopback-listeners';
import type { TunnelAddress } from '../../host/tunnel-policy';
import { TunnelOpenError, type TunnelSocket } from '../../tunnel/tunnel-socket';
import {
  classifyPreviewDestination,
  parseAuthority,
  urlPort,
  type PreviewDestination,
  type PreviewDestinationDeps,
  type PreviewRefusal,
} from './destination';

/**
 * The preview proxy (CAN-8742; docs/remote-control-protocol.md "Controller
 * proxy"): an HTTP proxy on this computer's loopback interface that one
 * paired computer's preview partition sends every request to. It answers
 * only requests that carry its Basic credential, checked on every request
 * and every CONNECT, not once per socket.
 *
 * - CONNECT (https, wss and ws, which Chromium always tunnels) is spliced
 *   to the destination after `200 Connection Established`. TLS stays end to
 *   end between the tab and the server.
 * - An absolute-form request (plain `http://`) is forwarded with its Host
 *   header unchanged, so dev servers' host checks pass, without hop-by-hop
 *   headers or the proxy credential.
 * - An upgrade outside CONNECT is spliced the same way; Chromium doesn't
 *   send one, so it is defensive.
 *
 * Where each goes is `classifyPreviewDestination`'s decision: loopback
 * travels as a tunnel stream to the paired computer, public addresses go
 * directly from here, and the rest is refused. A plain `http://` failure
 * renders a short page naming the paired computer and the port; a CONNECT
 * failure can't carry a page, so Chromium shows its own error.
 *
 * The proxy outlives the session it carries: while no session is open it
 * answers loopback requests with a page saying so, and carries them again
 * once `setTunnels` hands it the next session.
 */

/** The streams of one session; a controller's `TunnelStreamMux`. */
export interface PreviewTunnels {
  openStream(
    host: string,
    port: number,
    options: { class: 'loopback' },
  ): TunnelSocket;
}

export interface PreviewProxyOptions {
  /** The paired computer's name, for the pages the proxy shows. */
  hostName(): string;
  destinations: PreviewDestinationDeps;
  /** Opens a direct connection to a checked public address. */
  connectDirect?: (address: TunnelAddress, port: number) => Socket;
  /** Ports, counts and fixed reasons only, never URLs or payloads. */
  log?: (message: string, fields: Record<string, number | string>) => void;
}

/** What the proxy may not answer with: a reason a page explains. */
type ProxyFailure =
  | { kind: 'refused'; reason: PreviewRefusal }
  | { kind: 'open'; code: TunnelOpenFailureCode }
  | { kind: 'disconnected' }
  | { kind: 'unreachable' }
  | { kind: 'bad-request' };

/**
 * A name the proxy answers itself, with 204, once the credential checks
 * out. Nothing is looked up or dialed for it. The partition loads it right
 * after `setProxy` so it holds the credential before any WebSocket can be
 * its first request: Chromium never answers a proxy challenge for one.
 */
export const PREVIEW_WARM_UP_URL = 'http://proxy-warm-up.invalid/';

const PROXY_USER = 'preview';
const PROXY_REALM = 'Remote preview';
const KEEP_ALIVE_IDLE_MS = 15_000;
/** How long one direct address may take to connect before the next is tried. */
const DIRECT_ATTEMPT_MS = 5_000;
/** What a raw client may send before its destination is connected. */
const MAX_HELD_BYTES = 64 * 1024;

// Hop-by-hop headers (RFC 9110 7.6.1) and the proxy's own; never forwarded.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] ?? character,
  );
}

/** Headers to forward: everything but hop-by-hop ones, in their order. */
function forwardedHeaders(rawHeaders: readonly string[]): string[] {
  const named = new Set(HOP_BY_HOP);
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() !== 'connection') continue;
    for (const token of (rawHeaders[index + 1] ?? '').split(','))
      named.add(token.trim().toLowerCase());
  }
  const kept: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined || value === undefined) continue;
    if (named.has(name.toLowerCase())) continue;
    kept.push(name, value);
  }
  return kept;
}

/** `rawHeaders`' name and value pairs, as `http.request` takes them. */
function headerPairs(raw: readonly string[]): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index];
    const value = raw[index + 1];
    if (name === undefined || value === undefined) continue;
    const existing = headers[name];
    if (existing === undefined) headers[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headers[name] = [String(existing), value];
  }
  return headers;
}

/**
 * Resolves once `socket` connects. A timeout destroys it, and so does
 * `leaving`, which cancels a tunnel stream still opening.
 */
function connected(
  socket: Duplex,
  timeoutMs: number | null,
  leaving: AbortSignal,
): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const timer =
      timeoutMs === null
        ? null
        : setTimeout(() => {
            socket.destroy();
            reject(new PreviewUnreachableError());
          }, timeoutMs);
    // A destroy without an error resets a pending stream as cancelled.
    const onLeave = (): void => {
      socket.off('error', onError);
      onError(new PreviewClientLeftError());
      socket.destroy();
    };
    const onError = (error: Error): void => {
      if (timer) clearTimeout(timer);
      leaving.removeEventListener('abort', onLeave);
      socket.off('connect', onConnect);
      reject(error);
    };
    const onConnect = (): void => {
      if (timer) clearTimeout(timer);
      leaving.removeEventListener('abort', onLeave);
      socket.off('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
    leaving.addEventListener('abort', onLeave, { once: true });
  });
}

/**
 * A CONNECT or upgrade client until its destination is connected: it holds
 * what the client sends and notices the client leaving, which a paused
 * half-open socket would not show.
 */
class HeldClient {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private readonly leaving = new AbortController();
  private readonly onData = (chunk: Buffer): void => {
    this.bytes += chunk.byteLength;
    if (this.bytes > MAX_HELD_BYTES) this.socket.destroy();
    else this.chunks.push(chunk);
  };
  private readonly onGone = (): void => {
    this.leaving.abort();
  };

  constructor(private readonly socket: Duplex) {
    socket.on('data', this.onData);
    socket.once('end', this.onGone);
    socket.once('close', this.onGone);
  }

  get gone(): boolean {
    return this.leaving.signal.aborted || this.socket.destroyed;
  }

  /** Aborts when the client leaves. */
  get signal(): AbortSignal {
    return this.leaving.signal;
  }

  /** Stops holding and returns what the client sent meanwhile. */
  release(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.pause();
    return Buffer.concat(this.chunks);
  }
}

/** Keeps sockets to one destination open between requests. */
class StreamAgent extends Agent {
  constructor(private readonly dial: (host: string, port: number) => Duplex) {
    super({ keepAlive: true, timeout: KEEP_ALIVE_IDLE_MS, scheduling: 'lifo' });
  }

  override createConnection(
    options: { host?: string | null; port?: number | string | null },
    onCreate: (error: Error | null, socket: Duplex) => void,
  ): Duplex {
    const socket = this.dial(options.host ?? '', Number(options.port));
    // The agent writes the request once the stream opened; until then the
    // socket holds the writes. A refused open reaches the request as an
    // error, as a refused TCP connection does.
    onCreate(null, socket);
    return socket;
  }
}

export class RemotePreviewProxy {
  private tunnels: PreviewTunnels | null = null;
  private readonly password = randomBytes(24).toString('base64url');
  private readonly expected: Buffer;
  private readonly sockets = new Set<Duplex>();
  private readonly tunnelAgent: StreamAgent;
  private closed = false;

  private constructor(
    private readonly server: Server,
    readonly port: number,
    private readonly options: PreviewProxyOptions,
  ) {
    this.expected = Buffer.from(
      `Basic ${Buffer.from(`${PROXY_USER}:${this.password}`).toString('base64')}`,
    );
    this.tunnelAgent = new StreamAgent((host, streamPort) =>
      this.openTunnel(host, streamPort),
    );
    server.on('request', (request, response) => {
      void this.handleRequest(request, response);
    });
    server.on('connect', (request: IncomingMessage, socket: Duplex, head) => {
      void this.handleConnect(request, socket, head);
    });
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head) => {
      void this.handleUpgrade(request, socket, head);
    });
    server.on('connection', (socket: Socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  /** Listens on a free port of `127.0.0.1`. */
  static async start(
    options: PreviewProxyOptions,
  ): Promise<RemotePreviewProxy> {
    const server = createServer();
    // Paired computers must never reach this listener through their own
    // preview of this computer.
    reserveServerPort(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error("The preview proxy didn't get a port.");
    }
    return new RemotePreviewProxy(server, address.port, options);
  }

  /** The credential the partition answers the proxy's challenge with. */
  get credentials(): { username: string; password: string } {
    return { username: PROXY_USER, password: this.password };
  }

  /** The proxy rule for the partition's `setProxy`. */
  get proxyRules(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  /**
   * The open session's streams, or null while none is open. Streams of an
   * earlier session close with it; this only picks where new ones go.
   */
  setTunnels(tunnels: PreviewTunnels | null): void {
    this.tunnels = tunnels;
  }

  /** Stops listening and drops every connection. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.tunnels = null;
    this.tunnelAgent.destroy();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private authorized(request: IncomingMessage): boolean {
    const header = request.headers['proxy-authorization'];
    if (typeof header !== 'string') return false;
    const given = Buffer.from(header);
    return (
      given.byteLength === this.expected.byteLength &&
      timingSafeEqual(given, this.expected)
    );
  }

  private log(message: string, fields: Record<string, number | string>): void {
    this.options.log?.(message, fields);
  }

  private openTunnel(host: string, port: number): Duplex {
    const tunnels = this.tunnels;
    if (!tunnels) throw new PreviewDisconnectedError();
    return tunnels.openStream(host, port, { class: 'loopback' });
  }

  private connectDirect(address: TunnelAddress, port: number): Socket {
    return (
      this.options.connectDirect?.(address, port) ??
      netConnect({ host: address.address, port, family: address.family })
    );
  }

  /**
   * A connected socket to `destination`, or why there is none. A public
   * name's checked addresses are tried in turn, never looked up again.
   * Once `leaving` aborts, nothing more is dialed and a pending dial is
   * dropped.
   */
  private async dial(
    destination: Exclude<PreviewDestination, { kind: 'refuse' }>,
    leaving: AbortSignal,
  ): Promise<Duplex> {
    if (leaving.aborted) throw new PreviewClientLeftError();
    if (destination.kind === 'tunnel')
      return connected(
        this.openTunnel(destination.host, destination.port),
        null,
        leaving,
      );
    let failure: Error = new PreviewUnreachableError();
    for (const address of destination.addresses) {
      if (leaving.aborted) break;
      try {
        return await connected(
          this.connectDirect(address, destination.port),
          DIRECT_ATTEMPT_MS,
          leaving,
        );
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw failure;
  }

  private failureOf(error: unknown): ProxyFailure {
    if (error instanceof TunnelOpenError)
      return { kind: 'open', code: error.code };
    if (error instanceof PreviewDisconnectedError)
      return { kind: 'disconnected' };
    return { kind: 'unreachable' };
  }

  private failurePage(failure: ProxyFailure, port: number | null): string {
    const host = escapeHtml(this.options.hostName());
    const portText = port === null ? '' : String(port);
    const message = ((): string => {
      switch (failure.kind) {
        case 'refused':
          switch (failure.reason) {
            case 'local-network':
              return `Preview tabs open ${host}'s localhost and internet addresses only, not addresses on a local network.`;
            case 'not-found':
              return "This address couldn't be found.";
            case 'not-allowed':
              return "Preview tabs can't open this address.";
          }
          break;
        case 'open':
          switch (failure.code) {
            case 'refused':
            case 'unreachable':
              return `Nothing is listening on port ${portText} on ${host}.`;
            case 'policy':
              return `${host} doesn't allow previewing port ${portText}.`;
            case 'limit':
              return `${host} is limiting preview traffic right now. Try again in a moment.`;
            case 'unavailable':
              return `${host} isn't offering web preview right now.`;
          }
          break;
        case 'disconnected':
          return `This computer isn't connected to ${host} right now.`;
        case 'unreachable':
          return "This address didn't answer.";
        case 'bad-request':
          return "Preview tabs can't open this address.";
      }
      return "Preview tabs can't open this address.";
    })();
    return `<!doctype html><html><head><meta charset="utf-8"><title>Couldn't open this page</title><meta name="color-scheme" content="light dark"><style>body{font:14px system-ui,sans-serif;margin:48px auto;max-width:520px;padding:0 16px;line-height:1.5}h1{font-size:18px;font-weight:600}</style></head><body><h1>Couldn't open this page</h1><p>${message}</p></body></html>`;
  }

  private respondFailure(
    response: ServerResponse,
    failure: ProxyFailure,
    port: number | null,
  ): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const body = this.failurePage(failure, port);
    response.writeHead(502, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
    });
    response.end(body);
  }

  /** Answers a raw socket (CONNECT or upgrade) with a status and closes it. */
  private rejectSocket(socket: Duplex, status: number, reason: string): void {
    const extra =
      status === 407
        ? `Proxy-Authenticate: Basic realm="${PROXY_REALM}"\r\n`
        : '';
    socket.end(
      `HTTP/1.1 ${String(status)} ${reason}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`,
    );
    socket.once('error', () => undefined);
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.authorized(request)) {
      response.writeHead(407, {
        'proxy-authenticate': `Basic realm="${PROXY_REALM}"`,
        'content-length': '0',
      });
      response.end();
      return;
    }
    // Chromium sends the absolute form a proxy gets, exactly as loaded.
    if (request.url === PREVIEW_WARM_UP_URL) {
      request.resume();
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? '');
    } catch {
      this.respondFailure(response, { kind: 'bad-request' }, null);
      return;
    }
    const port = urlPort(url);
    if (url.protocol !== 'http:' || port === null) {
      this.respondFailure(response, { kind: 'bad-request' }, null);
      return;
    }
    // A response closed before it finished means the client left.
    const leaving = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) leaving.abort();
    });
    const destination = await classifyPreviewDestination(
      url.hostname,
      port,
      this.options.destinations,
    );
    if (leaving.signal.aborted) return;
    if (destination.kind === 'refuse') {
      this.log('Preview request refused', { port, reason: destination.reason });
      this.respondFailure(
        response,
        { kind: 'refused', reason: destination.reason },
        port,
      );
      return;
    }
    const headers = headerPairs(forwardedHeaders(request.rawHeaders));
    // The body arrives decoded. Frame it again: Node sends a DELETE or
    // OPTIONS body unframed unless told it is chunked.
    if (request.headers['transfer-encoding'] !== undefined)
      headers['transfer-encoding'] = 'chunked';
    const path = `${url.pathname}${url.search}`;
    let direct: Duplex | null = null;
    if (destination.kind === 'direct') {
      try {
        direct = await this.dial(destination, leaving.signal);
      } catch (error) {
        this.respondFailure(response, this.failureOf(error), port);
        return;
      }
      if (leaving.signal.aborted) {
        direct.destroy();
        return;
      }
    }
    const connection = direct;
    let upstream: ClientRequest;
    try {
      upstream =
        destination.kind === 'tunnel'
          ? httpRequest({
              host: destination.host,
              port,
              method: request.method,
              path,
              headers,
              setHost: false,
              agent: this.tunnelAgent,
            })
          : httpRequest({
              method: request.method,
              path,
              headers,
              setHost: false,
              // No agent: Node ignores `createConnection` when given one,
              // `false` included, and would dial the name again.
              createConnection: () => connection ?? undefined,
            });
    } catch (error) {
      this.respondFailure(response, this.failureOf(error), port);
      return;
    }
    upstream.on('response', (answer: IncomingMessage) => {
      response.writeHead(
        answer.statusCode ?? 502,
        answer.statusMessage,
        forwardedHeaders(answer.rawHeaders),
      );
      answer.pipe(response);
      answer.once('error', () => response.destroy());
    });
    upstream.on('error', (error) => {
      if (destination.kind === 'tunnel' && error instanceof TunnelOpenError)
        this.log('Preview stream not opened', { port, code: error.code });
      this.respondFailure(response, this.failureOf(error), port);
    });
    response.once('close', () => {
      if (!response.writableFinished) upstream.destroy();
    });
    if (leaving.signal.aborted) upstream.destroy();
    else request.pipe(upstream);
  }

  private async handleConnect(
    request: IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): Promise<void> {
    client.once('error', () => undefined);
    if (!this.authorized(request)) {
      this.rejectSocket(client, 407, 'Proxy Authentication Required');
      return;
    }
    const authority = parseAuthority(request.url ?? '');
    if (!authority) {
      this.rejectSocket(client, 400, 'Bad Request');
      return;
    }
    const held = new HeldClient(client);
    const destination = await classifyPreviewDestination(
      authority.host,
      authority.port,
      this.options.destinations,
    );
    if (held.gone) return;
    if (destination.kind === 'refuse') {
      this.log('Preview connection refused', {
        port: authority.port,
        reason: destination.reason,
      });
      this.rejectSocket(client, 403, 'Forbidden');
      return;
    }
    await this.splice(
      client,
      held,
      destination,
      head,
      'HTTP/1.1 200 Connection Established\r\n\r\n',
    );
  }

  private async handleUpgrade(
    request: IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): Promise<void> {
    client.once('error', () => undefined);
    if (!this.authorized(request)) {
      this.rejectSocket(client, 407, 'Proxy Authentication Required');
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? '');
    } catch {
      this.rejectSocket(client, 400, 'Bad Request');
      return;
    }
    const port = urlPort(url);
    if ((url.protocol !== 'http:' && url.protocol !== 'ws:') || port === null) {
      this.rejectSocket(client, 400, 'Bad Request');
      return;
    }
    const held = new HeldClient(client);
    const destination = await classifyPreviewDestination(
      url.hostname,
      port,
      this.options.destinations,
    );
    if (held.gone) return;
    if (destination.kind === 'refuse') {
      this.rejectSocket(client, 403, 'Forbidden');
      return;
    }
    const kept = forwardedHeaders(request.rawHeaders);
    // An upgrade names itself in Connection and Upgrade; keep those two.
    const upgrade = request.headers.upgrade;
    const lines = [
      `${request.method ?? 'GET'} ${url.pathname}${url.search} HTTP/1.1`,
    ];
    for (let index = 0; index + 1 < kept.length; index += 2)
      lines.push(`${kept[index] ?? ''}: ${kept[index + 1] ?? ''}`);
    lines.push('Connection: Upgrade');
    if (typeof upgrade === 'string') lines.push(`Upgrade: ${upgrade}`);
    const requestHead = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`);
    await this.splice(
      client,
      held,
      destination,
      Buffer.concat([requestHead, head]),
      null,
    );
  }

  /**
   * Connects to `destination`, sends `first` there, then copies bytes both
   * ways until either side closes. `answer` goes to the client once the
   * destination is connected.
   */
  private async splice(
    client: Duplex,
    held: HeldClient,
    destination: Exclude<PreviewDestination, { kind: 'refuse' }>,
    first: Buffer,
    answer: string | null,
  ): Promise<void> {
    let upstream: Duplex;
    try {
      upstream = await this.dial(destination, held.signal);
    } catch (error) {
      if (held.gone) return;
      const failure = this.failureOf(error);
      if (failure.kind === 'open')
        this.log('Preview stream not opened', {
          port: destination.port,
          code: failure.code,
        });
      this.rejectSocket(client, 502, 'Bad Gateway');
      return;
    }
    const early = held.release();
    if (held.gone) {
      upstream.destroy();
      return;
    }
    upstream.once('error', () => client.destroy());
    client.once('error', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    client.once('close', () => upstream.destroy());
    if (answer !== null) client.write(answer);
    const opening = Buffer.concat([first, early]);
    if (opening.byteLength > 0) upstream.write(opening);
    client.pipe(upstream);
    upstream.pipe(client);
  }
}

/** No session to the paired computer is open. */
class PreviewDisconnectedError extends Error {
  constructor() {
    super('Not connected to the other computer.');
    this.name = 'PreviewDisconnectedError';
  }
}

/** The client left before its destination was connected. */
class PreviewClientLeftError extends Error {
  constructor() {
    super('The client left.');
    this.name = 'PreviewClientLeftError';
  }
}

/** A direct destination had no address to dial. */
class PreviewUnreachableError extends Error {
  constructor() {
    super('The address did not answer.');
    this.name = 'PreviewUnreachableError';
  }
}
