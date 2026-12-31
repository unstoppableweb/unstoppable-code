import { AsyncResource } from 'node:async_hooks';
import { close as closeDescriptor, closeSync } from 'node:fs';
import { Socket } from 'node:net';
import type { PlatformPipePeer } from '@canopy/core-runtime';

/** Staged beside the daemon executable; built from `packages/core-platform/native/windows-pipe`. */
export const WINDOWS_PIPE_SECURITY_FILE = 'windows-pipe-security.node';

/**
 * The native addon. Every pipe instance is created with an owner-only
 * descriptor in its SECURITY_ATTRIBUTES, so no permissive default ever
 * exists. Results are `unknown` and validated here.
 */
export interface WindowsPipeSecurity {
  readonly peerCapture?: unknown;
  /** Process token user SID; throws when unreadable. */
  userSid(): unknown;
  /** First instance (FILE_FLAG_FIRST_PIPE_INSTANCE); `null` when the name is taken. */
  createServer(path: string): unknown;
  /** JSON owner/DACL receipt read from the live handle. */
  describe(server: object): unknown;
  /**
   * Starts the accept thread; `fd` is a connected instance in Node's CRT.
   * `peer` is a connection context whose duplicate survives until the first
   * client input (CAN-6986); see `readPeer`.
   */
  listen(
    server: object,
    onConnection: (error: unknown, fd: unknown, peer?: unknown) => void,
  ): unknown;
  /** Idempotent; no callback runs after it returns. */
  close(server: object): unknown;
  readPeer?(context: unknown): unknown;
  closePeer?(context: unknown): unknown;
}

const UNAVAILABLE = 'Named pipe security is unavailable.';
const METHODS = ['userSid', 'createServer', 'describe', 'listen', 'close'];

function isWindowsPipeSecurity(value: unknown): value is WindowsPipeSecurity {
  if (typeof value !== 'object' || value === null) return false;
  return METHODS.every(
    (method) =>
      typeof Object.getOwnPropertyDescriptor(value, method)?.value ===
      'function',
  );
}

/** Loads the addon from an explicit staged path; anything else fails closed. */
export function loadWindowsPipeSecurity(file: string): WindowsPipeSecurity {
  const module = { exports: {} };
  try {
    process.dlopen(module, file);
  } catch {
    throw new Error(UNAVAILABLE);
  }
  if (!isWindowsPipeSecurity(module.exports)) throw new Error(UNAVAILABLE);
  return module.exports;
}

// FILE_GENERIC_READ | FILE_GENERIC_WRITE. The server needs FILE_CREATE_PIPE_INSTANCE
// (inside FILE_GENERIC_WRITE) for each later instance, so the owner keeps it.
export const OWNER_PIPE_ACCESS = 0x0012019f;
const SID = /^S-1(-\d+)+$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Version of the peer context the addon exports as `peerCapture`.
 * An addon without it predates CAN-6986 and delivers no peer; version 1
 * lacked the token-derived session and the comparison with the server;
 * version 2 tried impersonating before the first read, which Windows denies.
 */
export const WINDOWS_PIPE_PEER_CAPTURE = 3;

/** True when the loaded addon supports a lazy token read after client input. */
export function windowsPipePeerCapture(native: WindowsPipeSecurity): boolean {
  return (
    Object.getOwnPropertyDescriptor(native, 'peerCapture')?.value ===
      WINDOWS_PIPE_PEER_CAPTURE &&
    typeof native.readPeer === 'function' &&
    typeof native.closePeer === 'function'
  );
}

/**
 * The client facts read after its first input, validated (CAN-6986). The user SID
 * is compared with the server's inside the addon (`sameUser`) and is never
 * delivered, logged, or stored. `token` is null when no impersonation token
 * was readable; `tokenError` is then the Win32 code, for diagnostics only.
 */
export interface WindowsPipePeerFacts {
  readonly pid: number | null;
  readonly sessionId: number | null;
  readonly token: {
    readonly sameUser: boolean;
    readonly integrity: number;
    readonly elevated: boolean;
    readonly appContainer: boolean;
    readonly restricted: boolean;
    /** TokenSessionId equals the server's: token-derived, unlike `sessionId`. */
    readonly sameSession: boolean;
    /** Lower integrity than the server, or a different elevation state. */
    readonly belowServer: boolean;
  } | null;
  readonly tokenError: number | null;
}

/** SECURITY_MANDATORY_MEDIUM_RID: the floor for a trusted pipe client. */
export const MEDIUM_INTEGRITY_RID = 0x2000;

const dword = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 0xffffffff;

/**
 * Validates the native peer record. Anything malformed is `null`, which
 * classifies as `unidentified`: never trusted, never refused on that alone.
 */
export function parseWindowsPipePeer(
  raw: unknown,
): WindowsPipePeerFacts | null {
  if (!isRecord(raw)) return null;
  const { pid, sessionId, token, tokenError } = raw;
  const optionalDword = (value: unknown): number | null | undefined =>
    value === null ? null : dword(value) ? value : undefined;
  const reportedPid = optionalDword(pid);
  const session = optionalDword(sessionId);
  const fault = optionalDword(tokenError);
  if (reportedPid === undefined || session === undefined || fault === undefined)
    return null;
  // PID 0 is the System Idle Process: never a real pipe client.
  const base = {
    pid: reportedPid === 0 ? null : reportedPid,
    sessionId: session,
    tokenError: fault,
  };
  if (token === null) return { ...base, token: null };
  if (
    !isRecord(token) ||
    typeof token.sameUser !== 'boolean' ||
    !dword(token.integrity) ||
    typeof token.elevated !== 'boolean' ||
    typeof token.appContainer !== 'boolean' ||
    typeof token.restricted !== 'boolean' ||
    typeof token.sameSession !== 'boolean' ||
    typeof token.belowServer !== 'boolean'
  )
    return null;
  return {
    ...base,
    token: {
      sameUser: token.sameUser,
      integrity: token.integrity,
      elevated: token.elevated,
      appContainer: token.appContainer,
      restricted: token.restricted,
      sameSession: token.sameSession,
      belowServer: token.belowServer,
    },
  };
}

/**
 * The trust decision rests only on the impersonation token: its user SID
 * (compared natively), integrity level, AppContainer and restricted state.
 * The pid is carried as a hint: a client can set the pid its own pipe end
 * reports (FSCTL_PIPE_SET_CLIENT_PROCESS), so nothing here reads it.
 */
export function classifyWindowsPipePeer(
  facts: WindowsPipePeerFacts | null,
): PlatformPipePeer {
  const token = facts?.token ?? null;
  const trust: PlatformPipePeer['trust'] =
    token === null
      ? 'unidentified'
      : !token.sameUser
        ? 'foreign-user'
        : token.appContainer || token.restricted
          ? 'sandboxed'
          : token.integrity < MEDIUM_INTEGRITY_RID
            ? 'low-integrity'
            : 'same-user';
  return {
    trust,
    pid: facts?.pid ?? null,
    sessionId: facts?.sessionId ?? null,
    integrity: token?.integrity ?? null,
    elevated: token?.elevated ?? null,
    sameSession: token?.sameSession ?? null,
    belowServer: token?.belowServer ?? null,
  };
}

/**
 * Refused at accept: a token that positively identifies another user, a
 * sandbox, or a below-medium integrity level. The owner-only DACL and the
 * pipe's default medium no-write-up label should already stop all three, so
 * this is a second wall. `unidentified` is admitted as an ordinary connection,
 * as every connection was before CAN-6986; it can never be `same-user`.
 */
const REFUSED_PEERS: ReadonlySet<PlatformPipePeer['trust']> = new Set([
  'foreign-user',
  'low-integrity',
  'sandboxed',
]);

/**
 * Owner-only means: owner and the single allow ACE are this process's user,
 * the DACL is protected from inheritance, and nothing else is granted.
 * Returns `null` when private, else the reason.
 */
export function evaluatePipeDescriptor(text: unknown): string | null {
  let receipt: unknown;
  try {
    receipt = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    receipt = undefined;
  }
  if (!isRecord(receipt) || !Array.isArray(receipt.aces))
    return 'receipt is malformed';
  const { user, owner } = receipt;
  if (typeof user !== 'string' || !SID.test(user))
    return 'user identity is unknown';
  if (owner !== user) return 'owned by another account';
  if (receipt.protected !== true) return 'DACL inherits entries';
  const aces: unknown[] = receipt.aces;
  const [ace, ...rest] = aces;
  if (rest.length > 0 || !isRecord(ace)) return 'DACL is not owner-only';
  if (ace.type !== 0 || ace.flags !== 0 || ace.sid !== user)
    return 'DACL is not owner-only';
  if (ace.mask !== OWNER_PIPE_ACCESS) return 'owner access mask differs';
  return null;
}

/** Verified, accepting server; connected sockets arrive through `admit`. */
export interface SecurePipeServer {
  /** Closes the pending instance and every undelivered connection. */
  close(): void;
}

/**
 * Creates the first instance, verifies its descriptor, then accepts. Any
 * startup failure closes the native server before rethrowing, so nothing is
 * published. After an accept failure the server stops accepting but keeps its
 * pending instance until `close`: pipe names are global, so releasing it early
 * would let another user claim the name a published descriptor points to.
 */
export function openSecurePipe(
  native: WindowsPipeSecurity,
  path: string,
  admit: (socket: Socket, peer: () => PlatformPipePeer) => void,
): SecurePipeServer | 'in-use' {
  const server = native.createServer(path);
  if (server === null) return 'in-use';
  if (typeof server !== 'object') throw new Error(UNAVAILABLE);
  let closed = false;
  let failed = false;
  const pending = new Map<Socket, () => void>();
  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const [socket, release] of pending) {
      release();
      socket.destroy();
    }
    pending.clear();
    native.close(server);
  };
  // Bound to this call's async context: Node 24's N-API threadsafe-function
  // callback does not restore the AsyncLocalStorage frame, so connections
  // (and their socket events) would otherwise escape the caller's closure run.
  const deliver = AsyncResource.bind(
    (error: unknown, fd: unknown, raw?: unknown): void => {
      const lazy = windowsPipePeerCapture(native);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        if (lazy && raw !== undefined) native.closePeer?.(raw);
      };
      if (closed || failed) {
        if (lazy && typeof fd === 'number' && Number.isInteger(fd))
          closeDescriptor(fd, (error) => {
            if (error) failed = true;
          });
        release();
        return;
      }
      if (error !== null || typeof fd !== 'number' || !Number.isInteger(fd)) {
        failed = true;
        release();
        return;
      }
      const peer = classifyWindowsPipePeer(
        parseWindowsPipePeer(lazy ? null : raw),
      );
      // A refused peer never becomes a socket: its fd closes unread.
      let socket: Socket | undefined;
      if (!REFUSED_PEERS.has(peer.trust)) {
        try {
          socket = new Socket({ fd, readable: true, writable: true });
        } catch {
          socket = undefined;
        }
      }
      if (socket === undefined) {
        closeSync(fd);
        release();
        return;
      }
      if (!lazy) {
        admit(socket, () => peer);
        return;
      }
      const accepted = socket;
      const finish = (): void => {
        pending.delete(accepted);
        release();
      };
      let captured = false;
      let identity = peer;
      const readPeer = (): PlatformPipePeer => {
        if (!captured && !released && accepted.bytesRead > 0) {
          captured = true;
          try {
            identity = classifyWindowsPipePeer(
              parseWindowsPipePeer(native.readPeer?.(raw)),
            );
          } catch (error) {
            accepted.destroy();
            throw error;
          } finally {
            finish();
          }
          if (REFUSED_PEERS.has(identity.trust)) accepted.destroy();
        }
        return identity;
      };
      accepted.on('error', () => accepted.destroy());
      accepted.once('close', finish);
      pending.set(accepted, finish);
      admit(accepted, readPeer);
    },
  );
  try {
    if (evaluatePipeDescriptor(native.describe(server)) !== null)
      throw new Error('Pipe access unverified.');
    native.listen(server, deliver);
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
