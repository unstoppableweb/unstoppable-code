import type { McpRemoteSignInTarget } from '../../mcp/remote-sign-in';
import type { McpSignInOpenParams } from '../remote-protocol';

export interface McpSignInSession {
  openMcpSignIn(params: McpSignInOpenParams): Promise<void>;
  endMcpSignIn(state: string): void;
  onClosed(listener: () => void): () => void;
}

export function mcpRemoteSignInTarget(options: {
  readonly controllerDeviceId: string;
  readonly session: McpSignInSession | null;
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
