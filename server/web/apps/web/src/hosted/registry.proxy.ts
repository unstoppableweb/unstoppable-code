/**
 * Public twin of `registry.proxy.ts` (CAN-7961): the public source export
 * renames this file onto the entry.
 */
import type { ProxyPorts } from '@/lib/hosted-ports/proxy';

/** No storefront: every path this deployment does not serve 404s here. */
export const storefront: ProxyPorts['storefront'] = {
  redirectResponse: () => null,
};

/**
 * No campaign capture: a fresh copy of the headers (the callers mutate it),
 * and every page request continues unchanged.
 */
export const attribution: ProxyPorts['attribution'] = {
  sanitizeRequestHeaders: (headers) => new Headers(headers),
  begin: () => ({
    kind: 'continue',
    forward: () => {},
    finish: (response) => response,
  }),
};

/** No third-party tags and no violation reports. */
export const csp: ProxyPorts['csp'] = {
  contribution: () => ({
    scriptSources: [],
    styleSources: [],
    fontSources: [],
    connectSources: [],
    connectSourcesTrailing: [],
    frameSources: [],
    formActionSources: [],
  }),
};
