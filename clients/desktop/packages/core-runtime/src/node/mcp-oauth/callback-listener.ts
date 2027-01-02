import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { McpOAuthCallbackPageResult } from './callback-page';
import {
  McpOAuthSignInRefusedError,
  type McpOAuthSignInCallback,
  type McpOAuthSignInCompletion,
  type McpOAuthSignInFlows,
} from './sign-in-flow';

const CALLBACK_WAIT_MS = 20_000;
const CALLBACK_CONFIRM_MS = 30_000;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost'] as const;

const STATE_INVALID: McpOAuthSignInCompletion = {
  success: false,
  message: 'OAuth login state expired or invalid.',
  status: 'failed',
};
const CANCELED: McpOAuthCallbackPageResult = {
  success: false,
  message: 'Login was canceled.',
};
const FAILED: McpOAuthCallbackPageResult = {
  success: false,
  message: 'OAuth callback failed.',
};

export type McpOAuthCallbackWait = 'waiting' | 'received' | 'ended';

export interface McpOAuthCallbackListenersOptions {
  readonly flows: Pick<McpOAuthSignInFlows, 'settled' | 'cancel' | 'complete'>;
  readonly writePage: (
    response: ServerResponse,
    statusCode: number,
    result: McpOAuthCallbackPageResult,
  ) => void;
  readonly waitMs?: number;
  readonly confirmMs?: number;
}

interface HeldFlow {
  readonly flowId: string;
  readonly port: number;
  readonly server: Server;
  readonly changed: Promise<void>;
  readonly change: () => void;
  phase: 'waiting' | 'received' | 'completing';
  callback?: McpOAuthSignInCallback;
  response?: ServerResponse;
  confirmTimer?: ReturnType<typeof setTimeout>;
}

function portOf(redirect: URL): number {
  return redirect.port === '' ? 80 : Number(redirect.port);
}

export function mcpOAuthRedirectNeedsOwnListener(
  redirectUri: string,
  proxyPort: number,
): boolean {
  const redirect = new URL(redirectUri);
  return (
    portOf(redirect) !== proxyPort || redirect.pathname !== '/oauth/callback'
  );
}

function isOwnHost(host: string | undefined, port: number): boolean {
  return LOOPBACK_HOSTS.some(
    (name) =>
      host === `${name}:${String(port)}` || (port === 80 && host === name),
  );
}

function callbackOf(url: URL): McpOAuthSignInCallback {
  return {
    code: url.searchParams.get('code'),
    error: url.searchParams.get('error'),
    errorDescription: url.searchParams.get('error_description'),
    iss: url.searchParams.get('iss'),
  };
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException): void =>
      reject(
        error.code === 'EADDRINUSE'
          ? Object.assign(
              new Error(
                `Port ${String(port)} is already in use on this computer. Close the app that uses it, then sign in again.`,
              ),
              { cause: error },
            )
          : error,
      );
    server.once('error', failed);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', failed);
      server.unref();
      resolve();
    });
  });
}

function stopListening(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

export class McpOAuthCallbackListeners {
  private readonly held = new Map<string, HeldFlow>();
  private readonly portTails = new Map<number, Promise<void>>();
  private closed = false;

  constructor(private readonly options: McpOAuthCallbackListenersOptions) {}

  async hold(flowId: string, redirectUri: string): Promise<void> {
    const redirect = new URL(redirectUri);
    const port = portOf(redirect);
    await this.onPort(port, async () => {
      const stopped: Promise<void>[] = [];
      for (const other of Array.from(this.held.values())) {
        if (other.port !== port || other.phase !== 'waiting') continue;
        stopped.push(stopListening(other.server));
        other.server.closeAllConnections();
        await this.options.flows.cancel(other.flowId);
      }
      await Promise.all(stopped);
      const settled = this.options.flows.settled(flowId);
      if (this.closed || !settled)
        throw new McpOAuthSignInRefusedError('cancelled');
      let ended = false;
      let change = (): void => undefined;
      const changed = new Promise<void>((resolve) => {
        change = resolve;
      });
      const server = createServer((request, response) =>
        this.receive(flow, redirect.pathname, request, response),
      );
      const flow: HeldFlow = {
        flowId,
        port,
        server,
        changed,
        change,
        phase: 'waiting',
      };
      void settled.then(() => {
        ended = true;
        if (flow.phase !== 'completing') this.drop(flow, CANCELED);
      });
      await listen(server, port);
      if (ended || this.closed) {
        await stopListening(server);
        throw new McpOAuthSignInRefusedError('cancelled');
      }
      server.on('error', () => void this.options.flows.cancel(flowId));
      this.held.set(flowId, flow);
    });
  }

  async wait(
    flowId: string,
    signal: AbortSignal,
  ): Promise<McpOAuthCallbackWait> {
    const flow = this.held.get(flowId);
    if (!flow) return 'ended';
    if (flow.phase === 'waiting' && !signal.aborted) {
      let stop = (): void => undefined;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const timer = setTimeout(stop, this.options.waitMs ?? CALLBACK_WAIT_MS);
      timer.unref();
      signal.addEventListener('abort', stop, { once: true });
      await Promise.race([flow.changed, stopped]);
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    if (this.held.get(flowId) !== flow) return 'ended';
    return flow.phase === 'waiting' ? 'waiting' : 'received';
  }

  async complete(flowId: string): Promise<McpOAuthSignInCompletion> {
    const flow = this.held.get(flowId);
    const callback = flow?.callback;
    if (!flow || !callback) return STATE_INVALID;
    flow.phase = 'completing';
    delete flow.callback;
    clearTimeout(flow.confirmTimer);
    let page = FAILED;
    try {
      const completion = await this.options.flows.complete(flowId, callback);
      page = completion;
      return completion;
    } finally {
      this.drop(flow, page);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      Array.from(this.held.keys(), (flowId) =>
        this.options.flows.cancel(flowId),
      ),
    );
  }

  private receive(
    flow: HeldFlow,
    path: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    response.setHeader('Connection', 'close');
    const { host, origin } = request.headers;
    if (!isOwnHost(host, flow.port)) {
      response.writeHead(421).end();
      return;
    }
    if (origin !== undefined) {
      response.writeHead(403).end();
      return;
    }
    const target = request.url ?? '/';
    const base = `http://127.0.0.1:${String(flow.port)}`;
    const url = URL.canParse(target, base) ? new URL(target, base) : null;
    if (request.method !== 'GET' || url?.pathname !== path) {
      response.writeHead(404).end();
      return;
    }
    if (
      flow.phase !== 'waiting' ||
      this.held.get(flow.flowId) !== flow ||
      url.searchParams.get('state') !== flow.flowId
    ) {
      this.options.writePage(response, 400, STATE_INVALID);
      return;
    }
    flow.phase = 'received';
    flow.callback = callbackOf(url);
    flow.response = response;
    response.once('close', () => flow.server.closeAllConnections());
    void stopListening(flow.server);
    flow.confirmTimer = setTimeout(
      () => void this.options.flows.cancel(flow.flowId),
      this.options.confirmMs ?? CALLBACK_CONFIRM_MS,
    );
    flow.confirmTimer.unref();
    flow.change();
  }

  private drop(flow: HeldFlow, page: McpOAuthCallbackPageResult): void {
    if (this.held.get(flow.flowId) !== flow) return;
    this.held.delete(flow.flowId);
    clearTimeout(flow.confirmTimer);
    delete flow.callback;
    void stopListening(flow.server);
    if (flow.response)
      this.options.writePage(flow.response, page.success ? 200 : 400, page);
    else flow.server.closeAllConnections();
    flow.change();
  }

  private async onPort(port: number, run: () => Promise<void>): Promise<void> {
    const previous = this.portTails.get(port) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.portTails.set(port, tail);
    await previous;
    try {
      await run();
    } finally {
      release();
      if (this.portTails.get(port) === tail) this.portTails.delete(port);
    }
  }
}
