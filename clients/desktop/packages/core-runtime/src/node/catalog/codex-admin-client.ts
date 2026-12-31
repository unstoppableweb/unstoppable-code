import { createJsonLineStream } from '../codex/json-lines';
import {
  PROVIDER_CLI_MAX_OUTPUT_BYTES,
  PROVIDER_CLI_TIMEOUT_MS,
  type ProviderLaunchPort,
  type ProviderProcess,
} from './provider-launch';

/*
 * CAN-9911 T06 (Q1): the daemon's narrow Codex admin. One bundled
 * `codex app-server` per operation, JSON-RPC over JSONL, and only the six
 * marketplace methods (`plugin/installed`: CAN-9911 BF1, as main resolves a
 * registration `plugin/list` omits) plus the read-only `skills/list` the
 * provider carry-over summary counts with and a fixed passive account read (CAN-9909). It is not the agent runtime's pooled connection: it
 * holds no thread, auth session or MCP broker, and stops its process as soon
 * as the one answer arrives. The process starts through the launch port, so
 * the launch environment (CAN-7798) decides its credentials.
 */

export const CODEX_ADMIN_METHODS = [
  'marketplace/add',
  'marketplace/upgrade',
  'marketplace/remove',
  'plugin/list',
  'plugin/read',
  'plugin/installed',
  // CAN-9909: read-only, for the provider carry-over summary's skill count.
  'skills/list',
] as const;
export type CodexAdminMethod = (typeof CODEX_ADMIN_METHODS)[number];

export interface CodexAdminClientOptions {
  readonly launch: ProviderLaunchPort;
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /**
   * CAN-10040: the `-c` overrides that keep this app-server's startup
   * marketplace auto-upgrade off the marketplaces a share named. Every
   * `codex app-server` runs that sync once at start, so this one does too.
   * The composition passes `sharedMarketplaceGuardArgs`
   * (`@canopy/execution-engine`), computed from the launcher's exact
   * environment at each call. Required, so no launcher can leave it out; a
   * rejection fails the request before anything starts.
   */
  readonly sharedMarketplaceGuardArgs: () => Promise<readonly string[]>;
}

export interface CodexAdminRequestOptions {
  /**
   * Cancels the request: checked before the guard is read, handed to the
   * launch port, and settles the conversation as aborted (the process is
   * stopped in every case). Per-request config args are not an option here:
   * the guard must stay the last args, so a caller that needs extra `-c`
   * overrides composes them ahead of the guard in its own
   * `sharedMarketplaceGuardArgs`.
   */
  readonly signal?: AbortSignal;
}

export interface CodexAdminClient {
  request(
    method: CodexAdminMethod,
    params: Readonly<Record<string, unknown>>,
    callOptions?: CodexAdminRequestOptions,
  ): Promise<unknown>;
}

/** A JSON-RPC error the app-server answered; the message is the server's. */
export class CodexAdminJsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'CodexAdminJsonRpcError';
  }
}

const METHOD_NOT_FOUND = -32601;
const INITIALIZE_ID = 1;
const REQUEST_ID = 2;
const WRITE_ID = 3;

interface CheckedPluginWrite {
  readonly method: 'plugin/install' | 'plugin/uninstall';
  /** Synchronous: the last lease/deadline check and write cannot straddle an await. */
  beforeSend(listing: unknown): Readonly<Record<string, unknown>>;
}

function isAdminMethod(method: string): method is CodexAdminMethod {
  return (CODEX_ADMIN_METHODS as readonly string[]).includes(method);
}

interface JsonRpcReply {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

/** Sends one request after the handshake and resolves with its result. */
function converse(
  child: ProviderProcess,
  method: CodexAdminMethod | 'account/read',
  params: Readonly<Record<string, unknown>>,
  options: CodexAdminClientOptions,
  signal?: AbortSignal,
  write?: CheckedPluginWrite,
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? PROVIDER_CLI_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes ?? PROVIDER_CLI_MAX_OUTPUT_BYTES;
  return new Promise<unknown>((resolve, reject) => {
    let expected = INITIALIZE_ID;
    let settled = false;
    let outputBytes = 0;
    const lines = createJsonLineStream(child.stdout);
    let abortListener: (() => void) | undefined;
    // Declared before any path can settle: a request cancelled before the
    // timer starts must settle as cancelled, not hit the timer's TDZ.
    const timeout: { timer?: ReturnType<typeof setTimeout> } = {};
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      if (timeout.timer !== undefined) clearTimeout(timeout.timer);
      if (abortListener) {
        signal?.removeEventListener('abort', abortListener);
      }
      lines.removeAllListeners('data');
      outcome();
    };
    const fail = (error: unknown): void =>
      finish(() =>
        reject(error instanceof Error ? error : new Error(String(error))),
      );
    if (signal?.aborted) {
      fail(new Error('Discovery aborted'));
      return;
    }
    if (signal) {
      abortListener = (): void => fail(new Error('Discovery aborted'));
      signal.addEventListener('abort', abortListener, { once: true });
    }
    // ChildProcess errors do not cover the Writable: a broken pipe (EPIPE)
    // while the app-server exits must reject this request, never escape as an
    // uncaught error. The listener stays on the discarded pipe for late errors
    // during shutdown; after settlement it is a no-op.
    child.stdin.on('error', fail);
    if (write)
      void child.exited.then(() => fail(new Error('Codex exited.')), fail);
    const send = (payload: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error);
      }
    };
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `Codex did not answer ${method} within ${String(Math.ceil(timeoutMs / 1000))}s.`,
          ),
        ),
      );
    }, timeoutMs);
    timeout.timer = timer;
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer | string) => {
      outputBytes +=
        typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (outputBytes > maxOutputBytes)
        finish(() =>
          reject(new Error(`Codex answered ${method} with too much output.`)),
        );
    });
    lines.on('error', (error: Error) => finish(() => reject(error)));
    lines.on('end', () =>
      finish(() =>
        reject(new Error(`Codex stopped before it answered ${method}.`)),
      ),
    );
    lines.on('data', (line: string) => {
      if (line.trim() === '') return;
      let reply: JsonRpcReply;
      try {
        reply = JSON.parse(line) as JsonRpcReply;
      } catch {
        return;
      }
      // A request from the server: this client serves none.
      if (reply?.method !== undefined && reply.id !== undefined) {
        send({
          id: reply.id,
          error: { code: METHOD_NOT_FOUND, message: 'Not supported.' },
        });
        return;
      }
      if (settled || reply?.id !== expected) return;
      if (reply.error !== undefined) {
        const code =
          typeof reply.error.code === 'number' ? reply.error.code : -32603;
        const message =
          typeof reply.error.message === 'string'
            ? reply.error.message
            : 'Codex refused the request.';
        finish(() => reject(new CodexAdminJsonRpcError(code, message)));
        return;
      }
      if (reply.id === INITIALIZE_ID) {
        expected = REQUEST_ID;
        send({ method: 'initialized' });
        send({ id: REQUEST_ID, method, params });
        return;
      }
      if (!('result' in reply)) {
        fail(new Error('Invalid Codex reply.'));
        return;
      }
      if (write && reply.id === REQUEST_ID) {
        expected = WRITE_ID;
        try {
          const checked = write.beforeSend(reply.result);
          // After commit only the owned launcher bounds the child. Never
          // kill an active cache write on the admin conversation clock.
          clearTimeout(timer);
          send({ id: WRITE_ID, method: write.method, params: checked });
        } catch (error) {
          fail(error);
        }
        return;
      }
      finish(() => resolve(reply.result));
    });
    send({
      id: INITIALIZE_ID,
      method: 'initialize',
      params: {
        clientInfo: options.clientInfo,
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
  });
}

/** CAN-10040: the one admin app-server launch. Every conversation, read or
 * checked write, starts here so the guard args follow the subcommand. */
async function launchAdminAppServer(
  options: CodexAdminClientOptions,
  signal?: AbortSignal,
): Promise<ProviderProcess> {
  // Read at every start, never cached: a share may name it since.
  const guardArgs = await options.sharedMarketplaceGuardArgs();
  const child = await options.launch.launch({
    provider: 'codex',
    args: ['app-server', ...guardArgs],
    timeoutMs: options.timeoutMs ?? PROVIDER_CLI_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  return child;
}

export function createCodexAdminClient(
  options: CodexAdminClientOptions,
): CodexAdminClient {
  return {
    request: async (method, params, callOptions) => {
      if (!isAdminMethod(method))
        throw new Error(`${String(method)} is not a Codex admin method.`);
      return requestOnce(options, method, params, callOptions);
    },
  };
}

/** Only this paired exchange can mutate plugins. The general request allowlist
 * deliberately cannot send a write or replay a check on a restarted process. */
export async function runCheckedCodexPluginWrite(
  options: CodexAdminClientOptions,
  write: CheckedPluginWrite,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const child = await launchAdminAppServer(options, signal);
  try {
    signal.throwIfAborted();
    await converse(
      child,
      'plugin/list',
      { cwds: null, marketplaceKinds: ['local'] },
      options,
      signal,
      write,
    );
  } finally {
    child.kill();
    await child.exited;
  }
}

/** Keep account/read off the catalog method allowlist. No caller can request a token refresh. */
export function readCodexAdminAccount(
  options: CodexAdminClientOptions,
): Promise<unknown> {
  return requestOnce(options, 'account/read', { refreshToken: false });
}

async function requestOnce(
  options: CodexAdminClientOptions,
  method: CodexAdminMethod | 'account/read',
  params: Readonly<Record<string, unknown>>,
  callOptions?: CodexAdminRequestOptions,
): Promise<unknown> {
  callOptions?.signal?.throwIfAborted();
  const child = await launchAdminAppServer(options, callOptions?.signal);
  try {
    return await converse(child, method, params, options, callOptions?.signal);
  } finally {
    child.kill();
  }
}
