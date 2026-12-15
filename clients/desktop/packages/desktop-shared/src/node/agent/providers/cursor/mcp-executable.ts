/** The MCP transports a Cursor ACP `initialize` advertised. */
export interface CursorMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

/**
 * What the pinned CLI advertises (docs/cursor-chat.md, MCP over ACP), until
 * a session reports what the installed CLI actually advertised.
 */
const PINNED_CLI_MCP_CAPABILITIES: CursorMcpCapabilities = {
  http: true,
  sse: true,
};

let lastAdvertised: CursorMcpCapabilities | undefined;

/** Records the capabilities a Cursor session's ACP initialization reported. */
export function recordCursorMcpCapabilities(
  capabilities: CursorMcpCapabilities | undefined,
): void {
  lastAdvertised = {
    http: capabilities?.http === true,
    sse: capabilities?.sse === true,
  };
}

/**
 * The capabilities the last Cursor session advertised, or the pinned CLI's
 * when no session has started yet. One Add stages servers against these
 * (CAN-6815), so a CLI without HTTP support records the refusal a session
 * would hit.
 */
export function cursorMcpCapabilities(): CursorMcpCapabilities {
  return lastAdvertised ?? PINNED_CLI_MCP_CAPABILITIES;
}
