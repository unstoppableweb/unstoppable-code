import { BRAND } from '@canopy/brand/current';
import { createMcpHttpOAuthProbe } from '@canopy/core-runtime/node/mcp-oauth/oauth-probe';
import { noteMcpEgressHost } from '../local-only/mcp-egress-hosts';

const probe = createMcpHttpOAuthProbe({
  clientName: BRAND.internalName,
  noteEgress: noteMcpEgressHost,
});

export const probeMcpHttpOAuthRequirement: typeof probe.probeMcpHttpOAuthRequirement =
  (...args) => probe.probeMcpHttpOAuthRequirement(...args);
export const recordMcpHttpOAuthRequirement: typeof probe.recordMcpHttpOAuthRequirement =
  (...args) => probe.recordMcpHttpOAuthRequirement(...args);
