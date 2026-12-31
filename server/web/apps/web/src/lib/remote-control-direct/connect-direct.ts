import { createDirectControlClient, type DirectControlClient } from './client';
import {
  leaderTabAvailable,
  probeDirectRemoteControlSupport,
  type DirectSupportGap,
} from './capabilities';
import { createLeaderTabPort, type BroadcastChannelLike } from './leader-tab';
import { directPortFromMessagePort } from './message-port';
import {
  DIRECT_PROTOCOL_VERSION,
  OwnerMessageSchema,
  type DirectPort,
} from './protocol';
import { createWorkerOwnerHost } from './worker-owner-host';

export const DIRECT_SHARED_WORKER_NAME = 'canopy-remote-control';
const DIRECT_OWNER_WORKER_NAME = 'canopy-remote-control-owner';
const ATTACH_WAIT_MS = 10_000;

export interface DirectConnectOptions {
  accountKey: string;
  authGeneration: string;
}

export type DirectConnectResult =
  | {
      ok: true;
      owner: 'shared-worker' | 'leader-tab';
      client: DirectControlClient;
    }
  | {
      ok: false;
      failure: 'browser_unsupported';
      missing: readonly DirectSupportGap[];
    }
  | {
      ok: false;
      failure: 'detached';
    };

interface Current {
  options: DirectConnectOptions;
  owner: 'shared-worker' | 'leader-tab';
  client: DirectControlClient;
  stopLifecycle: () => void;
}

let current: Current | null = null;
let pending: {
  options: DirectConnectOptions;
  result: Promise<DirectConnectResult>;
} | null = null;
let epoch = 0;
let restorable: DirectConnectOptions | null = null;
let lifecycleInstalled = false;
const listeners = new Set<() => void>();

function sameOptions(
  left: DirectConnectOptions,
  right: DirectConnectOptions,
): boolean {
  return (
    left.accountKey === right.accountKey &&
    left.authGeneration === right.authGeneration
  );
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function broadcastChannel(name: string): BroadcastChannelLike {
  const channel = new BroadcastChannel(name);
  return {
    postMessage: (data) => channel.postMessage(data),
    addEventListener: (type, listener) =>
      channel.addEventListener(type, (event) => listener({ data: event.data })),
    close: () => channel.close(),
  };
}

function awaitAttached(
  port: DirectPort,
  loadFailed: Promise<void> | null,
): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (value: boolean): void => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const timer = setTimeout(() => finish(true), ATTACH_WAIT_MS);
    const stop = port.onMessage((data) => {
      const parsed = OwnerMessageSchema.safeParse(data);
      if (parsed.success && parsed.data.type === 'attached') finish(true);
    });
    void loadFailed?.then(() => finish(false));
  });
}

type OwnerPort =
  | {
      kind: 'ready';
      owner: 'shared-worker' | 'leader-tab';
      port: DirectPort;
      loadFailed: Promise<void> | null;
    }
  | { kind: 'unsupported'; missing: readonly DirectSupportGap[] };

function probeOwner(
  port: DirectPort,
  loadFailed: Promise<void>,
): Promise<boolean> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const finish = (value: boolean): void => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), ATTACH_WAIT_MS);
    const stop = port.onMessage((data) => {
      const parsed = OwnerMessageSchema.safeParse(data);
      if (
        parsed.success &&
        parsed.data.type === 'probe-result' &&
        parsed.data.id === id
      )
        finish(parsed.data.keyStorage);
    });
    void loadFailed.then(() => finish(false));
    port.postMessage({ v: DIRECT_PROTOCOL_VERSION, type: 'probe', id });
  });
}

function leaderTabPort(options: DirectConnectOptions): DirectPort {
  return createLeaderTabPort({
    accountKey: options.accountKey,
    tabId: crypto.randomUUID(),
    locks: {
      request: (name, lockOptions, callback) =>
        navigator.locks.request(name, lockOptions, callback),
    },
    openChannel: broadcastChannel,
    startOwner: () =>
      createWorkerOwnerHost(
        new Worker(new URL('./shared-worker.ts', import.meta.url), {
          type: 'module',
          name: DIRECT_OWNER_WORKER_NAME,
        }),
      ),
  });
}

async function openOwnerPort(
  owner: 'shared-worker' | 'leader-tab',
  options: DirectConnectOptions,
): Promise<OwnerPort> {
  if (owner === 'leader-tab')
    return {
      kind: 'ready',
      owner,
      port: leaderTabPort(options),
      loadFailed: null,
    };
  const worker = new SharedWorker(
    new URL('./shared-worker.ts', import.meta.url),
    { type: 'module', name: DIRECT_SHARED_WORKER_NAME },
  );
  const loadFailed = new Promise<void>((resolve) =>
    worker.addEventListener('error', () => resolve(), { once: true }),
  );
  const port = directPortFromMessagePort(worker.port);
  if (await probeOwner(port, loadFailed))
    return { kind: 'ready', owner, port, loadFailed };
  port.close();
  if (leaderTabAvailable())
    return {
      kind: 'ready',
      owner: 'leader-tab',
      port: leaderTabPort(options),
      loadFailed: null,
    };
  return { kind: 'unsupported', missing: ['key_storage'] };
}

function installLifecycle(): void {
  if (lifecycleInstalled || typeof window === 'undefined') return;
  lifecycleInstalled = true;
  window.addEventListener('pagehide', () => {
    const options = current?.options ?? null;
    detachDirectRemoteControl();
    restorable = options;
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || !restorable || current) return;
    const options = restorable;
    restorable = null;
    void connectDirectRemoteControl(options);
  });
}

function trackVisibility(client: DirectControlClient): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const update = (): void =>
    client.setVisible(document.visibilityState === 'visible');
  update();
  document.addEventListener('visibilitychange', update);
  return () => document.removeEventListener('visibilitychange', update);
}

export function connectDirectRemoteControl(
  options: DirectConnectOptions,
): Promise<DirectConnectResult> {
  if (current && sameOptions(current.options, options))
    return Promise.resolve({
      ok: true,
      owner: current.owner,
      client: current.client,
    });
  if (pending && sameOptions(pending.options, options)) return pending.result;
  if (current || pending) detachDirectRemoteControl();
  installLifecycle();
  const started = epoch;
  const result = (async (): Promise<DirectConnectResult> => {
    const support = await probeDirectRemoteControlSupport();
    if (!support.supported)
      return {
        ok: false,
        failure: 'browser_unsupported',
        missing: support.missing,
      };
    if (started !== epoch) return { ok: false, failure: 'detached' };
    const opened = await openOwnerPort(support.owner, options);
    if (opened.kind === 'unsupported')
      return {
        ok: false,
        failure: 'browser_unsupported',
        missing: opened.missing,
      };
    if (started !== epoch) {
      opened.port.close();
      return { ok: false, failure: 'detached' };
    }
    const { port, loadFailed, owner } = opened;
    const attached = awaitAttached(port, loadFailed);
    const client = createDirectControlClient({
      port,
      accountKey: options.accountKey,
      authGeneration: options.authGeneration,
    });
    const loaded = await attached;
    if (!loaded || started !== epoch) {
      client.detach();
      if (loaded) return { ok: false, failure: 'detached' };
      return {
        ok: false,
        failure: 'browser_unsupported',
        missing: ['tab_coordination'],
      };
    }
    current = {
      options,
      owner,
      client,
      stopLifecycle: trackVisibility(client),
    };
    notify();
    return { ok: true, owner, client };
  })().finally(() => {
    if (pending?.result === result) pending = null;
  });
  pending = { options, result };
  return result;
}

export function detachDirectRemoteControl(): void {
  epoch += 1;
  pending = null;
  restorable = null;
  const previous = current;
  current = null;
  if (!previous) return;
  previous.stopLifecycle();
  previous.client.detach();
  notify();
}

export function getDirectRemoteControlClient(): DirectControlClient | null {
  return current?.client ?? null;
}

export function subscribeDirectRemoteControlClient(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
