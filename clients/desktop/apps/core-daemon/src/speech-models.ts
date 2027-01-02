import { readFile } from 'node:fs/promises';
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import {
  defineRuntimeModule,
  type RuntimeModule,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  DEFAULT_SPEECH_MODEL,
  SpeechModelInstallError,
  createCoreDictationHandlers,
  type SpeechModelManifestEntry,
} from '@canopy/core-runtime/dictation';
import {
  RELEASE_VOICE_MODEL_BASE_URL,
  createSpeechModelStoreHost,
  resolveSpeechModelBaseUrl,
  speechModelRedirectMode,
  type SpeechModelFetch,
} from '@canopy/core-runtime/node/dictation';
import {
  createCoreVoiceHandlers,
  type VoiceModelManifestEntry,
} from '@canopy/core-runtime/voice';
import {
  DICTATION_GRANTS,
  DICTATION_INSTRUCTION_DEFINITIONS,
  DICTATION_QUERY_DEFINITIONS,
  DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
  DICTATION_SESSION_OPERATIONS,
  DICTATION_SESSION_STREAM_DEFINITIONS,
  SPEECH_MODEL_PROXY_REVISION,
  VOICE_GRANTS,
  VOICE_INSTRUCTION_DEFINITIONS,
  VOICE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonDictationSessions,
  type DaemonDictationHosts,
} from './dictation-sessions';
import {
  createDaemonEgressPolicy,
  type DaemonBuildProfile,
  type DaemonEgressPolicy,
} from './egress-policy';
import {
  effectivePort,
  environmentProxyFor,
  isLoopbackHost,
  normalizeEgressHost,
} from './environment-proxy';
import {
  openSocksTunnel,
  PROXY_TIMEOUT_MS,
  speechModelHops,
  speechModelHopUrl,
  type SpeechModelHop,
} from './speech-model-proxies';

export const DAEMON_SPEECH_MODEL_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [
  DICTATION_GRANTS.read,
  DICTATION_GRANTS.write,
  VOICE_GRANTS.read,
  VOICE_GRANTS.write,
];

export const DAEMON_SPEECH_MODEL_OPERATIONS: readonly string[] = [
  'core.dictation.model.status.get',
  'core.dictation.model.install',
  'core.dictation.model.install.cancel',
  'core.dictation.model.remove',
  'core.dictation.model.retired.remove',
  'core.voice.model.status.get',
  'core.voice.model.install',
  'core.voice.model.install.cancel',
  'core.voice.model.remove',
  'core.voice.speech.availability.get',
  ...DICTATION_SESSION_OPERATIONS,
];

const LOCAL_ONLY_SETTINGS_FILE = 'local-only.json';
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const HTTP_SCHEMES = new Set(['http:', 'https:']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const MAX_REDIRECTS = 5;

const VOICE_MODEL_QUERY_DEFINITIONS = {
  'core.voice.model.status.get':
    VOICE_QUERY_DEFINITIONS['core.voice.model.status.get'],
  'core.voice.speech.availability.get':
    VOICE_QUERY_DEFINITIONS['core.voice.speech.availability.get'],
};

const SHUTDOWN_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'core-daemon:speech-models-shutdown',
  authorityId: 'local',
  interfaceKind: 'daemon',
  grants: [...DAEMON_SPEECH_MODEL_CALLER_GRANTS],
};

class TunnelHttpsAgent extends HttpsAgent {
  private readonly tunnelSocket: TLSSocket;

  constructor(tunnelSocket: TLSSocket) {
    super({ keepAlive: false });
    this.tunnelSocket = tunnelSocket;
  }

  override createConnection(): TLSSocket {
    return this.tunnelSocket;
  }
}

async function readLocalOnlyAllowedHosts(
  dataRoot: string,
): Promise<ReadonlySet<string>> {
  try {
    const raw = await readFile(
      join(dataRoot, LOCAL_ONLY_SETTINGS_FILE),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    const hosts = new Set<string>();
    if (typeof parsed !== 'object' || parsed === null) return hosts;
    const list: unknown = Reflect.get(parsed, 'allowedHosts');
    if (!Array.isArray(list)) return hosts;
    for (const entry of list) {
      if (typeof entry !== 'string' || /[*/:@\s]/.test(entry.trim())) continue;
      const host = normalizeEgressHost(entry);
      if (host) hosts.add(host);
    }
    return hosts;
  } catch {
    return new Set();
  }
}

async function blockedHostForPolicy(
  urlValue: string,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): Promise<string | null> {
  if (egressPolicy.profile === 'default') return null;
  let parsed: URL;
  try {
    parsed = new URL(urlValue);
  } catch {
    return /^(?:https?|wss?):/i.test(urlValue) ? '(invalid)' : null;
  }
  if (!NETWORK_SCHEMES.has(parsed.protocol)) return null;
  const host = normalizeEgressHost(parsed.hostname);
  if (!host) return '(invalid)';
  if (isLoopbackHost(host)) return null;
  const allowedHosts = await readLocalOnlyAllowedHosts(dataRoot);
  return allowedHosts.has(host) ? null : host;
}

function resolveEnvProxy(
  target: URL,
  env: Readonly<Record<string, string | undefined>>,
): URL | null {
  const raw = environmentProxyFor(target, env);
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SpeechModelInstallError(
      'network',
      'The configured proxy URL is invalid.',
    );
  }
  if (!HTTP_SCHEMES.has(parsed.protocol)) {
    throw new SpeechModelInstallError(
      'network',
      'The proxy environment variable must hold an http:// or https:// URL.',
    );
  }
  return parsed;
}

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function incomingToResponse(incoming: IncomingMessage): Response {
  const status = incoming.statusCode ?? 0;
  if (status < 200 || status > 599) {
    incoming.destroy();
    throw new SpeechModelInstallError(
      'network',
      `The speech model download answered HTTP ${status}.`,
    );
  }
  const headers = toWebHeaders(incoming.headers);
  if (NULL_BODY_STATUSES.has(status)) {
    incoming.destroy();
    return new Response(null, { status, headers });
  }
  let finished = incoming.readableEnded || incoming.destroyed;
  let streamError: Error | null = null;
  let waitingResolve: (() => void) | null = null;
  const wake = (): void => {
    const next = waitingResolve;
    waitingResolve = null;
    next?.();
  };
  incoming.on('readable', wake);
  incoming.on('end', () => {
    finished = true;
    wake();
  });
  incoming.on('close', () => {
    finished = true;
    wake();
  });
  incoming.on('error', (error) => {
    streamError = error;
    wake();
  });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      for (;;) {
        if (streamError !== null) {
          controller.error(streamError);
          return;
        }
        const chunk: unknown = incoming.read();
        if (chunk !== null) {
          const bytes =
            typeof chunk === 'string'
              ? Buffer.from(chunk)
              : Buffer.isBuffer(chunk)
                ? chunk
                : ArrayBuffer.isView(chunk)
                  ? new Uint8Array(
                      chunk.buffer,
                      chunk.byteOffset,
                      chunk.byteLength,
                    )
                  : null;
          if (bytes !== null && bytes.byteLength > 0) {
            controller.enqueue(bytes);
            return;
          }
          continue;
        }
        if (finished || incoming.readableEnded || incoming.destroyed) {
          controller.close();
          return;
        }
        await new Promise<void>((resolveWait) => {
          waitingResolve = resolveWait;
        });
      }
    },
    cancel(): void {
      incoming.destroy();
    },
  });
  return new Response(body, { status, headers });
}

function proxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

function directNodeFetch(
  target: URL,
  init: {
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
  },
  tlsCa?: string | Buffer,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const req =
      target.protocol === 'https:'
        ? httpsRequest(
            target,
            {
              method: 'GET',
              headers: init.headers,
              signal: init.signal,
              agent: false,
              ...(tlsCa !== undefined && { ca: tlsCa }),
            },
            (incoming) => {
              try {
                resolve(incomingToResponse(incoming));
              } catch (error) {
                incoming.destroy();
                reject(
                  error instanceof Error ? error : new Error(String(error)),
                );
              }
            },
          )
        : httpRequest(
            target,
            {
              method: 'GET',
              headers: init.headers,
              signal: init.signal,
              agent: false,
            },
            (incoming) => {
              try {
                resolve(incomingToResponse(incoming));
              } catch (error) {
                incoming.destroy();
                reject(
                  error instanceof Error ? error : new Error(String(error)),
                );
              }
            },
          );
    req.on('error', reject);
    req.end();
  });
}

function proxyRefusal(status: number): SpeechModelInstallError {
  return new SpeechModelInstallError(
    'network',
    status === 407
      ? 'The proxy asks for a user name and password. Add them to the HTTPS_PROXY environment variable, then restart your computer.'
      : `The proxy refused the speech model download with HTTP ${String(status)}.`,
  );
}

function requestOverTunnel(
  target: URL,
  socket: Socket,
  init: {
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
  },
  tlsCa?: string | Buffer,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const fail = (error: unknown): void => {
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const receive = (incoming: IncomingMessage): void => {
      try {
        resolve(incomingToResponse(incoming));
      } catch (error) {
        fail(error);
      }
    };
    const request = {
      method: 'GET',
      headers: init.headers,
      signal: init.signal,
    };
    if (target.protocol === 'http:') {
      const req = httpRequest(
        target,
        { ...request, createConnection: () => socket },
        receive,
      );
      req.on('error', fail);
      req.end();
      return;
    }
    const tlsSocket = tlsConnect({
      socket,
      servername: target.hostname,
      ...(tlsCa !== undefined && { ca: tlsCa }),
    });
    tlsSocket.on('error', fail);
    const req = httpsRequest(
      target,
      { ...request, agent: new TunnelHttpsAgent(tlsSocket) },
      receive,
    );
    req.on('error', fail);
    req.end();
  });
}

type SpeechModelTransport = Pick<
  DaemonSpeechModelsTestOptions,
  'tlsCa' | 'proxyTimeoutMs'
>;

function limitProxyWait(request: ClientRequest, timeoutMs: number): () => void {
  const timer = setTimeout(
    () => request.destroy(new Error('The proxy did not answer in time.')),
    timeoutMs,
  );
  const stop = (): void => clearTimeout(timer);
  request.once('close', stop);
  return stop;
}

function proxiedFetch(
  target: URL,
  proxy: URL,
  init: {
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
  },
  transport: SpeechModelTransport,
): Promise<Response> {
  const auth = proxyAuthHeader(proxy);
  const proxyTransport =
    proxy.protocol === 'https:' ? httpsRequest : httpRequest;
  const timeoutMs = transport.proxyTimeoutMs ?? PROXY_TIMEOUT_MS;

  if (target.protocol === 'http:') {
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = {
        ...init.headers,
        host: target.host,
        ...(auth ? { 'proxy-authorization': auth } : {}),
      };
      const req = proxyTransport(
        {
          hostname: normalizeEgressHost(proxy.hostname),
          port: Number(effectivePort(proxy)),
          method: 'GET',
          path: target.toString(),
          headers,
          signal: init.signal,
          agent: false,
        },
        (incoming) => {
          try {
            resolve(incomingToResponse(incoming));
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
      const connected = limitProxyWait(req, timeoutMs);
      req.once('socket', (socket) =>
        socket.once(
          proxy.protocol === 'https:' ? 'secureConnect' : 'connect',
          connected,
        ),
      );
      req.on('error', reject);
      req.end();
    });
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const settleResolve = (response: Response): void => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const settleReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const authority = `${target.hostname}:${effectivePort(target)}`;
    const connectReq = proxyTransport({
      hostname: normalizeEgressHost(proxy.hostname),
      port: Number(effectivePort(proxy)),
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(auth ? { 'proxy-authorization': auth } : {}),
      },
      signal: init.signal,
      agent: false,
    });
    const answered = limitProxyWait(connectReq, timeoutMs);
    connectReq.on('error', settleReject);
    connectReq.on('connect', (connectRes, socket) => {
      answered();
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        settleReject(proxyRefusal(connectRes.statusCode ?? 0));
        return;
      }
      requestOverTunnel(target, socket, init, transport.tlsCa).then(
        settleResolve,
        settleReject,
      );
    });
    connectReq.end();
  });
}

async function fetchThroughHop(
  target: URL,
  hop: SpeechModelHop,
  init: {
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
  },
  transport: SpeechModelTransport,
): Promise<Response> {
  if (hop.kind === 'direct')
    return directNodeFetch(target, init, transport.tlsCa);
  if (hop.kind !== 'http')
    return requestOverTunnel(
      target,
      await openSocksTunnel(
        hop,
        target,
        init.signal,
        transport.proxyTimeoutMs ?? PROXY_TIMEOUT_MS,
      ),
      init,
      transport.tlsCa,
    );
  const response = await proxiedFetch(target, hop.proxy, init, transport);
  if (response.status !== 407) return response;
  await response.body?.cancel().catch(() => {});
  throw proxyRefusal(response.status);
}

async function fetchThroughHops(
  target: URL,
  hops: readonly (() => SpeechModelHop)[],
  init: {
    readonly headers: Record<string, string>;
    readonly signal: AbortSignal;
  },
  blockedHost: (url: string) => Promise<string | null>,
  transport: SpeechModelTransport,
): Promise<Response> {
  let failure = new Error('No proxy or direct connection worked.');
  for (const nextHop of hops) {
    const hop = nextHop();
    const address = speechModelHopUrl(hop);
    const blocked = address === null ? null : await blockedHost(address);
    if (blocked !== null) {
      throw new SpeechModelInstallError(
        'network',
        `This local-only build blocks proxy ${blocked}. Add it to allowedHosts in local-only.json, then try again.`,
      );
    }
    try {
      return await fetchThroughHop(target, hop, init, transport);
    } catch (error) {
      if (init.signal.aborted || error instanceof SpeechModelInstallError)
        throw error;
      failure = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw failure;
}

function daemonSpeechModelFetch(
  baseUrl: string | null,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
  environment: Readonly<Record<string, string | undefined>>,
  transport: SpeechModelTransport,
  customFetch?: SpeechModelFetch,
): SpeechModelFetch {
  const redirectMode = speechModelRedirectMode(baseUrl);
  return async (url, init) => {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const blocked = await blockedHostForPolicy(
        currentUrl,
        dataRoot,
        egressPolicy,
      );
      if (blocked !== null) {
        throw new SpeechModelInstallError(
          'network',
          `This local-only build blocks ${blocked}. Add it to allowedHosts in local-only.json, then try again.`,
        );
      }
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download has an invalid URL: ${currentUrl}.`,
        );
      }
      if (!HTTP_SCHEMES.has(parsed.protocol)) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download refused unsupported scheme ${parsed.protocol}.`,
        );
      }
      let response: Response;
      if (customFetch) {
        response = await customFetch(currentUrl, init);
      } else {
        response = await fetchThroughHops(
          parsed,
          speechModelHops(parsed, init.proxies, () =>
            resolveEnvProxy(parsed, environment),
          ),
          init,
          (url) => blockedHostForPolicy(url, dataRoot, egressPolicy),
          transport,
        );
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      await response.body?.cancel().catch(() => {});
      if (redirectMode === 'error') {
        throw new SpeechModelInstallError(
          'network',
          'The speech model download refused a redirect.',
        );
      }
      if (hop === MAX_REDIRECTS) {
        throw new SpeechModelInstallError(
          'network',
          'The speech model download followed too many redirects.',
        );
      }
      const location = response.headers.get('location');
      if (!location) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download answered HTTP ${response.status} without a Location header.`,
        );
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download returned an invalid redirect target: ${location}.`,
        );
      }
      if (!HTTP_SCHEMES.has(nextUrl.protocol)) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download refused redirect to scheme ${nextUrl.protocol}.`,
        );
      }
      currentUrl = nextUrl.toString();
    }
    throw new SpeechModelInstallError(
      'network',
      'The speech model download followed too many redirects.',
    );
  };
}

export interface DaemonSpeechModelsTestOptions {
  readonly recognitionModel?: SpeechModelManifestEntry;
  readonly voiceModel?: VoiceModelManifestEntry;
  readonly recognitionBaseUrl?: string | null;
  readonly voiceBaseUrl?: string | null;
  readonly fetch?: SpeechModelFetch;
  readonly egressProfile?: DaemonBuildProfile;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly tlsCa?: string | Buffer;
  readonly proxyTimeoutMs?: number;
  readonly supported?: () => boolean;
}

export interface DaemonSpeechModelsOptions {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly brandEnvPrefixes: readonly string[];
  readonly buildFlavor?: string;
  readonly isPackaged?: boolean;
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly testing?: DaemonSpeechModelsTestOptions;
  readonly cloudSpeechAvailable?: () => Promise<boolean>;
  readonly dictationWorker?: DaemonDictationHosts;
}

export interface DaemonSpeechModels {
  readonly module: RuntimeModule;
}

export function createDaemonSpeechModels(
  options: DaemonSpeechModelsOptions,
): DaemonSpeechModels {
  const modelsDir = join(options.dataRoot, 'dictation', 'models');
  const environment = options.testing?.environment ?? options.environment;
  const egressPolicy =
    options.testing?.egressProfile !== undefined
      ? createDaemonEgressPolicy(options.testing.egressProfile)
      : (options.egressPolicy ?? createDaemonEgressPolicy());
  const supported = options.testing?.supported ?? ((): boolean => true);

  const recognitionBaseUrl =
    options.testing?.recognitionBaseUrl !== undefined
      ? options.testing.recognitionBaseUrl
      : resolveSpeechModelBaseUrl({
          env: environment,
          envPrefixes: options.brandEnvPrefixes,
          isPackaged: options.isPackaged,
          flavor: options.buildFlavor,
        });

  const voiceBaseUrl =
    options.testing?.voiceBaseUrl !== undefined
      ? options.testing.voiceBaseUrl
      : RELEASE_VOICE_MODEL_BASE_URL;

  const dictationHost = createSpeechModelStoreHost({
    supported,
    dataRoot: options.dataRoot,
    modelsDir,
    baseUrl: recognitionBaseUrl,
    fetch: daemonSpeechModelFetch(
      recognitionBaseUrl,
      options.dataRoot,
      egressPolicy,
      environment,
      options.testing ?? {},
      options.testing?.fetch,
    ),
  });

  const voiceHost = createSpeechModelStoreHost({
    supported,
    dataRoot: options.dataRoot,
    modelsDir,
    baseUrl: voiceBaseUrl,
    fetch: daemonSpeechModelFetch(
      voiceBaseUrl,
      options.dataRoot,
      egressPolicy,
      environment,
      options.testing ?? {},
      options.testing?.fetch,
    ),
  });

  const dictation = createCoreDictationHandlers(
    dictationHost,
    options.testing?.recognitionModel
      ? { model: options.testing.recognitionModel }
      : {},
  );
  const voice = createCoreVoiceHandlers(voiceHost, {
    ...(options.testing?.voiceModel && { model: options.testing.voiceModel }),
    cloudSpeechAvailable:
      options.cloudSpeechAvailable ??
      ((): Promise<boolean> => Promise.resolve(false)),
  });

  const recognitionModel =
    options.testing?.recognitionModel ?? DEFAULT_SPEECH_MODEL;
  const sessions = createDaemonDictationSessions({
    resolveModel: async () =>
      (await dictationHost.isInstalled(recognitionModel))
        ? {
            root: join(modelsDir, recognitionModel.id),
            model:
              recognitionModel.architecture === 'small-streaming'
                ? 'small'
                : 'medium',
          }
        : null,
    ...(options.dictationWorker && { worker: options.dictationWorker }),
  });

  const shutdown = async (): Promise<void> => {
    const context = {
      requestId: 'core-daemon-speech-models-shutdown',
      caller: SHUTDOWN_CALLER,
      metadata: {},
      signal: new AbortController().signal,
    };
    await Promise.allSettled([
      sessions.shutdown(),
      dictation.instructions['core.dictation.model.install.cancel'](
        {},
        context,
      ),
      voice.instructions['core.voice.model.install.cancel']({}, context),
    ]);
    await Promise.allSettled([dictation.idle(), voice.idle()]);
  };

  const lifecycleService: RuntimeService = {
    name: 'core.speechModels.lifecycle',
    plane: 'core',
    stop: {
      4: () => shutdown(),
    },
  };

  const module = defineRuntimeModule({
    name: 'core.speechModels',
    plane: 'core',
    services: [lifecycleService],
    definitions: {
      queries: {
        ...DICTATION_QUERY_DEFINITIONS,
        ...VOICE_MODEL_QUERY_DEFINITIONS,
      },
      instructions: {
        ...DICTATION_INSTRUCTION_DEFINITIONS,
        ...VOICE_INSTRUCTION_DEFINITIONS,
        ...DICTATION_SESSION_INSTRUCTION_DEFINITIONS,
      },
      streams: DICTATION_SESSION_STREAM_DEFINITIONS,
    },
    schemaRevisions: {
      'core.dictation.model.install': SPEECH_MODEL_PROXY_REVISION,
      'core.voice.model.install': SPEECH_MODEL_PROXY_REVISION,
    },
    handlers: {
      queries: {
        'core.dictation.model.status.get':
          dictation.queries['core.dictation.model.status.get'],
        'core.voice.model.status.get':
          voice.queries['core.voice.model.status.get'],
        'core.voice.speech.availability.get':
          voice.queries['core.voice.speech.availability.get'],
      },
      instructions: {
        'core.dictation.model.install':
          dictation.instructions['core.dictation.model.install'],
        'core.dictation.model.install.cancel':
          dictation.instructions['core.dictation.model.install.cancel'],
        'core.dictation.model.remove':
          dictation.instructions['core.dictation.model.remove'],
        'core.dictation.model.retired.remove':
          dictation.instructions['core.dictation.model.retired.remove'],
        'core.voice.model.install':
          voice.instructions['core.voice.model.install'],
        'core.voice.model.install.cancel':
          voice.instructions['core.voice.model.install.cancel'],
        'core.voice.model.remove':
          voice.instructions['core.voice.model.remove'],
        ...sessions.instructions,
      },
      streams: sessions.streams,
    },
  });

  return { module };
}
