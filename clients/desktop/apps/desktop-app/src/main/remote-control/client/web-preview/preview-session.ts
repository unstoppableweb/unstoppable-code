import {
  app,
  net,
  session as electronSession,
  type AuthInfo,
  type Session,
  type WebContents,
} from 'electron';
import {
  previewCertificateVerdict,
  previewPartitionName,
} from './preview-certificates';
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
 * - Its certificate check trusts exactly the certificates it was made
 *   trusting (CAN-8745; `previewCertificateVerdict`), fixed for its life:
 *   Electron caches every verdict per partition, so a person's grant makes
 *   the next generation instead.
 *
 * A closed partition refuses every request until it is prepared again, so
 * nothing in it goes direct or reaches whatever later listens on the old
 * proxy's port. A retired one, replaced by a later generation, refuses
 * every request for good.
 */

/** What the partition needs from its proxy. */
export interface PreviewProxyEndpoint {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
}

/** Open partitions by name, for the login and web contents hooks. */
const open = new Map<string, PreviewPartition>();
/**
 * Challenges already answered. A tab's own `login` handler and the app's
 * both see each challenge; only the first answers it.
 */
const answered = new WeakSet<(username?: string, password?: string) => void>();
/** Sessions whose downloads are already refused. */
const downloadsRefused = new WeakSet<Session>();
let hooksInstalled = false;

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
  if (answered.has(callback)) return true;
  answered.add(callback);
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

/** Which generation a partition is, and the certificates it trusts. */
export interface PreviewPartitionTrust {
  generation: number;
  /** `certificateTrustKey`s; copied, so a later grant can't change it. */
  trusted: readonly string[];
}

export class PreviewPartition {
  /** Replaced by a later generation: it refuses every request for good. */
  private retired = false;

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
    trust: PreviewPartitionTrust,
    /**
     * A live-share followed browser's partition (CAN-10565): its own name,
     * never a paired computer's, and its tabs may show public pages too.
     */
    followed?: { readonly name: string },
  ): Promise<PreviewPartition> {
    installHooks();
    const name =
      followed?.name ?? previewPartitionName(deviceId, trust.generation);
    const publicPages = followed !== undefined;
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
      // Nothing a paired computer's servers send is saved on this computer.
      if (!downloadsRefused.has(session)) {
        downloadsRefused.add(session);
        session.on('will-download', (event) => event.preventDefault());
      }
      // A retired generation refuses first, whatever its tabs ask.
      session.webRequest.onBeforeRequest((details, respond) => {
        respond({
          cancel:
            partition.retired || !allowPreviewRequest(details, { publicPages }),
        });
      });
      const trusted: ReadonlySet<string> = new Set(trust.trusted);
      session.setCertificateVerifyProc((request, verdict) => {
        verdict(previewCertificateVerdict(request, trusted, Date.now()));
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

  /**
   * Retires the partition when a later generation replaces it: every request
   * it is asked for is refused from now on, and its connections close.
   */
  async retire(): Promise<void> {
    this.retired = true;
    await this.close();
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
