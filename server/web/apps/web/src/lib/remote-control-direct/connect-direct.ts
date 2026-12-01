/**
 * The page's entry point to direct Remote Control (CAN-5985). It probes the
 * browser, reaches the connection owner and returns the tab's
 * {@link DirectControlClient}. One client exists per page at a time.
 *
 * The owner always runs in a worker: the SharedWorker when it can store the
 * account key there, otherwise a dedicated worker started by the account's
 * leader tab (Web Locks + BroadcastChannel). WebKit takes the second path
 * because its SharedWorker cannot keep a CryptoKey in IndexedDB. A page never
 * hosts the owner itself: the page CSP does not allow the relay origin.
 *
 * The page calls {@link detachDirectRemoteControl} on sign-out and before
 * attaching another account. The client also detaches on `pagehide`; when
 * the page comes back from the back/forward cache it attaches again with
 * the same account, and subscribers see the new client.
 */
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

/** The SharedWorker's name; tabs of one origin share the worker by it. */
export const DIRECT_SHARED_WORKER_NAME = 'canopy-remote-control';
/** The leader tab's dedicated owner worker. */
const DIRECT_OWNER_WORKER_NAME = 'canopy-remote-control-owner';
/** How long to wait for the owner's first answer before handing out the client. */
const ATTACH_WAIT_MS = 10_000;

export interface DirectConnectOptions {
  /**
   * The signed-in account's external ID. It must equal the subject the
   * relay token route mints for: the owner refuses a token minted for anyone
   * else (`unauthorized`), so a stale tab cannot reach another account.
   */
  accountKey: string;
  /** Changes on every sign-in, so a new session never reuses old auth. */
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
      /** D3: this browser cannot hold the encrypted connection. */
      failure: 'browser_unsupported';
      missing: readonly DirectSupportGap[];
    }
  | {
      ok: false;
      /** Detached, or another account connected, before this finished. */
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
/** Bumped by every detach, so a connect that finishes late is discarded. */
let epoch = 0;
/** The account to attach again after a back/forward-cache restore. */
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

/** Resolves true on the owner's first `attached`, false on a load failure. */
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
    // A slow owner (a frozen leader tab) is not a failure: the client works
    // once it answers.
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

/**
 * Asks a freshly reached owner whether it can keep keys where it runs.
 * Resolves false on a load failure or no answer.
 */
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
    // The owner runs in a dedicated worker that lives as long as this tab.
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
  // WebKit's SharedWorker cannot store the key; a dedicated worker can.
  // Every tab of this browser takes the same branch, so owners never mix.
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

/**
 * Connects this page to the owner for `options.accountKey`. Calling it again
 * for the same account and sign-in returns the same client; another account
 * detaches the previous one first.
 */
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
      // Never mix owners: a tab whose worker failed does not lead instead.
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

/**
 * Leaves the account: pending calls reject, remote state clears, and the
 * owner drops the account once no tab holds it. Call on sign-out and before
 * attaching another account. The account's key stays stored for later.
 */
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

/** The page's current client, or null while none is attached. */
export function getDirectRemoteControlClient(): DirectControlClient | null {
  return current?.client ?? null;
}

/** Called whenever the current client changes (attach, detach, restore). */
export function subscribeDirectRemoteControlClient(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
