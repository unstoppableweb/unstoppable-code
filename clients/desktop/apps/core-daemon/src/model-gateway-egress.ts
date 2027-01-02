import type {
  ModelGatewayCustodyFailure,
  ModelGatewayEgressAllowance,
} from '@canopy/core-runtime/node/vault';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { DaemonEgressPolicy } from './egress-policy';
import { isBlockedByEgress } from './integration-credential-validate';
import { isLoopbackHost } from './environment-proxy';

declare const __CANOPY_E2E__: boolean | undefined;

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

export type GatewayEgressDecision = (
  allowance: ModelGatewayEgressAllowance,
) => boolean | ModelGatewayCustodyFailure;

const ALLOWED: GatewayEgressDecision = () => false;
const REFUSED: GatewayEgressDecision = () => true;

export async function gatewayEgressDecision(
  baseUrl: string,
  options: {
    readonly dataRoot: string;
    readonly egressPolicy: DaemonEgressPolicy;
    readonly serverBaseUrl: string | null;
  },
): Promise<GatewayEgressDecision> {
  if (
    !(await isBlockedByEgress(baseUrl, options.dataRoot, options.egressPolicy))
  )
    return ALLOWED;
  const target = egressOriginOf(baseUrl);
  if (!target) return REFUSED;
  if (isLoopbackHost(target.host)) return ALLOWED;
  const selfHost = options.egressPolicy.profile === 'self-host';
  const isTarget = (origin: EgressOrigin | null): boolean =>
    origin !== null &&
    origin.host === target.host &&
    origin.port === target.port &&
    origin.secure === target.secure;
  if (
    selfHost &&
    options.serverBaseUrl !== null &&
    isTarget(egressOriginOf(options.serverBaseUrl))
  )
    return ALLOWED;
  return (allowance) => {
    const { deviceHosts } = allowance;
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
    return 'kind' in deviceHosts ? deviceHosts : true;
  };
}

export async function gatewayRouteBlockedByEgress(
  baseUrl: string,
  options: Parameters<typeof gatewayEgressDecision>[1] & {
    readonly allowance: () => Promise<ModelGatewayEgressAllowance>;
  },
): Promise<boolean> {
  const decide = await gatewayEgressDecision(baseUrl, options);
  return decide(await options.allowance()) !== false;
}

export function e2eModelGatewayRequestOrigin(): string | undefined {
  const origin =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_MOCK_LLM_BASE_URL?.trim().replace(/\/+$/, '')
      : undefined;
  return origin || undefined;
}
