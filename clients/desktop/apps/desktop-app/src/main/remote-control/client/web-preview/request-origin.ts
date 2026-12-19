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
 * - A tab's page itself, at every redirect hop, is always one of the paired
 *   computer's local servers (CAN-8762; {@link allowPreviewMainFrame}).
 *
 * A name that only resolves to loopback isn't loopback here; the proxy
 * refuses it after its lookup.
 */
export function allowPreviewRequest(
  request: {
    url: string;
    initiatorOrigin?: string | undefined;
    resourceType?: string;
  },
  options: { readonly publicPages?: boolean } = {},
): boolean {
  // A tab's page must be the paired computer's, and still passes the rules
  // below, so a public frame can't send the tab there either. A live-share
  // followed tab (CAN-10565) may also show a public page, as the owner does.
  if (
    request.resourceType === 'mainFrame' &&
    !allowPreviewMainFrame(request.url) &&
    !(options.publicPages === true && isPublicPage(request.url))
  )
    return false;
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
  // An opaque origin (`null`) isn't a URL, so it is refused here too.
  return isPairedLoopbackPage(initiator);
}

/**
 * Whether a preview tab may show `url` as its page, at every redirect hop:
 * only the paired computer's local servers, so no public page sits in it.
 */
export function allowPreviewMainFrame(url: string): boolean {
  return isPairedLoopbackPage(url);
}

/** An `http:` or `https:` page that isn't the paired computer's loopback. */
function isPublicPage(url: string): boolean {
  try {
    const page = new URL(url);
    return (
      (page.protocol === 'http:' || page.protocol === 'https:') &&
      pairedLoopbackHost(page.hostname) === null
    );
  } catch {
    return false;
  }
}

/** Whether `url` is a page or origin served from the paired computer's loopback. */
function isPairedLoopbackPage(url: string): boolean {
  try {
    const page = new URL(url);
    return (
      (page.protocol === 'http:' || page.protocol === 'https:') &&
      pairedLoopbackHost(page.hostname) !== null
    );
  } catch {
    return false;
  }
}
