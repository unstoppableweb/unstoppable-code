import type { CloudSessionTerminalCredential } from '@canopy/protocol/cloud-session';
import {
  buildSandboxPtyStartFrame,
  buildSandboxPtyResizeFrame,
  parseSandboxPtyExitFrame,
  type SandboxPtyDimensions,
} from './sandbox-pty-frames';
export type SandboxPtyCloseReason =
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'connection-lost'; readonly phase: 'connecting' | 'open' };
export type SandboxPtyClientState = 'idle' | 'connecting' | 'open' | 'closed';
export interface SandboxPtyRetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly openTimeoutMs: number;
  readonly exitCloseGraceMs: number;
}
export const SANDBOX_PTY_DEFAULT_RETRY: SandboxPtyRetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 500,
  maxDelayMs: 4000,
  openTimeoutMs: 10000,
  exitCloseGraceMs: 2000,
};
export interface SandboxPtyClientOptions {
  readonly credential: CloudSessionTerminalCredential;
  readonly dimensions: SandboxPtyDimensions;
  readonly onData: (bytes: Uint8Array) => void;
  readonly onClose: (reason: SandboxPtyCloseReason) => void;
  readonly onOpen?: () => void;
  readonly onRetry?: (attempt: number, delayMs: number) => void;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly retry?: Partial<SandboxPtyRetryPolicy>;
  readonly webSocket?: typeof WebSocket;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
}
/** One shell only: retry before open, never reconnect a running shell. */
export class SandboxPtyClient {
  private readonly readState: () => SandboxPtyClientState;
  readonly connect: () => void;
  readonly write: (bytes: Uint8Array<ArrayBuffer>) => void;
  readonly resize: (dimensions: SandboxPtyDimensions) => void;
  readonly dispose: () => void;
  get state(): SandboxPtyClientState {
    return this.readState();
  }
  constructor(options: SandboxPtyClientOptions) {
    const { credential, onData, onClose, onOpen, onRetry, command, args, env } =
      options;
    const WebSocketCtor = options.webSocket ?? globalThis.WebSocket;
    const schedule = options.setTimeout ?? globalThis.setTimeout;
    const cancel = options.clearTimeout ?? globalThis.clearTimeout;
    const retry = { ...SANDBOX_PTY_DEFAULT_RETRY, ...options.retry };
    let dimensions = options.dimensions;
    let state: SandboxPtyClientState = 'idle';
    // The socket itself carries the secret URL. Keep it, as well as the
    // credential, in closures so even serializing this instance stays safe.
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let detach = (): void => {};
    let attempt = 0;
    let exitCode: number | null = null;
    const clearTimer = (): void => {
      if (timer !== undefined) {
        cancel(timer);
        timer = undefined;
      }
    };
    const closeSocket = (ws: WebSocket | undefined, code?: number): void => {
      try {
        if (ws && ws.readyState < 2) ws.close(code);
      } catch {
        /* A socket can already be closing. */
      }
    };
    const finish = (reason: SandboxPtyCloseReason, close = false): void => {
      if (state === 'closed') return;
      state = 'closed';
      clearTimer();
      detach();
      const ws = socket;
      socket = undefined;
      if (close) closeSocket(ws, 1000);
      onClose(reason);
    };
    const failed = (): void => {
      clearTimer();
      detach();
      socket = undefined;
      if (exitCode !== null) {
        finish({ kind: 'exit', code: exitCode });
        return;
      }
      if (state === 'connecting' && attempt < retry.maxAttempts) {
        const delay = Math.min(
          retry.maxDelayMs,
          retry.initialDelayMs * 2 ** (attempt - 1),
        );
        onRetry?.(attempt, delay);
        if (state === 'connecting')
          timer = schedule(() => {
            timer = undefined;
            begin();
          }, delay);
      } else if (state !== 'closed') {
        finish({
          kind: 'connection-lost',
          phase: state === 'connecting' ? 'connecting' : 'open',
        });
      }
    };
    const begin = (): void => {
      if (state !== 'connecting') return;
      attempt += 1;
      let ws: WebSocket;
      try {
        const target = new URL(credential.url);
        target.searchParams.set('token', credential.token);
        ws = new WebSocketCtor(target.toString());
      } catch {
        failed();
        return;
      }
      socket = ws;
      ws.binaryType = 'arraybuffer';
      const open = (): void => {
        clearTimer();
        try {
          ws.send(
            buildSandboxPtyStartFrame({
              cwd: credential.cwd,
              dimensions,
              command,
              args,
              env,
            }),
          );
        } catch {
          finish({ kind: 'connection-lost', phase: 'open' }, true);
          return;
        }
        state = 'open';
        onOpen?.();
      };
      const message = (event: MessageEvent<unknown>): void => {
        if (event.data instanceof ArrayBuffer) {
          onData(new Uint8Array(event.data));
          return;
        }
        if (typeof event.data !== 'string' || exitCode !== null) return;
        const code = parseSandboxPtyExitFrame(event.data);
        if (code === null) return;
        exitCode = code;
        clearTimer();
        timer = schedule(
          () => finish({ kind: 'exit', code }, true),
          retry.exitCloseGraceMs,
        );
      };
      const error = (): void => {}; // The following close event owns retry/finish.
      ws.addEventListener('open', open);
      ws.addEventListener('message', message);
      ws.addEventListener('close', failed);
      ws.addEventListener('error', error);
      detach = (): void => {
        ws.removeEventListener('open', open);
        ws.removeEventListener('message', message);
        ws.removeEventListener('close', failed);
        ws.removeEventListener('error', error);
      };
      timer = schedule(() => {
        timer = undefined;
        closeSocket(ws);
      }, retry.openTimeoutMs);
    };
    this.readState = (): SandboxPtyClientState => state;
    this.connect = (): void => {
      if (state !== 'idle') return;
      state = 'connecting';
      begin();
    };
    this.write = (bytes): void => {
      if (state === 'open' && socket?.readyState === 1) socket.send(bytes);
    };
    this.resize = (next): void => {
      dimensions = next;
      if (state === 'open' && socket?.readyState === 1)
        socket.send(buildSandboxPtyResizeFrame(next));
    };
    this.dispose = (): void => {
      if (state === 'closed') return;
      state = 'closed';
      clearTimer();
      detach();
      const ws = socket;
      socket = undefined;
      closeSocket(ws, 1000);
    };
  }
}
