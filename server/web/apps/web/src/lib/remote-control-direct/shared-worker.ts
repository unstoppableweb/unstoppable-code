import { directPortFromMessagePort } from './message-port';
import { createDirectOwnerHost } from './owner-host';
import { OWNER_PORT_MESSAGE } from './worker-owner-host';

function buildVersion(): string {
  try {
    return process.env.NEXT_PUBLIC_CANOPY_VERSION ?? 'web';
  } catch {
    return 'web';
  }
}

const owner = createDirectOwnerHost({ appVersion: buildVersion() });

function serve(event: Event): void {
  if (!(event instanceof MessageEvent)) return;
  for (const port of event.ports)
    owner.connect(directPortFromMessagePort(port));
}

addEventListener('connect', serve);
addEventListener('message', (event) => {
  if (event instanceof MessageEvent && event.data === OWNER_PORT_MESSAGE)
    serve(event);
});
