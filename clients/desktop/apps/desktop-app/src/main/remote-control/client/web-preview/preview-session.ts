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

export interface PreviewProxyEndpoint {
  readonly proxyRules: string;
  readonly credentials: { username: string; password: string };
}

const open = new Map<string, PreviewPartition>();
const answered = new WeakSet<(username?: string, password?: string) => void>();
const downloadsRefused = new WeakSet<Session>();
let hooksInstalled = false;

function partitionOf(session: Session): PreviewPartition | null {
  for (const partition of open.values())
    if (partition.session === session) return partition;
  return null;
}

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

export interface PreviewPartitionTrust {
  generation: number;
  trusted: readonly string[];
}

export class PreviewPartition {
  private retired = false;

  private constructor(
    readonly name: string,
    readonly session: Session,
    private readonly endpoint: PreviewProxyEndpoint,
  ) {}

  get credentials(): { username: string; password: string } {
    return this.endpoint.credentials;
  }

  static async prepare(
    deviceId: string,
    endpoint: PreviewProxyEndpoint,
    trust: PreviewPartitionTrust,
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
      if (!downloadsRefused.has(session)) {
        downloadsRefused.add(session);
        session.on('will-download', (event) => event.preventDefault());
      }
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

  async retire(): Promise<void> {
    this.retired = true;
    await this.close();
  }

  async close(): Promise<void> {
    if (open.get(this.name) === this) open.delete(this.name);
    this.session.webRequest.onBeforeRequest((_details, respond) => {
      respond({ cancel: true });
    });
    await this.session.closeAllConnections();
    await this.session.clearAuthCache();
  }
}
