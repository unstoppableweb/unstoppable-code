import type { AuthInfo, BrowserWindow, WebContents } from 'electron';

export interface RemotePreviewSender {
  deviceId: string;
  hostsPreview: boolean;
}

export interface RemotePreviewBrowserPort {
  partition(deviceId: string): Promise<string>;
  hostWindow(deviceId: string): BrowserWindow | null;
  remoteSender(sender: WebContents): RemotePreviewSender | null;
  answerProxyLogin(
    contents: WebContents,
    authInfo: AuthInfo,
    callback: (username?: string, password?: string) => void,
  ): boolean;
  trustCertificate(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<'trusted' | 'limit' | 'unavailable'>;
  session(deviceId: string): object | null;
}

let port: RemotePreviewBrowserPort | null = null;

export function setRemotePreviewBrowserPort(
  next: RemotePreviewBrowserPort | null,
): void {
  port = next;
}

export function getRemotePreviewBrowserPort(): RemotePreviewBrowserPort | null {
  return port;
}
