import { createJsonLineStream } from '../codex/json-lines';
import {
  PROVIDER_CLI_MAX_OUTPUT_BYTES,
  PROVIDER_CLI_TIMEOUT_MS,
  type ProviderLaunchPort,
  type ProviderProcess,
} from './provider-launch';

export const CODEX_ADMIN_METHODS = [
  'marketplace/add',
  'marketplace/upgrade',
  'marketplace/remove',
  'plugin/list',
  'plugin/read',
  'plugin/installed',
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
  readonly sharedMarketplaceGuardArgs: () => Promise<readonly string[]>;
}

export interface CodexAdminRequestOptions {
  readonly signal?: AbortSignal;
}

export interface CodexAdminClient {
  request(
    method: CodexAdminMethod,
    params: Readonly<Record<string, unknown>>,
    callOptions?: CodexAdminRequestOptions,
  ): Promise<unknown>;
}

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

function converse(
  child: ProviderProcess,
  method: CodexAdminMethod | 'account/read',
  params: Readonly<Record<string, unknown>>,
  options: CodexAdminClientOptions,
  signal?: AbortSignal,
  write?: CheckedPluginWrite,
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? PROVIDER_CLI_TIMEOUT_MS;
  return new Promise<unknown>((resolve, reject) => {
    let expected = INITIALIZE_ID;
    let settled = false;
    let outputBytes = 0;
    const lines = createJsonLineStream(child.stdout);
    let abortListener: (() => void) | undefined;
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
      if (outputBytes > PROVIDER_CLI_MAX_OUTPUT_BYTES)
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

async function launchAdminAppServer(
  options: CodexAdminClientOptions,
  signal?: AbortSignal,
): Promise<ProviderProcess> {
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

export function readCodexAdminAccount(
  options: CodexAdminClientOptions,
): Promise<unknown> {
  return requestOnce(options, 'account/read', { refreshToken: false });
}

const DEVICE_LOGIN_START_TIMEOUT_MS = 30_000;

export interface CodexDeviceLogin {
  readonly verificationUrl: string;
  readonly userCode: string;
  readonly completed: Promise<boolean>;
  stop(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function startCodexDeviceLogin(
  options: CodexAdminClientOptions,
  signal: AbortSignal,
): Promise<CodexDeviceLogin> {
  signal.throwIfAborted();
  const child = await launchAdminAppServer(options, signal);
  child.stderr?.resume();
  const stop = async (): Promise<void> => {
    child.kill();
    await child.exited.catch(() => undefined);
  };
  let finish: (success: boolean) => void = () => undefined;
  const completed = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const login = await new Promise<
      Pick<CodexDeviceLogin, 'verificationUrl' | 'userCode'>
    >((resolve, reject) => {
      const outcomes = new Map<string, boolean>();
      let activeLoginId: string | undefined;
      const settle = (): void => {
        const outcome =
          activeLoginId === undefined ? undefined : outcomes.get(activeLoginId);
        if (outcome !== undefined) finish(outcome);
      };
      const lost = (): void => {
        reject(new Error('Codex stopped before the login finished.'));
        finish(false);
      };
      const send = (payload: Record<string, unknown>): void => {
        child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error) lost();
        });
      };
      timer = setTimeout(lost, DEVICE_LOGIN_START_TIMEOUT_MS);
      child.stdin.on('error', lost);
      const lines = createJsonLineStream(child.stdout);
      lines.on('error', lost);
      lines.on('end', lost);
      lines.on('data', (line: string) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(message)) return;
        if (message.method !== undefined) {
          if (message.id !== undefined)
            send({
              id: message.id,
              error: { code: METHOD_NOT_FOUND, message: 'Not supported.' },
            });
          else if (
            message.method === 'account/login/completed' &&
            isRecord(message.params) &&
            typeof message.params.loginId === 'string' &&
            outcomes.size < 16
          ) {
            outcomes.set(
              message.params.loginId,
              message.params.success === true,
            );
            settle();
          }
          return;
        }
        if (message.id === INITIALIZE_ID && message.error === undefined) {
          send({ method: 'initialized' });
          send({
            id: REQUEST_ID,
            method: 'account/login/start',
            params: { type: 'chatgptDeviceCode' },
          });
          return;
        }
        if (message.id !== INITIALIZE_ID && message.id !== REQUEST_ID) return;
        const { result } = message;
        if (
          !isRecord(result) ||
          result.type !== 'chatgptDeviceCode' ||
          typeof result.loginId !== 'string' ||
          typeof result.verificationUrl !== 'string' ||
          typeof result.userCode !== 'string'
        )
          return lost();
        activeLoginId = result.loginId;
        resolve({
          verificationUrl: result.verificationUrl,
          userCode: result.userCode,
        });
        settle();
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
    return { ...login, completed, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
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
