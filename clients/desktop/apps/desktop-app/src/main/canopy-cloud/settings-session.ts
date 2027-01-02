import { app, net, session as electronSession, type Session } from 'electron';
import { z } from 'zod';
import { BRAND } from '@canopy/brand/current';
import {
  SettingsOperationError,
  settingsBootstrapSchema,
  settingsOperationRequest,
  type SettingsErrorCode,
} from '@canopy/protocol/settings';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  type CanopyCloudCredentialContext,
} from './client';
import {
  getCanopyCloudCredentials,
  hasCanopyCloudIdentityChanged,
  peekCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const SETTINGS_BRIDGE_PARTITION = 'canopy-settings-bridge';
export const SETTINGS_BRIDGE_IDLE_MS = 15 * 60 * 1000;
export const SETTINGS_BRIDGE_SIGN_OUT_TIMEOUT_MS = 2_000;
const CLEAR_STORAGE_TIMEOUT_MS = 2_000;
const MINT_STEP_TIMEOUT_MS = 15_000;
const MINT_FAILURE_COOLDOWN_MS = 30_000;
export const SETTINGS_BRIDGE_MINT_BOOTSTRAP_TTL_MS = 30_000;
const AUTH_LINK_REDIRECT_PATH = '/';
const SIGN_OUT_PATH = '/api/auth/sign-out';
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

export type SettingsBridgeState =
  | 'uninitialized'
  | 'minting'
  | 'ready'
  | 'expired'
  | 'disposed';

export type SettingsBridgeDisposeReason =
  | 'idle'
  | 'account_changed'
  | 'origin_changed'
  | 'quit'
  | 'identity_mismatch'
  | 'revoked';

export interface SettingsBridgeRequestInit {
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  authOrigin?: boolean;
  rejectedCredentialOn401?: boolean;
}

const authLinkMintResponseSchema = z.looseObject({ url: z.string() });

function settingsError(
  code: SettingsErrorCode,
  message?: string,
  status?: number,
): SettingsOperationError {
  return new SettingsOperationError({
    code,
    ...(message === undefined ? {} : { message }),
    ...(status === undefined ? {} : { status }),
  });
}

function sessionEndedError(): SettingsOperationError {
  return settingsError('expired', 'The hosted settings session ended.');
}

function discardedResponseError(method: string): SettingsOperationError {
  return SAFE_METHODS.has(method)
    ? sessionEndedError()
    : settingsError('uncertain');
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    throw settingsError('unauthenticated', 'Cloud base URL is invalid.');
  }
}

function combinedSignal(
  signals: readonly (AbortSignal | undefined)[],
  timeoutMs?: number,
): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const attached: AbortSignal[] = [];
  for (const signal of signals) {
    if (signal === undefined) continue;
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', abort, { once: true });
    attached.push(signal);
  }
  const timer =
    timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
  if (timer !== undefined && typeof timer === 'object' && 'unref' in timer)
    timer.unref();
  return {
    signal: controller.signal,
    release: (): void => {
      if (timer !== undefined) clearTimeout(timer);
      for (const signal of attached) signal.removeEventListener('abort', abort);
    },
  };
}

function headersFrom(
  raw: Readonly<Record<string, string | readonly string[]>>,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === 'string') headers.append(name, value);
    else for (const item of value) headers.append(name, item);
  }
  return headers;
}

interface SessionRequestInit {
  method: string;
  headers: Readonly<Record<string, string>>;
  body?: string | Uint8Array;
  origin?: string;
  signal: AbortSignal;
  onDone?: () => void;
}

function requestInSession(
  ses: Session,
  url: string,
  init: SessionRequestInit,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (init.signal.aborted) {
      init.onDone?.();
      reject(abortError());
      return;
    }
    let settled = false;
    let bodyFinished = false;
    let done = false;
    let failBody: (error: Error) => void = () => undefined;
    const markDone = (): void => {
      if (done) return;
      done = true;
      init.signal.removeEventListener('abort', onAbort);
      init.onDone?.();
    };
    const request = net.request({
      session: ses,
      url,
      method: init.method,
      credentials: 'include',
      redirect: 'manual',
      cache: 'no-store',
      ...(init.origin === undefined ? {} : { origin: init.origin }),
    });
    function onAbort(): void {
      request.abort();
      if (!settled) {
        settled = true;
        markDone();
        reject(abortError());
      } else {
        failBody(abortError());
      }
    }
    init.signal.addEventListener('abort', onAbort, { once: true });

    request.on('redirect', (statusCode, _method, redirectUrl, headers) => {
      if (settled) return;
      settled = true;
      markDone();
      try {
        const responseHeaders = headersFrom(headers);
        responseHeaders.set('location', redirectUrl);
        resolve(
          new Response(null, { status: statusCode, headers: responseHeaders }),
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Invalid redirect'));
      }
    });
    request.on('response', (message) => {
      if (settled) return;
      settled = true;
      const finish = (): void => {
        bodyFinished = true;
        markDone();
      };
      let body: ReadableStream<Uint8Array> | null = null;
      if (
        NULL_BODY_STATUSES.has(message.statusCode) ||
        init.method === 'HEAD'
      ) {
        finish();
      } else {
        body = new ReadableStream<Uint8Array>({
          start(controller): void {
            failBody = (error: Error): void => {
              if (bodyFinished) return;
              finish();
              controller.error(error);
            };
            message.on('data', (chunk: Buffer) => {
              if (!bodyFinished) controller.enqueue(new Uint8Array(chunk));
            });
            message.on('end', () => {
              if (bodyFinished) return;
              finish();
              controller.close();
            });
            message.on('error', (error: Error) => failBody(error));
            message.on('aborted', () => failBody(abortError()));
          },
          cancel(): void {
            finish();
            request.abort();
          },
        });
      }
      try {
        resolve(
          new Response(body, {
            status: message.statusCode,
            statusText: message.statusMessage,
            headers: headersFrom(message.headers),
          }),
        );
      } catch (error) {
        finish();
        request.abort();
        reject(error instanceof Error ? error : new Error('Invalid response'));
      }
    });
    request.on('error', (error: Error) => {
      if (!settled) {
        settled = true;
        markDone();
        reject(error);
        return;
      }
      failBody(error);
    });
    try {
      for (const [name, value] of Object.entries(init.headers))
        request.setHeader(name, value);
      if (init.body !== undefined)
        request.write(
          typeof init.body === 'string' ? init.body : Buffer.from(init.body),
        );
      request.end();
    } catch (error) {
      if (!settled) {
        settled = true;
        markDone();
        request.abort();
        reject(error instanceof Error ? error : new Error('Request failed'));
      }
    }
  });
}

let bridgePartitionSession: Session | null = null;

function bridgePartition(): Session {
  if (bridgePartitionSession !== null) return bridgePartitionSession;
  const ses = electronSession.fromPartition(SETTINGS_BRIDGE_PARTITION, {
    cache: false,
  });
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  bridgePartitionSession = ses;
  return ses;
}

let partitionTeardown: Promise<void> = Promise.resolve();

function notePartitionTeardown(teardown: Promise<void>): void {
  partitionTeardown = Promise.all([partitionTeardown, teardown]).then(
    () => undefined,
    () => undefined,
  );
}

function withTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

function mintFailure(error: unknown): SettingsOperationError {
  if (error instanceof SettingsOperationError) return error;
  if (error instanceof CanopyCloudClientError) {
    switch (error.code) {
      case 'cloud-not-configured':
      case 'missing-api-key':
        return settingsError('unauthenticated');
      case 'network-error':
        return settingsError('offline');
      case 'invalid-response':
        return settingsError('invalid_response');
      case 'http-error': {
        const status = error.status;
        if (status === 403) return settingsError('expired', undefined, 403);
        if (status === 401)
          return settingsError('unauthenticated', undefined, 401);
        if (status === 404)
          return settingsError('unsupported_server', undefined, 404);
        return settingsError('failed', undefined, status);
      }
      default:
        return settingsError('failed');
    }
  }
  return settingsError('failed');
}

export async function settingsBridgeCredentials(
  accountId: string,
): Promise<CanopyCloudCredentialContext> {
  let credentials: Awaited<ReturnType<typeof getCanopyCloudCredentials>>;
  try {
    credentials = await getCanopyCloudCredentials();
  } catch {
    throw settingsError('unauthenticated');
  }
  if (credentials.account === undefined || credentials.account.id !== accountId)
    throw settingsError('unauthenticated', 'Account changed');
  return {
    baseUrl: credentials.baseUrl,
    apiKey: credentials.apiKey,
    account: credentials.account,
    capabilities: credentials.capabilities,
  };
}

function accountBootstrapRequest(): { method: string; path: string } {
  return settingsOperationRequest('settings.bootstrap', {});
}

export class SettingsBridgeSession {
  readonly accountId: string;
  readonly generation: number;
  readonly baseUrl: string;
  readonly origin: string;

  private currentState: SettingsBridgeState = 'uninitialized';
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(state: SettingsBridgeState) => void>();
  private minting: Promise<void> | null = null;
  private mintEpoch = 0;
  private remintAvailable = false;
  private lastMintFailure: {
    error: SettingsOperationError;
    at: number;
  } | null = null;
  private cookiesIssued = false;
  private retainedStreams = 0;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private disposal: Promise<void> | null = null;
  private mintBootstrap: { body: string; epoch: number; at: number } | null =
    null;

  constructor(options: {
    accountId: string;
    generation: number;
    baseUrl: string;
  }) {
    this.accountId = options.accountId;
    this.generation = options.generation;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.origin = originOf(this.baseUrl);
  }

  get state(): SettingsBridgeState {
    return this.currentState;
  }

  onStateChange(listener: (state: SettingsBridgeState) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  ensureReady(options: { userInitiated?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.reject(sessionEndedError());
    if (this.minting !== null) return this.minting;
    const userInitiated = options.userInitiated === true;
    if (this.currentState === 'ready') return Promise.resolve();
    if (this.currentState === 'expired') {
      if (!userInitiated || !this.remintAvailable)
        return Promise.reject(sessionEndedError());
      this.remintAvailable = false;
    } else if (
      this.lastMintFailure !== null &&
      !userInitiated &&
      Date.now() - this.lastMintFailure.at < MINT_FAILURE_COOLDOWN_MS
    ) {
      return Promise.reject(
        new SettingsOperationError(this.lastMintFailure.error.toPayload()),
      );
    }
    const minting = this.mint().finally(() => {
      if (this.minting === minting) this.minting = null;
    });
    this.minting = minting;
    return minting;
  }

  async fetch(
    path: string,
    init: SettingsBridgeRequestInit,
  ): Promise<Response> {
    if (this.disposed) throw sessionEndedError();
    const url = this.resolve(path);
    await this.ensureReady();
    if (this.disposed) throw sessionEndedError();
    const epoch = this.mintEpoch;
    const method = init.method.toUpperCase();
    const reused = this.takeMintBootstrap(method, path);
    if (reused !== null) {
      this.touch();
      return reused;
    }
    this.inFlight += 1;
    this.clearIdleTimer();
    try {
      const response = await this.sendRequest(url, {
        method,
        headers: init.headers ?? {},
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.authOrigin === true || !SAFE_METHODS.has(method)
          ? { origin: this.origin }
          : {}),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
      if (this.isStale(epoch)) {
        void response.body?.cancel().catch(() => undefined);
        throw discardedResponseError(method);
      }
      if (
        response.status === 401 &&
        init.rejectedCredentialOn401 !== true &&
        this.currentState === 'ready'
      ) {
        this.remintAvailable = true;
        this.setState('expired');
      }
      return response;
    } catch (error) {
      if (this.isStale(epoch)) throw discardedResponseError(method);
      throw error;
    } finally {
      this.inFlight -= 1;
      this.touch();
    }
  }

  retainStream(): () => void {
    if (this.disposed) return () => undefined;
    this.retainedStreams += 1;
    this.clearIdleTimer();
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.retainedStreams -= 1;
      this.touch();
    };
  }

  dispose(reason: SettingsBridgeDisposeReason): Promise<void> {
    if (this.disposal !== null) return this.disposal;
    this.disposed = true;
    this.mintBootstrap = null;
    this.clearIdleTimer();
    this.lifetime.abort();
    if (currentSession === this) currentSession = null;
    const teardown = this.cookiesIssued
      ? this.signOutAndClear()
      : Promise.resolve();
    this.disposal = teardown;
    notePartitionTeardown(teardown);
    if (reason === 'identity_mismatch')
      logMainProcessWarn('[settings-bridge] Disposed: identity mismatch', {
        generation: this.generation,
      });
    this.setState('disposed');
    this.listeners.clear();
    return teardown;
  }

  private resolve(path: string): string {
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.startsWith('/\\')
    )
      throw settingsError('failed', 'Invalid settings request path');
    const url = `${this.baseUrl}${path}`;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw settingsError('failed', 'Invalid settings request path');
    }
    if (origin !== this.origin)
      throw settingsError('failed', 'Invalid settings request path');
    return url;
  }

  private takeMintBootstrap(method: string, path: string): Response | null {
    if (!SAFE_METHODS.has(method)) this.mintBootstrap = null;
    const entry = this.mintBootstrap;
    const bootstrapPath = accountBootstrapRequest().path;
    if (
      entry === null ||
      method !== 'GET' ||
      path.split('?')[0] !== bootstrapPath
    )
      return null;
    this.mintBootstrap = null;
    if (path !== bootstrapPath) return null;
    if (
      entry.epoch !== this.mintEpoch ||
      Date.now() - entry.at > SETTINGS_BRIDGE_MINT_BOOTSTRAP_TTL_MS
    )
      return null;
    return new Response(entry.body, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private isStale(epoch: number): boolean {
    return this.disposed || epoch !== this.mintEpoch;
  }

  private setState(next: SettingsBridgeState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next);
      } catch {}
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private touch(): void {
    this.clearIdleTimer();
    if (this.disposed || this.inFlight > 0 || this.retainedStreams > 0) return;
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0 && this.retainedStreams === 0)
        void this.dispose('idle');
    }, SETTINGS_BRIDGE_IDLE_MS);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.idleTimer = timer;
  }

  private sendRequest(
    url: string,
    init: Omit<SessionRequestInit, 'signal'> & {
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<Response> {
    const { signal, timeoutMs, ...rest } = init;
    const combined = combinedSignal([this.lifetime.signal, signal], timeoutMs);
    return requestInSession(bridgePartition(), url, {
      ...rest,
      signal: combined.signal,
      onDone: combined.release,
    });
  }

  private async mint(): Promise<void> {
    this.mintEpoch += 1;
    const epoch = this.mintEpoch;
    this.mintBootstrap = null;
    this.setState('minting');
    let consumed = false;
    try {
      const credentials = await settingsBridgeCredentials(this.accountId);
      this.assertCurrent(epoch);
      if (normalizeBaseUrl(credentials.baseUrl) !== this.baseUrl) {
        void this.dispose('origin_changed');
        throw sessionEndedError();
      }
      const accountId = credentials.account?.id;
      if (accountId === undefined) throw settingsError('unauthenticated');
      const consumeUrl = await this.requestAuthLink(credentials);
      this.assertCurrent(epoch);
      await partitionTeardown;
      this.assertCurrent(epoch);
      consumed = true;
      this.cookiesIssued = true;
      await this.consumeAuthLink(consumeUrl);
      this.assertCurrent(epoch);
      const bootstrap = await this.readMintBootstrap();
      this.assertCurrent(epoch);
      if (bootstrap.viewerId !== accountId) {
        await this.dispose('identity_mismatch');
        throw settingsError('expired', 'Hosted session identity mismatch');
      }
      this.mintBootstrap = { body: bootstrap.body, epoch, at: Date.now() };
      this.lastMintFailure = null;
      this.setState('ready');
      this.touch();
    } catch (error) {
      if (this.isStale(epoch)) throw sessionEndedError();
      const failure = mintFailure(error);
      logMainProcessWarn('[settings-bridge] Session mint failed', {
        code: failure.code,
        status: failure.status,
      });
      if (consumed) {
        const teardown = this.signOutAndClear();
        notePartitionTeardown(teardown);
        await teardown;
      }
      if (failure.code === 'expired') {
        this.remintAvailable = false;
        this.setState('expired');
      } else {
        this.lastMintFailure = { error: failure, at: Date.now() };
        this.setState('uninitialized');
      }
      this.touch();
      throw failure;
    }
  }

  private assertCurrent(epoch: number): void {
    if (this.isStale(epoch)) throw sessionEndedError();
  }

  private async requestAuthLink(
    credentialContext: CanopyCloudCredentialContext,
  ): Promise<string> {
    const payload = await requestCanopyCloudJson<unknown>(
      `/api/v1/${BRAND.web.apiNamespace}/auth-link`,
      {
        method: 'POST',
        body: JSON.stringify({ redirectPath: AUTH_LINK_REDIRECT_PATH }),
        credentialContext,
        timeoutMs: MINT_STEP_TIMEOUT_MS,
        signal: this.lifetime.signal,
      },
    );
    const parsed = authLinkMintResponseSchema.safeParse(payload);
    if (!parsed.success) throw settingsError('invalid_response');
    return this.trustedConsumeUrl(parsed.data.url);
  }

  private trustedConsumeUrl(value: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw settingsError('invalid_response');
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.origin !== this.origin ||
      url.username !== '' ||
      url.password !== '' ||
      url.pathname !== `/api/v1/${BRAND.web.apiNamespace}/auth-link/consume`
    )
      throw settingsError('invalid_response');
    return url.toString();
  }

  private async consumeAuthLink(consumeUrl: string): Promise<void> {
    let response: Response;
    try {
      response = await this.sendRequest(consumeUrl, {
        method: 'GET',
        headers: {},
        timeoutMs: MINT_STEP_TIMEOUT_MS,
      });
    } catch {
      throw settingsError('offline');
    }
    void response.body?.cancel().catch(() => undefined);
    if (response.status !== 303)
      throw settingsError('failed', undefined, response.status);
    const location = response.headers.get('location');
    let target: URL;
    try {
      target = new URL(location ?? '', consumeUrl);
    } catch {
      throw settingsError('invalid_response');
    }
    if (location === null || target.origin !== this.origin)
      throw settingsError('invalid_response');
    if (target.pathname === '/login' || target.pathname.startsWith('/login/'))
      throw settingsError('expired', 'The login link was not accepted');
  }

  private async readMintBootstrap(): Promise<{
    viewerId: string;
    body: string;
  }> {
    const request = accountBootstrapRequest();
    let response: Response;
    try {
      response = await this.sendRequest(`${this.baseUrl}${request.path}`, {
        method: request.method,
        headers: { Accept: 'application/json' },
        timeoutMs: MINT_STEP_TIMEOUT_MS,
      });
    } catch {
      throw settingsError('offline');
    }
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      throw settingsError('unsupported_server', undefined, 404);
    }
    if (response.status === 401) {
      void response.body?.cancel().catch(() => undefined);
      throw settingsError('expired', undefined, 401);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw settingsError('failed', undefined, response.status);
    }
    let body: string;
    let json: unknown;
    try {
      body = await response.text();
      json = JSON.parse(body);
    } catch {
      throw settingsError('invalid_response');
    }
    const parsed = settingsBootstrapSchema.safeParse(json);
    if (!parsed.success) throw settingsError('invalid_response');
    return { viewerId: parsed.data.viewer.id, body };
  }

  private async signOutAndClear(): Promise<void> {
    const ses = bridgePartition();
    const controller = new AbortController();
    const signOut = requestInSession(ses, `${this.baseUrl}${SIGN_OUT_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      origin: this.origin,
      signal: controller.signal,
    }).then((response) => response.body?.cancel());
    await withTimeout(signOut, SETTINGS_BRIDGE_SIGN_OUT_TIMEOUT_MS);
    controller.abort();
    await withTimeout(ses.clearStorageData(), CLEAR_STORAGE_TIMEOUT_MS);
  }
}

let currentSession: SettingsBridgeSession | null = null;
let generationCounter = 0;

export async function acquireSettingsBridgeSession(
  accountId: string,
): Promise<SettingsBridgeSession> {
  const credentials = await settingsBridgeCredentials(accountId);
  const baseUrl = normalizeBaseUrl(credentials.baseUrl);
  const existing = currentSession;
  if (existing !== null) {
    if (existing.accountId !== accountId)
      void existing.dispose('account_changed');
    else if (existing.baseUrl !== baseUrl)
      void existing.dispose('origin_changed');
    else return existing;
  }
  generationCounter += 1;
  const created = new SettingsBridgeSession({
    accountId,
    generation: generationCounter,
    baseUrl,
  });
  currentSession = created;
  return created;
}

export function peekSettingsBridgeSession(): SettingsBridgeSession | null {
  return currentSession;
}

export async function disposeAllSettingsBridgeSessions(
  reason: SettingsBridgeDisposeReason,
): Promise<void> {
  const existing = currentSession;
  currentSession = null;
  if (existing !== null) await existing.dispose(reason);
}

let lifecycleTeardown: (() => void) | null = null;

export function installSettingsBridgeLifecycle(): () => void {
  if (lifecycleTeardown !== null) return lifecycleTeardown;
  let previous: CanopyCloudAccountEntry | null | undefined =
    peekCanopyCloudAccount() ?? undefined;
  const unsubscribe = subscribeCanopyCloudAccountChanges((entry) => {
    const last = previous;
    previous = entry;
    if (entry === null) {
      void disposeAllSettingsBridgeSessions('revoked');
      return;
    }
    if (
      last === undefined ||
      last === null ||
      last.apiKey !== entry.apiKey ||
      hasCanopyCloudIdentityChanged(last, entry)
    )
      void disposeAllSettingsBridgeSessions('account_changed');
  });
  const onBeforeQuit = (): void => {
    void disposeAllSettingsBridgeSessions('quit');
  };
  app.on('before-quit', onBeforeQuit);
  const teardown = (): void => {
    if (lifecycleTeardown !== teardown) return;
    lifecycleTeardown = null;
    unsubscribe();
    app.removeListener('before-quit', onBeforeQuit);
  };
  lifecycleTeardown = teardown;
  return teardown;
}
