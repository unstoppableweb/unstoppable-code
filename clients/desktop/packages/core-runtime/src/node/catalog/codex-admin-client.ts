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
 * provider carry-over summary counts with (CAN-9909). It is not the agent runtime's pooled connection: it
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

export interface CodexAdminClient {
  request(
    method: CodexAdminMethod,
    params: Readonly<Record<string, unknown>>,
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
  method: CodexAdminMethod,
  params: Readonly<Record<string, unknown>>,
  options: CodexAdminClientOptions,
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? PROVIDER_CLI_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes ?? PROVIDER_CLI_MAX_OUTPUT_BYTES;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let outputBytes = 0;
    const lines = createJsonLineStream(child.stdout);
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.removeAllListeners('data');
      outcome();
    };
    const fail = (error: unknown): void =>
      finish(() =>
        reject(error instanceof Error ? error : new Error(String(error))),
      );
    // ChildProcess errors do not cover the Writable: a broken pipe (EPIPE)
    // while the app-server exits must reject this request, never escape as an
    // uncaught error. The listener stays on the discarded pipe for late errors
    // during shutdown; after settlement it is a no-op.
    child.stdin.on('error', fail);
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
      if (reply.method !== undefined && reply.id !== undefined) {
        send({
          id: reply.id,
          error: { code: METHOD_NOT_FOUND, message: 'Not supported.' },
        });
        return;
      }
      if (reply.id !== INITIALIZE_ID && reply.id !== REQUEST_ID) return;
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
        send({ method: 'initialized' });
        send({ id: REQUEST_ID, method, params });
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

export function createCodexAdminClient(
  options: CodexAdminClientOptions,
): CodexAdminClient {
  return {
    request: async (method, params) => {
      if (!isAdminMethod(method))
        throw new Error(`${String(method)} is not a Codex admin method.`);
      // Read at every start, never cached: a share may name it since.
      const guardArgs = await options.sharedMarketplaceGuardArgs();
      const child = await options.launch.launch({
        provider: 'codex',
        args: ['app-server', ...guardArgs],
        timeoutMs: options.timeoutMs ?? PROVIDER_CLI_TIMEOUT_MS,
      });
      try {
        return await converse(child, method, params, options);
      } finally {
        child.kill();
      }
    },
  };
}
