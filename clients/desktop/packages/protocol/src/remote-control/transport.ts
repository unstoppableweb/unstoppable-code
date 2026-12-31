export interface RemoteIpcTransport {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: (...args: unknown[]) => void): () => void;
}

export interface BrowserRemoteIpcTransport extends RemoteIpcTransport {
  invokeWithInstallRefreshToken?(
    channel: string,
    args: readonly unknown[],
    installRefreshToken: string,
  ): Promise<unknown>;
  invokeWithDeadline?(
    channel: string,
    args: readonly unknown[],
    deadline: InvokeDeadline,
  ): Promise<unknown>;
}

export interface InvokeDeadline {
  readonly expiresAt: number;
  readonly onSettled?: () => void;
}

export const REMOTE_TRANSPORT_DISCONNECTED_CODE =
  'remote_transport_disconnected';

export class RemoteTransportDisconnectedError extends Error {
  readonly code = REMOTE_TRANSPORT_DISCONNECTED_CODE;
  readonly outcome = 'unknown';
  constructor(channel: string) {
    super(`The connection closed before "${channel}" finished.`);
    this.name = 'RemoteTransportDisconnectedError';
  }
}
