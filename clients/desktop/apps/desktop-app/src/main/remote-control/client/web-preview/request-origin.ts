import { pairedLoopbackHost } from './destination';

/**
 * Which requests a preview tab may send (CAN-8742; docs/remote-control-protocol.md
 * "Controller proxy"). Chromium's Private Network Access checks can't be
 * relied on here, since every response comes from the proxy on this
 * computer's loopback, so the partition decides itself:
 *
 * - Only `http:`, `https:`, `ws:` and `wss:` leave the tab; `about:`,
 *   `data:` and `blob:` stay inside it. `file:` and every other scheme are
 *   refused, so a preview tab never reads this computer's files.
 * - A request for the paired computer's loopback (decided from the URL
 *   alone, as the proxy decides) needs a loopback initiator: a page served
 *   from the paired computer's `localhost`, or no initiator at all, which
 *   Chromium reports for requests the browser started itself, such as the
 *   tab's first load and a typed address. Its redirects keep that initiator.
 *   A public page, an opaque origin (`null`, as a `data:` page has) or any
 *   other origin can't reach the paired computer's servers.
 *
 * A name that only resolves to loopback isn't loopback here; the proxy
 * refuses it after its lookup.
 */
export function allowPreviewRequest(request: {
  url: string;
  initiatorOrigin?: string | undefined;
}): boolean {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  switch (url.protocol) {
    case 'about:':
    case 'data:':
    case 'blob:':
      return true;
    case 'http:':
    case 'https:':
    case 'ws:':
    case 'wss:':
      break;
    default:
      return false;
  }
  if (pairedLoopbackHost(url.hostname) === null) return true;
  const initiator = request.initiatorOrigin;
  if (initiator === undefined) return true;
  if (initiator === 'null') return false;
  try {
    const origin = new URL(initiator);
    return (
      (origin.protocol === 'http:' || origin.protocol === 'https:') &&
      pairedLoopbackHost(origin.hostname) !== null
    );
  } catch {
    return false;
  }
}
