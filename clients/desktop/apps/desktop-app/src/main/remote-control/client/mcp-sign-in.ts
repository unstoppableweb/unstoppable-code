import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  McpSignInCallbackParamsSchema,
  type McpSignInCallbackParams,
  type McpSignInCallbackResult,
  type McpSignInOpenParams,
} from '../remote-protocol';
import { RpcPublicError } from '../transport/rpc-peer';
import { reserveLoopbackPort } from '../../lib/loopback-listeners';
import { MCP_OAUTH_CALLBACK_TTL_MS } from '../../mcp/oauth-attempts';
import { writeMcpOAuthCallbackPage } from '../../mcp/oauth-callback-page';
import { relayMcpSignInCallback } from '../../mcp/relayed-sign-in-callbacks';
import { errorCode, listen, loopbackPortInUse } from './account-proxy-sign-in';

/** The callback paths an MCP sign-in redirects to (`oauth-client.ts`). */
const PROXY_CALLBACK_PATH = '/oauth/callback';
const VENDOR_CALLBACK_PATH = '/callback';
const CALLBACK_PATHS: ReadonlySet<string> = new Set([
  PROXY_CALLBACK_PATH,
  VENDOR_CALLBACK_PATH,
]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

/**
 * Sign-in errors are fixed copy with no paths, so they extend
 * `RpcPublicError` and reach the computer that started the sign-in.
 */
export class McpSignInPortBusyError extends RpcPublicError {
  override readonly code = 'mcp_sign_in_port_busy';
  constructor(port: number) {
    super(
      `Port ${String(port)} on this computer is in use, so the sign-in can’t finish here. Close what is using it and try again.`,
    );
    this.name = 'McpSignInPortBusyError';
  }
}

const UNEXPECTED_PAGE_MESSAGE =
  'The other computer sent an unexpected sign-in page.';

/**
 * Where the browser comes back to, if the page the host sent is one this
 * computer opens: an https page that redirects with that sign-in's state to
 * a loopback callback, and nothing else. Null otherwise.
 */
export function mcpSignInCallbackTarget(
  params: McpSignInOpenParams,
): { port: number; path: string; localhost: boolean } | null {
  let page: URL;
  let redirect: URL;
  try {
    page = new URL(params.authorizeUrl);
    redirect = new URL(params.redirectUri);
  } catch {
    return null;
  }
  if (
    page.protocol !== 'https:' ||
    page.username !== '' ||
    page.password !== '' ||
    page.searchParams.get('redirect_uri') !== params.redirectUri ||
    page.searchParams.get('state') !== params.state
  )
    return null;
  if (
    redirect.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(redirect.hostname) ||
    redirect.username !== '' ||
    redirect.password !== '' ||
    redirect.search !== '' ||
    redirect.hash !== '' ||
    !CALLBACK_PATHS.has(redirect.pathname)
  )
    return null;
  // An http URL drops its default port 80.
  const port = redirect.port === '' ? 80 : Number(redirect.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return {
    port,
    path: redirect.pathname,
    localhost: redirect.hostname === 'localhost',
  };
}

export interface RemoteMcpSignInsOptions {
  /** Opens a page in this computer's browser. */
  openExternal: (url: string) => Promise<void>;
  /** Sends a caught redirect to the computer that started the sign-in. */
  forward: (
    callback: McpSignInCallbackParams,
  ) => Promise<McpSignInCallbackResult>;
  /** The port this computer's MCP proxy serves `/oauth/callback` on, if running. */
  proxyPort: () => Promise<number | null>;
  /** Whether something on this computer already answers on `port`. */
  portInUse?: (port: number) => Promise<boolean>;
  timeoutMs?: number;
}

interface Waiting {
  /** The controlled computer's sign-ins this one belongs to. */
  readonly owner: RemoteMcpSignIns;
  readonly state: string;
  readonly path: string;
  stop: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  /** Its callback is on its way; closing the sign-ins still ends it. */
  forwarding?: boolean;
}

interface PortListener {
  readonly port: number;
  readonly servers: Server[];
  readonly releasePort: () => void;
  readonly states: Map<string, Waiting>;
  closed: boolean;
}

export function mcpSignInCallbackFrom(
  url: URL,
  state: string,
): McpSignInCallbackParams | null {
  // Exactly as received; a malformed value is refused, never dropped.
  const value = (name: string): string | null => url.searchParams.get(name);
  const parsed = McpSignInCallbackParamsSchema.safeParse({
    state,
    code: value('code'),
    error: value('error'),
    errorDescription: value('error_description'),
    iss: value('iss'),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * MCP sign-ins a controlled computer opened in this computer's browser
 * (CAN-7788). Each catches its redirect on the loopback port the sign-in
 * names: through this computer's MCP proxy when the proxy serves that port,
 * otherwise on a listener held only while sign-ins wait there. A redirect
 * goes to the controlled computer only for a state it is waiting for, once.
 * Nothing here holds a code verifier or a token.
 */
/** Listeners by port, shared by every controlled computer's sign-ins. */
const starting = new Map<number, Promise<PortListener>>();
const listening = new Map<number, PortListener>();

export class RemoteMcpSignIns {
  private readonly waiting = new Map<string, Waiting>();
  /** Sign-ins still setting up; `end` removes one so it never opens. */
  private readonly opening = new Map<string, symbol>();

  constructor(private readonly options: RemoteMcpSignInsOptions) {}

  async open(params: McpSignInOpenParams): Promise<void> {
    const target = mcpSignInCallbackTarget(params);
    if (target === null) throw new RpcPublicError(UNEXPECTED_PAGE_MESSAGE);
    this.end(params.state);
    const opening = Symbol(params.state);
    this.opening.set(params.state, opening);
    const cancelled = (): boolean => this.opening.get(params.state) !== opening;
    const entry: Waiting = {
      owner: this,
      state: params.state,
      path: target.path,
      stop: () => undefined,
      timer: null,
    };
    let stillOpening = false;
    try {
      const proxyPort =
        target.path === PROXY_CALLBACK_PATH && !target.localhost
          ? await this.options.proxyPort().catch(() => null)
          : null;
      // Cancelled while asking: nothing is probed, bound or registered.
      if (cancelled()) throw new RpcPublicError('The sign-in was cancelled.');
      if (proxyPort === target.port) {
        entry.stop = relayMcpSignInCallback(params.state, (url) =>
          this.forward(entry, url).finally(() => entry.stop()),
        );
      } else {
        let listener = await this.listenerFor(target.port);
        // Other sign-ins on the port may have ended while this one waited.
        while (listener.closed && !cancelled())
          listener = await this.listenerFor(target.port);
        if (listener.closed)
          throw new RpcPublicError('The sign-in was cancelled.');
        const held = listener;
        entry.stop = (): void => {
          if (held.states.get(params.state) === entry)
            held.states.delete(params.state);
          if (held.states.size === 0) this.closeListener(held);
        };
        held.states.set(params.state, entry);
      }
    } finally {
      stillOpening = !cancelled();
      if (stillOpening) this.opening.delete(params.state);
    }
    // The other computer ended the sign-in while this one was setting up.
    if (!stillOpening) {
      entry.stop();
      throw new RpcPublicError('The sign-in was cancelled.');
    }
    this.track(entry);
    try {
      await this.options.openExternal(params.authorizeUrl);
    } catch (error) {
      this.end(params.state);
      throw error;
    }
  }

  /**
   * Stops catching `state`'s redirect; other sign-ins are left alone. One
   * whose callback is on its way stops once its page is sent, unless
   * `immediately` (session loss, its deadline).
   */
  end(state: string, immediately = false): void {
    this.opening.delete(state);
    const entry = this.waiting.get(state);
    if (!entry || (entry.forwarding && !immediately)) return;
    this.waiting.delete(state);
    if (entry.timer) clearTimeout(entry.timer);
    entry.stop();
  }

  /** Stops every sign-in: the session closed or the window went away. */
  closeAll(): void {
    for (const state of [...this.opening.keys(), ...this.waiting.keys()])
      this.end(state, true);
  }

  /** The sign-ins this computer is catching, for diagnostics and tests. */
  get catching(): readonly string[] {
    return Array.from(this.waiting.keys());
  }

  private track(entry: Waiting): void {
    entry.timer = setTimeout(
      () => this.end(entry.state, true),
      this.options.timeoutMs ?? MCP_OAUTH_CALLBACK_TTL_MS,
    );
    entry.timer.unref?.();
    this.waiting.set(entry.state, entry);
  }

  /**
   * Takes the first redirect for `entry` and forwards it. The caller stops
   * catching once it has answered the browser, so its page is never cut off.
   */
  private async forward(
    entry: Waiting,
    url: URL,
  ): Promise<McpSignInCallbackResult> {
    if (this.waiting.get(entry.state) !== entry || entry.forwarding)
      return { success: false, message: 'This sign-in is no longer waiting.' };
    entry.forwarding = true;
    const callback = mcpSignInCallbackFrom(url, entry.state);
    try {
      // A malformed redirect still ends the sign-in on the other computer.
      return await this.options.forward(
        callback ?? {
          state: entry.state,
          code: null,
          error: 'invalid_callback',
          errorDescription: null,
          iss: null,
        },
      );
    } catch {
      return {
        success: false,
        message: 'The other computer did not accept the sign-in.',
      };
    } finally {
      // Still listed while forwarding, so closing the sign-ins releases it.
      if (this.waiting.get(entry.state) === entry) {
        this.waiting.delete(entry.state);
        if (entry.timer) clearTimeout(entry.timer);
      }
    }
  }

  private listenerFor(port: number): Promise<PortListener> {
    const ready = listening.get(port);
    if (ready && !ready.closed) return Promise.resolve(ready);
    const pending = starting.get(port);
    if (pending) return pending;
    const started = this.startListener(port).then(
      (listener) => {
        starting.delete(port);
        listening.set(port, listener);
        return listener;
      },
      (error: unknown) => {
        starting.delete(port);
        throw error;
      },
    );
    starting.set(port, started);
    return started;
  }

  private async startListener(port: number): Promise<PortListener> {
    const portInUse = this.options.portInUse ?? loopbackPortInUse;
    if (await portInUse(port)) throw new McpSignInPortBusyError(port);
    const listener: PortListener = {
      port,
      servers: [],
      // Reserved before binding: a paired computer's web preview never
      // reaches the callback (CAN-7679).
      releasePort: reserveLoopbackPort(port),
      states: new Map(),
      closed: false,
    };
    const serve = (
      request: IncomingMessage,
      response: ServerResponse,
    ): void => {
      void this.handle(listener, request, response).catch(() => {
        if (response.headersSent) response.destroy();
        else
          writeMcpOAuthCallbackPage(response, 500, {
            success: false,
            message: 'The sign-in could not finish.',
          });
      });
    };
    try {
      const ipv4 = createServer(serve);
      listener.servers.push(ipv4);
      await listen(ipv4, '127.0.0.1', port);
      const ipv6 = createServer(serve);
      listener.servers.push(ipv6);
      try {
        await listen(ipv6, '::1', port);
      } catch (error) {
        // A computer without IPv6 loopback is reached on 127.0.0.1 alone.
        if (errorCode(error) === 'EADDRINUSE') throw error;
      }
    } catch (error) {
      this.closeListener(listener);
      if (errorCode(error) === 'EADDRINUSE')
        throw new McpSignInPortBusyError(port);
      throw new RpcPublicError("This computer couldn't wait for the sign-in.");
    }
    return listener;
  }

  private async handle(
    listener: PortListener,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let requestUrl: URL;
    try {
      requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      response.writeHead(400).end();
      return;
    }
    const state = requestUrl.searchParams.get('state');
    const entry = state === null ? undefined : listener.states.get(state);
    if (
      request.method !== 'GET' ||
      (requestUrl.pathname !== PROXY_CALLBACK_PATH &&
        requestUrl.pathname !== VENDOR_CALLBACK_PATH) ||
      !entry ||
      entry.path !== requestUrl.pathname
    ) {
      writeMcpOAuthCallbackPage(response, 404, {
        success: false,
        message: 'This page is not for a sign-in the app is waiting on.',
      });
      return;
    }
    // Only the request that takes the callback closes the listener, after
    // its page is sent, or when its browser leaves during the exchange; a
    // refused duplicate leaves it alone.
    // The listener may be shared: the sign-in's own computer answers.
    const owner = entry.owner;
    if (owner.waiting.get(entry.state) === entry && !entry.forwarding)
      response.once('close', () => {
        owner.end(entry.state, true);
        entry.stop();
      });
    const result = await owner.forward(entry, requestUrl);
    writeMcpOAuthCallbackPage(response, result.success ? 200 : 400, result);
  }

  private closeListener(listener: PortListener): void {
    if (listener.closed) return;
    listener.closed = true;
    listener.releasePort();
    for (const server of listener.servers) {
      server.close();
      server.closeAllConnections();
    }
    if (listening.get(listener.port) === listener)
      listening.delete(listener.port);
  }
}
