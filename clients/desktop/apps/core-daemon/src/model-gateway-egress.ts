import type {
  ModelGatewayCustodyFailure,
  ModelGatewayEgressAllowance,
} from '@canopy/core-runtime/node/vault';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { DaemonEgressPolicy } from './egress-policy';
import { isBlockedByEgress } from './integration-credential-validate';
import { isLoopbackHost } from './speech-models';

declare const __CANOPY_E2E__: boolean | undefined;

// `isBlockedByEgress`'s host form, so both rules compare the same host.
const normHost = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[(.*)\]$/, '$1');

interface EgressOrigin {
  readonly secure: boolean;
  readonly host: string;
  readonly port: number;
}

/** Main's `egressOriginFromUrl` for an http(s) URL: host, effective port, scheme family. */
function egressOriginOf(value: string): EgressOrigin | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = normHost(url.hostname);
  if (!host) return null;
  const secure = url.protocol === 'https:';
  return {
    secure,
    host,
    port: url.port ? Number(url.port) : secure ? 443 : 80,
  };
}

/**
 * A guarded build's refusal of a gateway probe, decided over the egress
 * sources the custody read with the key or grant it decided on: `true`
 * refuses, and an unreadable device document's failure answers for a
 * target no other source allows.
 */
export type GatewayEgressDecision = (
  allowance: ModelGatewayEgressAllowance,
) => boolean | ModelGatewayCustodyFailure;

const ALLOWED: GatewayEgressDecision = () => false;
const REFUSED: GatewayEgressDecision = () => true;

/**
 * CAN-10598 (G-2a): whether a guarded build refuses the gateway save's or
 * re-probe's probe to `baseUrl`, with main's gateway sources (`egress-host-sources.ts`): what
 * {@link isBlockedByEgress} allows, and any loopback host; a device gateway
 * host, on any port (main's `ai-gateway` host source); and in a self-host
 * build an origin the account record names (only https URLs main's
 * normalizer accepts) or the configured server's origin, each matched on
 * host, port and scheme family. Main's relay, MCP, provider and GitHub
 * sources are left out on purpose: none is a gateway host.
 *
 * What needs no account (the allow list, the configured server) is awaited
 * here, before the custody decides; the returned decision is synchronous, so
 * nothing is awaited between the custody's one owner read and the send.
 */
export async function gatewayEgressDecision(
  baseUrl: string,
  options: {
    readonly dataRoot: string;
    readonly egressPolicy: DaemonEgressPolicy;
    /** The configured server (`cloud.baseUrl`); null without one. */
    readonly serverBaseUrl: string | null;
  },
): Promise<GatewayEgressDecision> {
  if (
    !(await isBlockedByEgress(baseUrl, options.dataRoot, options.egressPolicy))
  )
    return ALLOWED;
  const target = egressOriginOf(baseUrl);
  if (!target) return REFUSED;
  // Main's loopback rule: all of 127.0.0.0/8, where the check above allows
  // only 127.0.0.1.
  if (isLoopbackHost(target.host)) return ALLOWED;
  const selfHost = options.egressPolicy.profile === 'self-host';
  const isTarget = (origin: EgressOrigin | null): boolean =>
    origin !== null &&
    origin.host === target.host &&
    origin.port === target.port &&
    origin.secure === target.secure;
  // The configured server needs no custody source, so no failure refuses it.
  if (
    selfHost &&
    options.serverBaseUrl !== null &&
    isTarget(egressOriginOf(options.serverBaseUrl))
  )
    return ALLOWED;
  return (allowance) => {
    const { deviceHosts } = allowance;
    // Only the sources this build consults: a local-only build never
    // consults the account's origins.
    const accountBaseUrls = selfHost ? allowance.accountBaseUrls : [];
    if (
      !('kind' in deviceHosts) &&
      deviceHosts.some((host) => normHost(host) === target.host)
    )
      return false;
    if (
      accountBaseUrls.some((value) => {
        const normalized = normalizeModelGatewayBaseUrl(value);
        return normalized !== null && isTarget(egressOriginOf(normalized));
      })
    )
      return false;
    // Allowed by no source read: the unread device document may allow it.
    return 'kind' in deviceHosts ? deviceHosts : true;
  };
}

/**
 * CAN-10602 (G-4b-1): the gateway broker's egress check of a route's
 * endpoint, on the same sources as the save's probe, read now. A failed
 * read of the sources refuses.
 */
export async function gatewayRouteBlockedByEgress(
  baseUrl: string,
  options: Parameters<typeof gatewayEgressDecision>[1] & {
    readonly allowance: () => Promise<ModelGatewayEgressAllowance>;
  },
): Promise<boolean> {
  const decide = await gatewayEgressDecision(baseUrl, options);
  return decide(await options.allowance()) !== false;
}

/**
 * E2E builds only: the deterministic local provider a gateway route's
 * upstream goes to, as main's `getMockLlmOrigin` returns it: without a
 * trailing slash, since the broker appends `/v1` for Codex.
 */
export function e2eModelGatewayRequestOrigin(): string | undefined {
  const origin =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_MOCK_LLM_BASE_URL?.trim().replace(/\/+$/, '')
      : undefined;
  return origin || undefined;
}
