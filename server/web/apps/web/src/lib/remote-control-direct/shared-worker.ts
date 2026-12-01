/**
 * Worker entry for the direct Remote Control owner (CAN-5985), loaded by
 * `connect-direct.ts` from `new URL('./shared-worker.ts', import.meta.url)`.
 *
 * - As a SharedWorker, it is the one owner for every tab of this origin;
 *   each tab's port arrives in a `connect` event.
 * - As a dedicated worker, it is the owner the leader tab starts when
 *   SharedWorker is missing or cannot store keys (WebKit); the leader hands
 *   it one transferred port per tab (see `worker-owner-host.ts`).
 *
 * Either way the owner, its key, relay connection and sessions live in a
 * worker: the page CSP does not list the relay origin, and worker scripts are
 * served without a CSP of their own (see docs/web-content-security-policy.md).
 */
import { directPortFromMessagePort } from './message-port';
import { createDirectOwnerHost } from './owner-host';
import { OWNER_PORT_MESSAGE } from './worker-owner-host';

/** Inlined at build time; a bundle without the define falls back. */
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
