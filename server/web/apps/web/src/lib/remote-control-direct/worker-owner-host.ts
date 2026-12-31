import type { DirectOwnerHost } from './leader-tab';
import { directPortFromMessagePort } from './message-port';
import {
  DIRECT_PROTOCOL_VERSION,
  DIRECT_SECRET_SETTLE_OTHER_TAB_CODE,
  DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE,
  OwnerMessageSchema,
  TabMessageSchema,
} from './protocol';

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
