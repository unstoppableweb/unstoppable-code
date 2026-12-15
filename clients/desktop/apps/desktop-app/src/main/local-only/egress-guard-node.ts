/**
 * Plain-Node socket egress guard for the local-only and self-host desktop
 * build profiles (docs/local-only-build.md).
 *
 * Kept free of Electron imports (directly and transitively) so both Electron
 * main (`egress-guard.ts`) and any plain Node entry point can install it before
 * any backend module opens a connection.
 *
 * Patches `net.Socket.prototype.connect`, which every TCP and TLS client
 * connection in Node's JavaScript passes through (`net`, `tls`, `http`,
 * `https`, `ws`, Node's built-in `fetch` / undici, and a bundled undici).
 * `diagnostics_channel` cannot do this job: subscribers to `net.client.socket`
 * run before the socket has a destination, destroying the socket there is
 * undone by the following `connect()`, and `undici:client:beforeConnect`
 * subscribers cannot cancel.
 *
 * Connections with a `path` (Unix domain sockets and Windows named pipes,
 * which the daemon uses) are always allowed. Any TCP/TLS connection whose host
 * (and, for self-host origin rules, port) is not allowed by `egress-policy.ts`
 * is destroyed on the next tick with code `CANOPY_LOCAL_ONLY_EGRESS_BLOCKED`
 * before DNS lookup or TCP connect.
 *
 * Security invariants:
 * - Enabled solely by `isEgressGuardedBuild()` (compile-time profile defines);
 *   no runtime environment variable can disable or bypass the guard.
 * - Fails closed if `net.Socket.prototype.connect` cannot be hooked (throws
 *   instead of silently leaving egress unguarded).
 * - Fails closed during startup (loopback, IPC sockets, and static origin
 *   sources only) until `markLocalOnlyNodeEgressReady()` is called after
 *   `local-only.json` has been loaded.
 *
 * Not covered (listed under "Known limits" in docs/local-only-build.md):
 * standalone `dns.*` calls outside `net.Socket`, UDP (`dgram`), native addons
 * opening sockets directly, worker threads, and child processes (children
 * receive `LOCAL_ONLY_CHILD_ENV` opt-outs).
 */
import net from 'node:net';
import { recordBlockedEgress } from './egress-log';
import {
  egressPolicySettingsLoaded,
  isEgressHostAllowed,
  loadEgressPolicySettings,
  markEgressPolicyReady,
} from './egress-policy';
import { isEgressGuardedBuild } from './profile';

export const EGRESS_BLOCKED_ERROR_CODE = 'CANOPY_LOCAL_ONLY_EGRESS_BLOCKED';

export type ConnectTarget =
  | { readonly kind: 'ipc' }
  | {
      readonly kind: 'tcp';
      readonly host: string;
      /** Null when absent or invalid; a null port matches no origin. */
      readonly port: number | null;
    };

/**
 * A connect port: an integer from 1 to 65535, given as a number or a numeric
 * string (undici passes the URL's port as a string). Anything else is null.
 */
export function parseConnectPort(value: unknown): number | null {
  let port: number;
  if (typeof value === 'number') {
    port = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    port = Number(value.trim());
  } else {
    return null;
  }
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Matches Node's `net._normalizeArgs` pipe-name rule (`toNumber(s) === false`):
 * any string that `Number(value) >= 0` accepts (including `'80'`, `' 80 '`,
 * `'0x50'`, `''`, and `' '`) is treated by Node as a TCP port, not an IPC path.
 */
function isPipeName(value: unknown): value is string {
  return typeof value === 'string' && !(Number(value) >= 0);
}

function hostFromOptions(options: object): ConnectTarget {
  const path: unknown = Reflect.get(options, 'path');
  if (typeof path === 'string' && path.length > 0) return { kind: 'ipc' };
  const host: unknown = Reflect.get(options, 'host');
  return {
    kind: 'tcp',
    host: typeof host === 'string' && host.length > 0 ? host : 'localhost',
    port: parseConnectPort(Reflect.get(options, 'port')),
  };
}

/**
 * Reads the destination from `Socket#connect` arguments in each of Node's
 * forms: `(options, cb)`, `(path, cb)`, `(port, host, cb)`, and the
 * internal pre-normalized `([options, cb])` that `net.connect` passes.
 */
export function connectTarget(args: readonly unknown[]): ConnectTarget {
  const first = args[0];
  if (Array.isArray(first)) {
    const normalized: unknown = first[0];
    return typeof normalized === 'object' && normalized !== null
      ? hostFromOptions(normalized)
      : { kind: 'tcp', host: 'localhost', port: null };
  }
  if (typeof first === 'object' && first !== null) {
    return hostFromOptions(first);
  }
  if (isPipeName(first)) {
    return { kind: 'ipc' };
  }
  const host = args[1];
  return {
    kind: 'tcp',
    host: typeof host === 'string' && host.length > 0 ? host : 'localhost',
    port: parseConnectPort(first),
  };
}

let nodeGuardInstalled = false;
let settingsLoadedPromise: Promise<void> | null = null;

function scheduleSettingsLoad(): Promise<void> {
  if (settingsLoadedPromise === null) {
    // Run after the entry module evaluates so the data directory is final.
    settingsLoadedPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        void loadEgressPolicySettings().then(resolve);
      });
    });
  }
  return settingsLoadedPromise;
}

function installNodeSocketHook(): void {
  const prototype = net.Socket.prototype;
  // Read through the property descriptor so the original method is kept as a
  // value to apply with an explicit receiver, never called unbound.
  const originalConnect: unknown = Object.getOwnPropertyDescriptor(
    prototype,
    'connect',
  )?.value;
  if (typeof originalConnect !== 'function') {
    throw new Error(
      'Cannot install local-only Node egress guard: net.Socket.prototype.connect is unavailable.',
    );
  }
  // Narrowed once here; a hoisted function declaration does not keep it.
  const connect = originalConnect;
  function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (
      target.kind === 'tcp' &&
      !isEgressHostAllowed(target.host, target.port)
    ) {
      recordBlockedEgress(target.host, 'node', () => new Error().stack);
      const error = Object.assign(
        new Error(
          `Outbound connection to ${target.host} blocked by this build's network policy.`,
        ),
        { code: EGRESS_BLOCKED_ERROR_CODE },
      );
      process.nextTick(() => {
        this.destroy(error);
      });
      return this;
    }
    Reflect.apply(connect, this, args);
    return this;
  }
  Object.defineProperty(prototype, 'connect', {
    configurable: true,
    writable: true,
    value: guardedConnect,
  });
}

/**
 * Installs the plain-Node socket egress guard when an egress-guarded build
 * profile is active (`isEgressGuardedBuild()`). Idempotent and Electron-free.
 *
 * Call at the top of a plain Node entry before any module that can open a
 * connection initializes. The policy stays fail
 * closed (loopback, IPC sockets, and static origin sources only) until the
 * host calls `markLocalOnlyNodeEgressReady()`.
 */
export function installLocalOnlyNodeEgressGuard(): void {
  if (nodeGuardInstalled || !isEgressGuardedBuild()) return;
  installNodeSocketHook();
  nodeGuardInstalled = true;
  void scheduleSettingsLoad();
}

/**
 * Ends the fail-closed startup window once `local-only.json` has been loaded.
 * Runs synchronously when the settings read has already settled, so callers
 * inside a `whenReady` handler do not refuse allowed connections while a
 * microtask resolves. No-op when no egress-guarded profile is active.
 */
export function markLocalOnlyNodeEgressReady(): void {
  if (!isEgressGuardedBuild()) return;
  if (egressPolicySettingsLoaded()) {
    markEgressPolicyReady();
  } else {
    void scheduleSettingsLoad().then(markEgressPolicyReady);
  }
}
