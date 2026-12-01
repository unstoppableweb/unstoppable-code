/**
 * Proxy ports (CAN-7961): what `src/proxy.ts` takes from
 * `src/hosted/registry.proxy.ts` or its public twin. Synchronous and static.
 * Types only, naming no hosted type.
 */
import type { NextRequest, NextResponse } from 'next/server';

import type { classifyProxyRoute } from '@/lib/routes/proxy-route-policy';

import type { CspContribution } from './csp';

/** What the proxy has decided about a page request before attribution runs. */
export type AttributionBeginInput = {
  /** The sanitized request. */
  request: NextRequest;
  /** Path and query as the page sees them. */
  requestedPath: string;
  /** The validated public origin. */
  origin: URL;
  route: ReturnType<typeof classifyProxyRoute>;
  /** The page's CSP nonce, when a policy applies. */
  cspNonce: string | undefined;
};

/**
 * The deployment's answer for a page request:
 * - `pass-through`: hand the request on untouched (the proxy's own
 *   canonical-pathname pass-through, with no auth gating or cookie changes).
 * - `respond`: send this response instead of the page.
 * - `continue`: run the proxy's normal routing. `forward` adds the
 *   deployment's request headers to the forwarded page request; `finish` runs
 *   exactly once on every response the proxy then returns.
 */
export type AttributionBegin =
  | { kind: 'pass-through' }
  | { kind: 'respond'; response: NextResponse }
  | {
      kind: 'continue';
      forward: (headers: Headers) => void;
      finish: (response: NextResponse) => NextResponse;
    };

export type ProxyPorts = {
  /**
   * A redirect off this deployment for a path it does not serve, or `null`.
   * Runs after the asset guard and before every other page branch. `requestHost`
   * is the raw forwarded host, never the canonical origin's.
   */
  storefront: {
    redirectResponse: (input: {
      pathname: string;
      search: string;
      method: string;
      requestHost: string;
      env: Readonly<Record<string, string | undefined>>;
    }) => NextResponse | null;
  };
  attribution: {
    /**
     * A copy of the incoming headers without the deployment's reserved
     * proxy-to-render transport, safe for the caller to mutate.
     */
    sanitizeRequestHeaders: (headers: Headers) => Headers;
    /** The deployment's campaign capture for one page request. */
    begin: (input: AttributionBeginInput) => AttributionBegin;
  };
  csp: {
    /**
     * The deployment's CSP additions for one page response. `reportable` is
     * the proxy's decision that the request may carry violation reports (no
     * query string, no sensitive referrer, no capability path).
     */
    contribution: (input: { reportable: boolean }) => CspContribution;
  };
};
