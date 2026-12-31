import type { AuthInfo, BrowserWindow, WebContents } from 'electron';

/** A window that shows a paired computer, as the preview guard sees it. */
export interface RemotePreviewSender {
  deviceId: string;
  /** Only that computer's main window hosts, and so drives, its preview tabs. */
  hostsPreview: boolean;
}

/**
 * What the in-app browser needs from Remote Control to host a paired
 * computer's preview tabs (CAN-8762). Remote Control sets it when it starts;
 * until then preview tabs can't be made.
 */
export interface RemotePreviewBrowserPort {
  /** The partition of `deviceId`'s preview tabs; fails unless it offers preview. */
  partition(deviceId: string): Promise<string>;
  /** The window that shows `deviceId`, which hosts its preview tabs. */
  hostWindow(deviceId: string): BrowserWindow | null;
  /** Who `sender` is if it is any window that shows a paired computer, else null. */
  remoteSender(sender: WebContents): RemotePreviewSender | null;
  /**
   * Answers a preview proxy's challenge; false for any other challenge,
   * which the tab handles as before.
   */
  answerProxyLogin(
    contents: WebContents,
    authInfo: AuthInfo,
    callback: (username?: string, password?: string) => void,
  ): boolean;
  /**
   * A person's grant of one certificate (CAN-8745): `deviceId`'s preview
   * moves to a new partition that also trusts `key`, after which its tabs
   * must be made again; `limit` when its partitions are used up.
   */
  trustCertificate(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<'trusted' | 'limit' | 'unavailable'>;
  /**
   * `deviceId`'s open preview session, an opaque token a certificate prompt
   * is bound to; null while none offers preview.
   */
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
