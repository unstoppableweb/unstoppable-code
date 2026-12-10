import {
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_TIMEOUT_MS,
  createDirectControlClient,
} from '../client';
import {
  createLeaderTabPort,
  type BroadcastChannelLike,
  type DirectOwnerHost,
  type LockManagerLike,
} from '../leader-tab';
import type { DirectPort, TabMessage } from '../protocol';
import { createWorkerOwnerHost } from '../worker-owner-host';

// Golden (U7): a paired browser's answer to a secret form leaves its tab only
// toward the connection owner in the same context. In leader-tab mode the
// leader hands it to its owner in memory; a follower tab, whose messages
// cross the account's BroadcastChannel that every same-origin tab reads,
// refuses before anything leaves it. The answer is sent once and never
// resent, even when no owner answers.

const CANARY = 'canary-5d1e7c3b-follower';
const DEVICE = 'A'.repeat(22);
const REQUEST = '5b1f0f2e-4d8a-4c1e-9b3a-2f6d7e8c9a01';
const PROVIDE = {
  action: 'provide' as const,
  requestId: REQUEST,
  values: { NPM_TOKEN: CANARY },
  useHeld: [],
};

/** Same-origin BroadcastChannels: every message, as any tab would read it. */
function channelHub(): {
  open: (name: string) => BroadcastChannelLike;
  seen: unknown[];
} {
  const seen: unknown[] = [];
  const members = new Set<{
    listener: ((event: { data: unknown }) => void) | null;
  }>();
  return {
    seen,
    open: () => {
      const member: {
        listener: ((event: { data: unknown }) => void) | null;
      } = { listener: null };
      members.add(member);
      return {
        postMessage(data) {
          seen.push(structuredClone(data));
          for (const other of members)
            if (other !== member) other.listener?.({ data });
        },
        addEventListener(_type, listener) {
          member.listener = listener;
        },
        close() {
          members.delete(member);
        },
      };
    },
  };
}

/** The first tab to ask holds the lock until it closes; later tabs wait. */
function singleLock(): LockManagerLike {
  let held = false;
  return {
    request: (_name, _options, callback) => {
      if (held) return new Promise<void>(() => undefined);
      held = true;
      return callback();
    },
  };
}

/** An owner that records what tabs hand it and never answers. */
function recordingOwner(received: TabMessage[]): DirectOwnerHost {
  return {
    connect(port: DirectPort) {
      port.onMessage((data) => {
        received.push(data as TabMessage);
      });
    },
  };
}

/**
 * An owner that answers `attach`, advertising core calls or not (an owner
 * from a build before them never does), records the rest, and answers nothing
 * else.
 */
function attachingOwner(
  received: TabMessage[],
  coreCalls: boolean,
): DirectOwnerHost {
  return {
    connect(port: DirectPort) {
      port.onMessage((data) => {
        const message = data as TabMessage;
        received.push(message);
        if (message.type === 'attach')
          port.postMessage({
            v: 1,
            type: 'attached',
            accountKey: message.accountKey,
            ...(coreCalls ? { coreCalls: true } : {}),
          });
      });
    },
  };
}

function settles(messages: readonly unknown[]): unknown[] {
  return messages.filter((message) =>
    JSON.stringify(message).includes('"secret-request-settle"'),
  );
}

describe('paired secret answer handoff (U7)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('the leader tab hands the answer to its owner in memory, once', async () => {
    jest.useFakeTimers();
    const hub = channelHub();
    const ownerSaw: TabMessage[] = [];
    const port = createLeaderTabPort({
      accountKey: 'account-1',
      tabId: 'tab-leader',
      locks: singleLock(),
      openChannel: hub.open,
      startOwner: () => recordingOwner(ownerSaw),
    });
    await Promise.resolve();
    const client = createDirectControlClient({
      port,
      accountKey: 'account-1',
      authGeneration: 'g1',
    });
    expect(client.sendsSecretsPrivately()).toBe(true);
    const answer = client.settleSecretRequest(DEVICE, PROVIDE);
    expect(settles(ownerSaw)).toHaveLength(1);
    // No owner answers: the wait ends on its own and nothing is resent.
    jest.advanceTimersByTime(DIRECT_SECRET_SETTLE_TIMEOUT_MS + 1);
    await expect(answer).rejects.toThrow();
    expect(settles(ownerSaw)).toHaveLength(1);
    expect(JSON.stringify(hub.seen)).not.toContain(CANARY);
    client.detach();
    port.close();
  });

  it('a follower tab refuses before a value leaves it', async () => {
    const hub = channelHub();
    const leaderSaw: TabMessage[] = [];
    const locks = singleLock();
    const leader = createLeaderTabPort({
      accountKey: 'account-1',
      tabId: 'tab-leader',
      locks,
      openChannel: hub.open,
      startOwner: () => recordingOwner(leaderSaw),
    });
    const follower = createLeaderTabPort({
      accountKey: 'account-1',
      tabId: 'tab-follower',
      locks,
      openChannel: hub.open,
      startOwner: () => recordingOwner([]),
    });
    await Promise.resolve();
    const client = createDirectControlClient({
      port: follower,
      accountKey: 'account-1',
      authGeneration: 'g1',
    });
    expect(client.sendsSecretsPrivately()).toBe(false);
    await expect(
      client.settleSecretRequest(DEVICE, PROVIDE),
    ).rejects.toMatchObject({ code: DIRECT_SECRET_SETTLE_OTHER_TAB_CODE });
    expect(settles(hub.seen)).toEqual([]);
    expect(settles(leaderSaw)).toEqual([]);
    expect(JSON.stringify(hub.seen)).not.toContain(CANARY);
    client.detach();
    follower.close();
    leader.close();
  });

  it('the leader worker hop never forwards a secret answer that crossed the channel', async () => {
    const hub = channelHub();
    const workerSaw: unknown[] = [];
    const ports: MessagePort[] = [];
    const leader = createLeaderTabPort({
      accountKey: 'account-1',
      tabId: 'tab-leader',
      locks: singleLock(),
      openChannel: hub.open,
      startOwner: () =>
        createWorkerOwnerHost({
          postMessage: (_message, transfer) => {
            for (const port of transfer)
              if (port instanceof MessagePort) {
                ports.push(port);
                port.onmessage = (event: MessageEvent): void => {
                  workerSaw.push(event.data);
                };
              }
          },
          terminate: () => undefined,
        }),
    });
    await Promise.resolve();
    const epoch = hub.seen
      .map((envelope) =>
        typeof envelope === 'object' && envelope !== null
          ? Reflect.get(envelope, 'epoch')
          : undefined,
      )
      .find((value) => typeof value === 'string');
    // Anything on the account's channel, a follower tab or a forger, posts
    // a settle to the leader's owner.
    const attacker = hub.open('canopy-remote-control:account-1');
    const replies: unknown[] = [];
    attacker.addEventListener('message', (event) => {
      replies.push(event.data);
    });
    for (const message of [
      {
        v: 1,
        type: 'attach',
        accountKey: 'account-1',
        authGeneration: 'g1',
      },
      {
        v: 1,
        type: 'secret-request-settle',
        id: 'forged-1',
        deviceId: DEVICE,
        params: PROVIDE,
      },
    ])
      attacker.postMessage({
        kind: 'to-owner',
        from: 'tab-evil',
        epoch,
        message,
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settles(workerSaw)).toEqual([]);
    expect(JSON.stringify(workerSaw)).not.toContain(CANARY);
    expect(JSON.stringify(replies)).toContain(
      DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
    );
    for (const port of ports) port.close();
    attacker.close();
    leader.close();
  });
});

// CAN-8398 4b-1: in leader-tab mode a tab can meet an owner from an older
// build, which drops a core message it doesn't know. The tab asks an owner for
// a core listing only when the owner's `attached` advertised core calls, so it
// never waits on one that won't answer; otherwise it keeps today's channel.
describe('core calls across owner builds (CAN-8398 4b-1)', () => {
  const coreListings = (received: readonly TabMessage[]): TabMessage[] =>
    received.filter((message) => message.type === 'core-lists');

  async function tabWith(coreCalls: boolean): Promise<{
    received: TabMessage[];
    lists: Promise<boolean>;
    close: () => void;
  }> {
    const received: TabMessage[] = [];
    const port = createLeaderTabPort({
      accountKey: 'account-1',
      tabId: 'tab-leader',
      locks: singleLock(),
      openChannel: channelHub().open,
      startOwner: () => attachingOwner(received, coreCalls),
    });
    await Promise.resolve();
    const client = createDirectControlClient({
      port,
      accountKey: 'account-1',
      authGeneration: 'g1',
    });
    const lists = client
      .core(DEVICE)
      .lists('worker.filesystem.directory.list', 1);
    // Closing the tab rejects a call its owner never answered.
    lists.catch(() => undefined);
    return {
      received,
      lists,
      close: () => {
        client.detach();
        port.close();
      },
    };
  }

  it('answers not listed, sending nothing, to an owner that did not advertise core calls', async () => {
    const tab = await tabWith(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(coreListings(tab.received)).toEqual([]);
    const pending = Symbol('pending');
    expect(await Promise.race([tab.lists, Promise.resolve(pending)])).toBe(
      false,
    );
    tab.close();
  });

  it('asks an owner that advertised core calls', async () => {
    const tab = await tabWith(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(coreListings(tab.received)).toEqual([
      expect.objectContaining({
        type: 'core-lists',
        deviceId: DEVICE,
        operation: 'worker.filesystem.directory.list',
        version: 1,
      }),
    ]);
    tab.close();
  });
});
