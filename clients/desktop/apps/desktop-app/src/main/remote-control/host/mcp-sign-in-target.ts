import type { McpRemoteSignInTarget } from '../../mcp/remote-sign-in';
import type { McpSignInOpenParams } from '../remote-protocol';

/** The part of a host session an MCP sign-in uses. */
export interface McpSignInSession {
  openMcpSignIn(params: McpSignInOpenParams): Promise<void>;
  endMcpSignIn(state: string): void;
  onClosed(listener: () => void): () => void;
}

/**
 * The controller behind a remote window, as the MCP sign-in sees it
 * (CAN-7788). The sign-in is bound to `session`, the one the window's call
 * came in on; it is null when that session is already gone, and the start
 * fails.
 */
export function mcpRemoteSignInTarget(options: {
  readonly controllerDeviceId: string;
  readonly session: McpSignInSession | null;
  /** The controller's id for the start; its page carries it back. */
  readonly startId: string;
}): McpRemoteSignInTarget | null {
  const { session } = options;
  if (!session) return null;
  return {
    controllerDeviceId: options.controllerDeviceId,
    session,
    open: (page): Promise<void> =>
      session.openMcpSignIn({ ...page, startId: options.startId }),
    end: (state: string): void => session.endMcpSignIn(state),
    onClosed: (listener: () => void): (() => void) =>
      session.onClosed(listener),
  };
}
