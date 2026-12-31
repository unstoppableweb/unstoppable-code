import type { ProxyPorts } from '@/lib/hosted-ports/proxy';

export const storefront: ProxyPorts['storefront'] = {
  redirectResponse: () => null,
};

export const attribution: ProxyPorts['attribution'] = {
  sanitizeRequestHeaders: (headers) => new Headers(headers),
  begin: () => ({
    kind: 'continue',
    forward: () => {},
    finish: (response) => response,
  }),
};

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
