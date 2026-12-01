import type { CapabilityBundleValidationPolicy } from '@canopy/protocol/capability-bundle';

/**
 * Server-side validation policy for capability bundles.
 * The unset/empty configuration intentionally returns an empty list
 * and rejects direct vendor origins.
 */
export function getCapabilityBundleValidationPolicy(): CapabilityBundleValidationPolicy {
  const allowedMcpOrigins = (process.env.CAPABILITY_MCP_PROXY_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return { allowedMcpOrigins };
}
