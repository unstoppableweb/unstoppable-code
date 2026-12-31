export interface CursorMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

const PINNED_CLI_MCP_CAPABILITIES: CursorMcpCapabilities = {
  http: true,
  sse: true,
};

let lastAdvertised: CursorMcpCapabilities | undefined;

export function recordCursorMcpCapabilities(
  capabilities: CursorMcpCapabilities | undefined,
): void {
  lastAdvertised = {
    http: capabilities?.http === true,
    sse: capabilities?.sse === true,
  };
}

export function cursorMcpCapabilities(): CursorMcpCapabilities {
  return lastAdvertised ?? PINNED_CLI_MCP_CAPABILITIES;
}
