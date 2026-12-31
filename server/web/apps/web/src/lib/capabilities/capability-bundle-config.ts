import type { CapabilityBundleValidationPolicy } from '@canopy/protocol/capability-bundle';

export function getCapabilityBundleValidationPolicy(): CapabilityBundleValidationPolicy {
  const allowedMcpOrigins = (process.env.CAPABILITY_MCP_PROXY_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return { allowedMcpOrigins };
}
