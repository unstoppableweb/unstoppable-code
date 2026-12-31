import { pairedLoopbackHost } from './destination';

export function allowPreviewRequest(
  request: {
    url: string;
    initiatorOrigin?: string | undefined;
    resourceType?: string;
  },
  options: { readonly publicPages?: boolean } = {},
): boolean {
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
  return isPairedLoopbackPage(initiator);
}

export function allowPreviewMainFrame(url: string): boolean {
  return isPairedLoopbackPage(url);
}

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
