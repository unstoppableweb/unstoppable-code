/**
 * The public-address rule for MCP OAuth endpoint resolution: the shared
 * core-runtime rule the plugin source gate also uses (CAN-9911). An address
 * embedded by NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`), an IPv4-compatible
 * or IPv4-translated address, and documentation ranges are never public.
 * `packages/mcp-oauth-core/src/network-address.ts` keeps a browser-safe rule
 * without Node's BlockList.
 */
export { isNonPublicIpAddress } from '@canopy/core-runtime/node/non-public-address';
