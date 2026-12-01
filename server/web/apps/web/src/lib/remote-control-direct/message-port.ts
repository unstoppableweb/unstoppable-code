/**
 * A `MessagePort` as a {@link DirectPort} (CAN-5985). Messages are plain
 * structured-clone data; both ends validate what they receive.
 */
import type { DirectPort } from './protocol';

export function directPortFromMessagePort(port: MessagePort): DirectPort {
  let closed = false;
  return {
    postMessage(message) {
      if (!closed) port.postMessage(message);
    },
    // A worker's port reaches only the worker.
    sendsPrivately: () => true,
    onMessage(listener) {
      const handler = (event: MessageEvent): void => listener(event.data);
      port.addEventListener('message', handler);
      port.start();
      return () => port.removeEventListener('message', handler);
    },
    close() {
      if (closed) return;
      closed = true;
      port.close();
    },
  };
}
