/**
 * The leader tab's owner, run in a dedicated worker (CAN-5985). The leader
 * gives the worker one `MessageChannel` port per tab and relays messages
 * between that port and the tab's {@link DirectPort} (its own loopback or a
 * BroadcastChannel-backed port), validating each hop. When the leader tab
 * closes, the worker ends with it and the lock passes to another tab.
 */
import type { DirectOwnerHost } from './leader-tab';
import { directPortFromMessagePort } from './message-port';
import {
  DIRECT_PROTOCOL_VERSION,
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
  OwnerMessageSchema,
  TabMessageSchema,
} from './protocol';

/** The dedicated worker's signal that a message transfers a tab port. */
export const OWNER_PORT_MESSAGE = 'canopy-remote-control:port';

export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

export function createWorkerOwnerHost(worker: WorkerLike): DirectOwnerHost {
  return {
    connect(tabPort) {
      const channel = new MessageChannel();
      worker.postMessage(OWNER_PORT_MESSAGE, [channel.port2]);
      const ownerPort = directPortFromMessagePort(channel.port1);
      tabPort.onMessage((data) => {
        const parsed = TabMessageSchema.safeParse(data);
        if (!parsed.success) return;
        // The worker's end of this hop is private, so the tab port's own
        // privacy is checked here: a secret answer that crossed the
        // account's BroadcastChannel (a follower tab, or anything posing as
        // one) never reaches the owner.
        if (
          parsed.data.type === 'secret-request-settle' &&
          !tabPort.sendsPrivately()
        ) {
          tabPort.postMessage({
            v: DIRECT_PROTOCOL_VERSION,
            type: 'error',
            id: parsed.data.id,
            error: {
              name: 'SecretSettleRefusedError',
              message: DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
              code: DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
              outcome: 'not_run',
            },
          });
          return;
        }
        ownerPort.postMessage(parsed.data);
      });
      ownerPort.onMessage((data) => {
        const parsed = OwnerMessageSchema.safeParse(data);
        if (parsed.success) tabPort.postMessage(parsed.data);
      });
    },
    stop: () => worker.terminate(),
  };
}
