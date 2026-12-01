import { randomUUID } from 'node:crypto';
import type { CspContribution } from '@/lib/hosted-ports/csp';

export type CspMode = 'off' | 'report-only' | 'enforce';

// The product's own origins. Deployment additions (marketing tags, browser
// RUM) arrive as a `CspContribution` from the proxy registry (CAN-7961) and
// are spliced at fixed positions, so the hosted policy keeps its bytes.

/** Script hosts the app itself loads in older browsers without strict-dynamic. */
const SCRIPT_FALLBACK_SOURCES = [
  'us-assets.i.posthog.com',
  'js.stripe.com',
  '*.js.stripe.com',
] as const;

/** Uploads and product analytics. */
const CONNECT_SOURCES = [
  'https://storage.googleapis.com',
  'https://us.i.posthog.com',
  'https://us-assets.i.posthog.com',
] as const;

/** Billing. */
const BILLING_CONNECT_SOURCES = [
  'https://api.stripe.com',
  'https://m.stripe.network',
  'https://r.stripe.com',
  'https://q.stripe.com',
  'https://merchant-ui-api.stripe.com',
] as const;

/** The billing frames. */
const FRAME_SOURCES = [
  'js.stripe.com',
  '*.js.stripe.com',
  'hooks.stripe.com',
  'https://m.stripe.network',
] as const;

/**
 * Vercel Sandbox PTY credentials use ephemeral subdomains below vercel.run.
 * The wildcard is scoped to that service-owned host family.
 */
export const SANDBOX_TERMINAL_CONNECT_SOURCES = ['wss://*.vercel.run'] as const;

const DEV_TERMINAL_CONNECT_SOURCES = [
  'ws://127.0.0.1:*',
  'ws://localhost:*',
] as const;

export function readCspMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CspMode {
  const value = env.CSP_MODE?.trim().toLowerCase();
  if (value === 'off' || value === 'report-only') return value;
  return 'enforce';
}

export function createCspNonce(): string {
  return Buffer.from(randomUUID()).toString('base64');
}

export function cspHeaderName(mode: CspMode): string | null {
  if (mode === 'off') return null;
  return mode === 'report-only'
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
}

export function reportingEndpointsHeaderValue(reportUri: string): string {
  return `csp-endpoint="${reportUri}"`;
}

function validOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

const directive = (name: string, sources: readonly string[]): string =>
  [name, ...sources].join(' ');

export function buildContentSecurityPolicy({
  nonce,
  isDev,
  mode,
  backendApiOrigin,
  marketingFormUrl,
  contribution,
}: {
  nonce: string;
  isDev: boolean;
  mode: CspMode;
  backendApiOrigin?: string;
  marketingFormUrl?: string;
  contribution: CspContribution;
}): string {
  const backendOrigin = validOrigin(backendApiOrigin);
  const marketingFormOrigin = validOrigin(marketingFormUrl);
  const directives = [
    "default-src 'self'",
    directive('script-src', [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      "'wasm-unsafe-eval'",
      "'report-sample'",
      ...(isDev ? (["'unsafe-eval'"] as const) : []),
      ...contribution.scriptSources,
      ...SCRIPT_FALLBACK_SOURCES,
    ]),
    directive('style-src', [
      "'self'",
      "'unsafe-inline'",
      "'report-sample'",
      ...contribution.styleSources,
    ]),
    "img-src 'self' blob: data: https:",
    directive('font-src', ["'self'", 'data:', ...contribution.fontSources]),
    "media-src 'self' data: blob:",
    directive('connect-src', [
      "'self'",
      ...(backendOrigin ? [backendOrigin] : []),
      ...SANDBOX_TERMINAL_CONNECT_SOURCES,
      ...(isDev ? DEV_TERMINAL_CONNECT_SOURCES : []),
      ...CONNECT_SOURCES,
      ...contribution.connectSources,
      ...BILLING_CONNECT_SOURCES,
      ...contribution.connectSourcesTrailing,
    ]),
    directive('frame-src', [
      "'self'",
      ...FRAME_SOURCES,
      ...contribution.frameSources,
    ]),
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    directive('form-action', [
      "'self'",
      ...contribution.formActionSources,
      ...(marketingFormOrigin ? [marketingFormOrigin] : []),
    ]),
    "frame-ancestors 'none'",
  ];

  if (mode === 'enforce' && !isDev) {
    directives.push('upgrade-insecure-requests');
  }
  if (contribution.reportUri) {
    directives.push(
      `report-uri ${contribution.reportUri}`,
      'report-to csp-endpoint',
    );
  }

  return `${directives.join('; ')};`.replace(/\s{2,}/g, ' ').trim();
}
