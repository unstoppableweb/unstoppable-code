import type { CursorMcpCapabilities } from '@canopy/core-runtime/node/agent/providers/cursor';

const PINNED_CLI_MCP_CAPABILITIES: CursorMcpCapabilities = {
  http: true,
  sse: true,
};

export function cursorMcpCapabilities(): CursorMcpCapabilities {
  return PINNED_CLI_MCP_CAPABILITIES;
}
