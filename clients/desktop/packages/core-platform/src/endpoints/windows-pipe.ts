import { AsyncResource } from 'node:async_hooks';
import { close as closeDescriptor, closeSync } from 'node:fs';
import { Socket } from 'node:net';
import type { PlatformPipePeer } from '@canopy/core-runtime';

export const WINDOWS_PIPE_SECURITY_FILE = 'windows-pipe-security.node';

export interface WindowsPipeSecurity {
  readonly peerCapture?: unknown;
  userSid(): unknown;
  createServer(path: string): unknown;
  describe(server: object): unknown;
  listen(
    server: object,
    onConnection: (error: unknown, fd: unknown, peer?: unknown) => void,
  ): unknown;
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

export const OWNER_PIPE_ACCESS = 0x0012019f;
const SID = /^S-1(-\d+)+$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const WINDOWS_PIPE_PEER_CAPTURE = 3;

export function windowsPipePeerCapture(native: WindowsPipeSecurity): boolean {
  return (
    Object.getOwnPropertyDescriptor(native, 'peerCapture')?.value ===
      WINDOWS_PIPE_PEER_CAPTURE &&
    typeof native.readPeer === 'function' &&
    typeof native.closePeer === 'function'
  );
}

export interface WindowsPipePeerFacts {
  readonly pid: number | null;
  readonly sessionId: number | null;
  readonly token: {
    readonly sameUser: boolean;
    readonly integrity: number;
    readonly elevated: boolean;
    readonly appContainer: boolean;
    readonly restricted: boolean;
    readonly sameSession: boolean;
    readonly belowServer: boolean;
  } | null;
  readonly tokenError: number | null;
}

export const MEDIUM_INTEGRITY_RID = 0x2000;

const dword = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 0xffffffff;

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

const REFUSED_PEERS: ReadonlySet<PlatformPipePeer['trust']> = new Set([
  'foreign-user',
  'low-integrity',
  'sandboxed',
]);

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

export interface SecurePipeServer {
  close(): void;
}

export function openSecurePipe(
  native: WindowsPipeSecurity,
  path: string,
  admit: (socket: Socket, peer: () => PlatformPipePeer) => void,
  onAcceptFailed?: () => void,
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
        onAcceptFailed?.();
        return;
      }
      const peer = classifyWindowsPipePeer(
        parseWindowsPipePeer(lazy ? null : raw),
      );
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
