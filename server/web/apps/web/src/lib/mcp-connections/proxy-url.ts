import { getCapabilityBundleValidationPolicy } from '@/lib/capabilities/capability-bundle-config';

function brokerOrigin(requestOrigin: string): string {
  const configured = process.env.CAPABILITY_MCP_PROXY_ORIGIN?.trim();
  if (!configured) return requestOrigin;
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error('invalid_mcp_proxy_origin');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    getCapabilityBundleValidationPolicy().allowedMcpOrigins?.some(
      (allowedOrigin): boolean => {
        try {
          return new URL(allowedOrigin).origin === parsed.origin;
        } catch {
          return false;
        }
      },
    ) !== true
  )
    throw new Error('invalid_mcp_proxy_origin');
  return parsed.origin;
}

/**
 * A route's MCP proxy URL on the canonical broker origin, or on `origin`
 * itself with `exactOrigin`, as a cloud run's bundle names its session's
 * origin (CAN-6439).
 */
export function mcpProxyUrlForRoute(
  routeId: string,
  origin: string,
  options: { readonly exactOrigin?: boolean } = {},
): string {
  return new URL(
    `/api/v1/mcp-proxy/${encodeURIComponent(routeId)}`,
    options.exactOrigin === true
      ? new URL(origin).origin
      : brokerOrigin(origin),
  ).toString();
}

/** The cloud agent-actions MCP endpoint on the canonical broker origin. */
export function agentActionsMcpUrl(origin: string): string {
  return new URL('/api/v1/agent-actions/mcp', brokerOrigin(origin)).toString();
}
