import type { NextRequest, NextResponse } from 'next/server';

import type { classifyProxyRoute } from '@/lib/routes/proxy-route-policy';

import type { CspContribution } from './csp';

export type AttributionBeginInput = {
  request: NextRequest;
  requestedPath: string;
  origin: URL;
  route: ReturnType<typeof classifyProxyRoute>;
  cspNonce: string | undefined;
};

export type AttributionBegin =
  | { kind: 'pass-through' }
  | { kind: 'respond'; response: NextResponse }
  | {
      kind: 'continue';
      forward: (headers: Headers) => void;
      finish: (response: NextResponse) => NextResponse;
    };

export type ProxyPorts = {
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
    sanitizeRequestHeaders: (headers: Headers) => Headers;
    begin: (input: AttributionBeginInput) => AttributionBegin;
  };
  csp: {
    contribution: (input: { reportable: boolean }) => CspContribution;
  };
};
