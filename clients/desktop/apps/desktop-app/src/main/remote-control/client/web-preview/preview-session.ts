import { isDeviceId } from '@canopy/protocol/device-relay';
import {
  app,
  net,
  session as electronSession,
  type AuthInfo,
  type Session,
  type WebContents,
} from 'electron';
import { PREVIEW_WARM_UP_URL } from './preview-proxy';
import { allowPreviewRequest } from './request-origin';

/**
 * One paired computer's preview partition (CAN-8742;
 * docs/remote-control-protocol.md "Controller proxy"). Preview tabs load
 * through it and never share it with a browser profile:
 *
 * - `fixed_servers` with `<-loopback>` sends every request to the preview
 *   proxy, loopback included, so the proxy decides every destination. A
 *   PAC script can't route loopback (spike result 3).
 * - Kept in memory: nothing a paired computer's servers set, such as
 *   cookies or cached pages, outlives the app here.
 * - Right after `setProxy` a request the proxy answers itself fills the
 *   partition's credential cache, since Chromium never answers a proxy
 *   challenge for a WebSocket or a service worker script (spike result 4).
 *   Later challenges are answered by `answerPreviewProxyLogin`.
 * - The spellchecker's dictionary download is off, every permission is
 *   refused, and `allowPreviewRequest` decides which requests leave a tab.
 * - Every web contents on the partition limits WebRTC to proxied traffic
 *   (`disable_non_proxied_udp`), so a page can't send UDP around the proxy.
 *
 * A closed partition refuses every request until it is prepared again, so
 * nothing in it goes direct or reaches whatever later listens on the old
 * proxy's port.
 */

const PARTITION_PREFIX = 'canopy-browser-remote-';

/** What the partition needs from its proxy. */
export interface PreviewProxyEndpoint {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
}

/** Open partitions by name, for the login and web contents hooks. */
const open = new Map<string, PreviewPartition>();
let hooksInstalled = false;

/** The partition name of one paired computer's preview tabs. */
export function previewPartitionName(deviceId: string): string {
  if (!isDeviceId(deviceId)) throw new Error('Invalid device ID.');
  return `${PARTITION_PREFIX}${deviceId}`;
}

function partitionOf(session: Session): PreviewPartition | null {
  for (const partition of open.values())
    if (partition.session === session) return partition;
  return null;
}

/**
 * Answers a proxy challenge from a preview partition with its credential.
 * Returns false for any other challenge, which the caller handles as
 * before. A web contents with its own `login` handler, such as an in-app
 * browser tab, must call this first (CAN-8744).
 */
export function answerPreviewProxyLogin(
  contents: WebContents | null,
  authInfo: AuthInfo,
  callback: (username?: string, password?: string) => void,
): boolean {
  if (!authInfo.isProxy || contents === null) return false;
  const partition = partitionOf(contents.session);
  if (!partition) return false;
  const { username, password } = partition.credentials;
  callback(username, password);
  return true;
}

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  app.on('login', (event, contents, _details, authInfo, callback) => {
    if (answerPreviewProxyLogin(contents, authInfo, callback))
      event.preventDefault();
  });
  app.on('web-contents-created', (_event, contents) => {
    if (partitionOf(contents.session))
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  });
}

export class PreviewPartition {
  private constructor(
    readonly name: string,
    readonly session: Session,
    private readonly endpoint: PreviewProxyEndpoint,
  ) {}

  get credentials(): { username: string; password: string } {
    return this.endpoint.credentials;
  }

  /**
   * Points the partition at `endpoint`, the proxy for `deviceId`, and fills
   * its credential cache. A partition opened before for the same computer
   * forgets the old credential first.
   */
  static async prepare(
    deviceId: string,
    endpoint: PreviewProxyEndpoint,
  ): Promise<PreviewPartition> {
    installHooks();
    const name = previewPartitionName(deviceId);
    const session = electronSession.fromPartition(name);
    const partition = new PreviewPartition(name, session, endpoint);
    open.set(name, partition);
    try {
      session.setSpellCheckerEnabled(false);
      session.setSpellCheckerLanguages([]);
      session.setPermissionRequestHandler((_contents, _permission, decide) =>
        decide(false),
      );
      session.setPermissionCheckHandler(() => false);
      session.webRequest.onBeforeRequest((details, respond) => {
        respond({ cancel: !allowPreviewRequest(details) });
      });
      await session.setProxy({
        mode: 'fixed_servers',
        proxyRules: endpoint.proxyRules,
        // Removes Chromium's implicit loopback bypass, so loopback reaches
        // the proxy too (spike result 1).
        proxyBypassRules: '<-loopback>',
      });
      await session.clearAuthCache();
      await session.closeAllConnections();
      await partition.warmUp();
    } catch (error) {
      if (open.get(name) === partition) open.delete(name);
      throw error;
    }
    return partition;
  }

  /** Loads the proxy's own answer, so the partition holds its credential. */
  private warmUp(): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = net.request({
        url: PREVIEW_WARM_UP_URL,
        session: this.session,
        useSessionCookies: false,
      });
      request.on('login', (authInfo, answer) => {
        if (authInfo.isProxy)
          answer(this.credentials.username, this.credentials.password);
        else answer();
      });
      request.on('response', (response) => {
        response.on('data', () => undefined);
        response.on('end', () => {
          if (response.statusCode === 204) resolve();
          else
            reject(
              new Error(
                `The preview proxy answered its warm-up with ${String(response.statusCode)}.`,
              ),
            );
        });
      });
      request.on('error', reject);
      request.end();
    });
  }

  /** Drops the partition's connections and credential. */
  async close(): Promise<void> {
    if (open.get(this.name) === this) open.delete(this.name);
    this.session.webRequest.onBeforeRequest((_details, respond) => {
      respond({ cancel: true });
    });
    await this.session.closeAllConnections();
    await this.session.clearAuthCache();
  }
}
