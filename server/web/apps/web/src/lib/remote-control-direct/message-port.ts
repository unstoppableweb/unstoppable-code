import type { DirectPort } from './protocol';

export function directPortFromMessagePort(port: MessagePort): DirectPort {
  let closed = false;
  return {
    postMessage(message) {
      if (!closed) port.postMessage(message);
    },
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
