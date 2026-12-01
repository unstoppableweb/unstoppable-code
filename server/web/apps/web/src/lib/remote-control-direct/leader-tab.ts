/**
 * Connection ownership without SharedWorker (CAN-5985). One tab per account
 * holds a Web Lock and runs the owner; the others reach it over an
 * account-scoped BroadcastChannel. Each leader has a random epoch: every
 * message carries it, so after a takeover replies from the old leader are
 * ignored and requests meant for it are never served by the new one. The
 * tab's last `attach` is replayed to each new leader, whose `attached` reply
 * makes the client reject what was pending and subscribe again.
 */
import type { DirectPort, OwnerMessage, TabMessage } from './protocol';

/** The owner side: accepts one port per tab. */
export interface DirectOwnerHost {
  connect(port: DirectPort): void;
  /** Ends an owner this tab started, when the tab closes its port. */
  stop?(): void;
}

type Envelope =
  | { kind: 'hello'; from: string }
  | { kind: 'leader'; epoch: string }
  | { kind: 'to-owner'; from: string; epoch: string; message: unknown }
  | { kind: 'to-tab'; to: string; epoch: string; message: unknown };

function readEnvelope(data: unknown): Envelope | null {
  if (typeof data !== 'object' || data === null || !('kind' in data))
    return null;
  const text = (key: string): string | null => {
    const value: unknown = Reflect.get(data, key);
    return typeof value === 'string' && value.length > 0 && value.length <= 64
      ? value
      : null;
  };
  switch (data.kind) {
    case 'hello': {
      const from = text('from');
      return from ? { kind: 'hello', from } : null;
    }
    case 'leader': {
      const epoch = text('epoch');
      return epoch ? { kind: 'leader', epoch } : null;
    }
    case 'to-owner': {
      const from = text('from');
      const epoch = text('epoch');
      return from && epoch
        ? {
            kind: 'to-owner',
            from,
            epoch,
            message: Reflect.get(data, 'message'),
          }
        : null;
    }
    case 'to-tab': {
      const to = text('to');
      const epoch = text('epoch');
      return to && epoch
        ? { kind: 'to-tab', to, epoch, message: Reflect.get(data, 'message') }
        : null;
    }
    default:
      return null;
  }
}

export interface BroadcastChannelLike {
  postMessage(data: unknown): void;
  addEventListener(
    type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void;
  close(): void;
}

export interface LockManagerLike {
  request(
    name: string,
    options: { mode: 'exclusive'; signal?: AbortSignal },
    callback: () => Promise<void>,
  ): Promise<void>;
}

export interface LeaderTabOptions {
  accountKey: string;
  tabId: string;
  locks: LockManagerLike;
  openChannel(name: string): BroadcastChannelLike;
  /** Starts the owner when this tab wins the lock. */
  startOwner(): DirectOwnerHost;
  newEpoch?: () => string;
}

function isAttach(message: TabMessage | OwnerMessage): boolean {
  return message.type === 'attach';
}

/** Creates a tab's port to whichever tab owns the account's connection. */
export function createLeaderTabPort(options: LeaderTabOptions): DirectPort {
  const name = `canopy-remote-control:${options.accountKey}`;
  const channel = options.openChannel(name);
  const newEpoch = options.newEpoch ?? (() => crypto.randomUUID());
  const listeners = new Set<(data: unknown) => void>();
  const release = new AbortController();
  let leaderEpoch: string | null = null;
  let myEpoch: string | null = null;
  let lastAttach: TabMessage | OwnerMessage | null = null;
  let queued: Array<TabMessage | OwnerMessage> = [];
  let closed = false;
  // Leader side: a virtual port per remote tab, and the local loopback.
  const remoteTabs = new Map<string, Set<(data: unknown) => void>>();
  let localOwnerListeners: Set<(data: unknown) => void> | null = null;
  let startedOwner: DirectOwnerHost | null = null;

  function deliverToTab(data: unknown): void {
    for (const listener of [...listeners]) listener(data);
  }

  function sendToOwner(message: TabMessage | OwnerMessage): void {
    if (localOwnerListeners) {
      for (const listener of [...localOwnerListeners]) listener(message);
      return;
    }
    if (leaderEpoch === null) {
      queued.push(message);
      return;
    }
    channel.postMessage({
      kind: 'to-owner',
      from: options.tabId,
      epoch: leaderEpoch,
      message,
    });
  }

  function adoptLeader(epoch: string): void {
    if (epoch === leaderEpoch) return;
    leaderEpoch = epoch;
    const backlog = queued;
    queued = [];
    // A new leader starts from this tab's attach; nothing else carries over.
    if (lastAttach && !backlog.some(isAttach)) sendToOwner(lastAttach);
    for (const message of backlog) sendToOwner(message);
  }

  function becomeLeader(): void {
    const epoch = newEpoch();
    myEpoch = epoch;
    const owner = options.startOwner();
    startedOwner = owner;
    localOwnerListeners = new Set();
    const ownerListeners = localOwnerListeners;
    owner.connect({
      postMessage: (message) => deliverToTab(message),
      sendsPrivately: () => true,
      onMessage(listener) {
        ownerListeners.add(listener);
        return () => ownerListeners.delete(listener);
      },
      close: () => undefined,
    });
    leaderEpoch = epoch;
    const backlog = queued;
    queued = [];
    if (lastAttach && !backlog.some(isAttach)) sendToOwner(lastAttach);
    for (const message of backlog) sendToOwner(message);
    channel.postMessage({ kind: 'leader', epoch });

    function remotePort(tabId: string): Set<(data: unknown) => void> {
      const existing = remoteTabs.get(tabId);
      if (existing) return existing;
      const tabListeners = new Set<(data: unknown) => void>();
      remoteTabs.set(tabId, tabListeners);
      owner.connect({
        postMessage: (message) =>
          channel.postMessage({ kind: 'to-tab', to: tabId, epoch, message }),
        sendsPrivately: () => false,
        onMessage(listener) {
          tabListeners.add(listener);
          return () => tabListeners.delete(listener);
        },
        close: () => {
          remoteTabs.delete(tabId);
        },
      });
      return tabListeners;
    }
    leaderHandlers.toOwner = (envelope) => {
      if (envelope.epoch !== epoch) return;
      for (const listener of [...remotePort(envelope.from)])
        listener(envelope.message);
    };
  }

  const leaderHandlers: {
    toOwner:
      | ((envelope: Extract<Envelope, { kind: 'to-owner' }>) => void)
      | null;
  } = { toOwner: null };

  channel.addEventListener('message', (event) => {
    if (closed) return;
    const envelope = readEnvelope(event.data);
    if (!envelope) return;
    switch (envelope.kind) {
      case 'hello':
        if (myEpoch) channel.postMessage({ kind: 'leader', epoch: myEpoch });
        return;
      case 'leader':
        if (!myEpoch) adoptLeader(envelope.epoch);
        return;
      case 'to-owner':
        leaderHandlers.toOwner?.(envelope);
        return;
      case 'to-tab':
        if (
          envelope.to === options.tabId &&
          envelope.epoch === leaderEpoch &&
          !myEpoch
        )
          deliverToTab(envelope.message);
        return;
    }
  });

  // Held until this tab closes; the browser then hands it to another tab.
  void options.locks
    .request(name, { mode: 'exclusive', signal: release.signal }, () => {
      if (closed) return Promise.resolve();
      becomeLeader();
      return new Promise<void>((resolve) =>
        release.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
    })
    .catch(() => undefined);
  channel.postMessage({ kind: 'hello', from: options.tabId });

  return {
    postMessage(message) {
      if (closed) return;
      if (isAttach(message)) lastAttach = message;
      sendToOwner(message);
    },
    // Only the leader hands messages to its owner in this tab; a follower's
    // cross the account's BroadcastChannel.
    sendsPrivately: () => localOwnerListeners !== null,
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      release.abort();
      // A sign-out or account switch closes the port while the tab lives on,
      // so the owner it started would otherwise outlive it.
      startedOwner?.stop?.();
      startedOwner = null;
      channel.close();
      listeners.clear();
    },
  };
}
