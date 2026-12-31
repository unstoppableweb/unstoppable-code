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
      readonly port: number | null;
    };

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
  const originalConnect: unknown = Object.getOwnPropertyDescriptor(
    prototype,
    'connect',
  )?.value;
  if (typeof originalConnect !== 'function') {
    throw new Error(
      'Cannot install local-only Node egress guard: net.Socket.prototype.connect is unavailable.',
    );
  }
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

export function installLocalOnlyNodeEgressGuard(): void {
  if (nodeGuardInstalled || !isEgressGuardedBuild()) return;
  installNodeSocketHook();
  nodeGuardInstalled = true;
  void scheduleSettingsLoad();
}

export function markLocalOnlyNodeEgressReady(): void {
  if (!isEgressGuardedBuild()) return;
  if (egressPolicySettingsLoaded()) {
    markEgressPolicyReady();
  } else {
    void scheduleSettingsLoad().then(markEgressPolicyReady);
  }
}
