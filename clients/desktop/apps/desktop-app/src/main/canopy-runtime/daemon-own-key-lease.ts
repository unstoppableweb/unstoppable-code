import { createHash, randomUUID } from 'node:crypto';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CLAUDE_SIGN_IN_FORWARD_HEADERS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/core-runtime/node/model-broker/broker-routes';
import type { GatewayRequestSigner } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import type { OwnKeyRouteLease } from './daemon-turn-credentials';

type Environment = Readonly<Record<string, string | undefined>>;

const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com';

const SIDE_MODELS = [
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

const UNSERVED_HEADERS: ReadonlySet<string> = new Set([
  ...CLAUDE_SIGN_IN_FORWARD_HEADERS,
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'expect',
  'host',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

const OFF: ReadonlySet<string> = new Set(['', '0', 'false', 'off', 'no']);

export interface OwnClaudeKey {
  readonly token: string;
  readonly apiKeyHeader: boolean;
  readonly upstreamUrl: string;
  readonly sideModels: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
}

export function endpointOf(value: string): string | null {
  if (value === '') return ANTHROPIC_ENDPOINT;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const plain =
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '';
  return plain ? url.href.replace(/\/+$/, '') : null;
}

export function headersOf(value: string): Record<string, string> | null {
  const headers: Record<string, string> = {};
  for (const line of value.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).trim().toLowerCase();
    const content = line.slice(colon + 1).trim();
    if (
      colon === -1 ||
      !HEADER_NAME.test(name) ||
      !HEADER_VALUE.test(content) ||
      UNSERVED_HEADERS.has(name)
    )
      return null;
    headers[name] = content;
  }
  return headers;
}

export const isTurnedOff = (value: string): boolean =>
  OFF.has(value.toLowerCase());

export const namesOtherClaudeService = (
  env: Environment,
  served: readonly string[] = [],
): boolean =>
  Object.entries(env).some(
    ([name, value]) =>
      name.startsWith('CLAUDE_CODE_USE_') &&
      !name.startsWith('CLAUDE_CODE_USE_NATIVE_') &&
      name !== 'CLAUDE_CODE_USE_POWERSHELL_TOOL' &&
      !served.includes(name) &&
      !isTurnedOff((value ?? '').trim()),
  );

export const sideModelsOf = (env: Environment): Record<string, string> =>
  Object.fromEntries(
    SIDE_MODELS.flatMap((name) => {
      const model = (env[name] ?? '').trim();
      return model === '' ? [] : [[name, model]];
    }),
  );

function readCredential(
  env: Environment,
  pick: (read: (name: string) => string) => {
    readonly token: string;
    readonly apiKeyHeader: boolean;
  } | null,
): OwnClaudeKey | null {
  const read = (name: string): string => (env[name] ?? '').trim();
  const elsewhere =
    read('ANTHROPIC_UNIX_SOCKET') !== '' || namesOtherClaudeService(env);
  const credential = pick(read);
  const upstreamUrl = endpointOf(read('ANTHROPIC_BASE_URL'));
  const headers = headersOf(read('ANTHROPIC_CUSTOM_HEADERS'));
  if (
    elsewhere ||
    upstreamUrl === null ||
    credential === null ||
    headers === null
  )
    return null;
  return {
    ...credential,
    upstreamUrl,
    headers,
    sideModels: sideModelsOf(env),
  };
}

export function readOwnClaudeKey(env: Environment): OwnClaudeKey | null {
  return readCredential(env, (read) => {
    const apiKey = read('ANTHROPIC_API_KEY');
    const token = read('ANTHROPIC_AUTH_TOKEN');
    return read('CLAUDE_CODE_OAUTH_TOKEN') !== '' ||
      (apiKey === '') === (token === '')
      ? null
      : { token: apiKey || token, apiKeyHeader: apiKey !== '' };
  });
}

export function readClaudeSignInToken(env: Environment): OwnClaudeKey | null {
  return readCredential(env, (read) => {
    const token = read('CLAUDE_CODE_OAUTH_TOKEN');
    return token === '' ||
      read('ANTHROPIC_API_KEY') !== '' ||
      read('ANTHROPIC_AUTH_TOKEN') !== ''
      ? null
      : { token, apiKeyHeader: false };
  });
}

const identityOf = (key: OwnClaudeKey): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        key.token,
        key.apiKeyHeader,
        key.upstreamUrl,
        key.sideModels,
        key.headers,
      ]),
    )
    .digest('hex');

export interface OwnKeyBroker {
  registerRoute(options: {
    readonly sessionId: string;
    readonly upstreamUrl: string;
    readonly allowedPaths: readonly string[];
    readonly allowedQueries: readonly string[];
    readonly forwardHeaders: readonly string[];
    readonly forwardCanopyHeaders: false;
    readonly extraHeaders: Readonly<Record<string, string>>;
    readonly unlimitedRequestBody: true;
    readonly apiKeyHeader: boolean;
    readonly refuseRedirects: true;
    readonly allowsPath?: (path: string) => boolean;
    readonly signRequest?: GatewayRequestSigner;
    readonly hiddenInErrors?: readonly string[];
    readonly resolveToken: () => Promise<string | null>;
  }): Promise<{ readonly baseUrl: string }>;
  retainRoutesForSession(sessionId: string): () => void;
  unregisterRoutesForSession(sessionId: string): void;
}

export function holdRoute(
  broker: OwnKeyBroker,
  sessionId: string,
  signal: AbortSignal,
): () => void {
  const releaseRoute = broker.retainRoutesForSession(sessionId);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    broker.unregisterRoutesForSession(sessionId);
    releaseRoute();
  };
  if (signal.aborted) {
    release();
    throw new Error('The turn credential request was cancelled.');
  }
  return release;
}

interface LeasedCredential {
  readonly read: (env: Environment) => OwnClaudeKey | null;
  readonly forwardHeaders: readonly string[];
  readonly placeholder: Readonly<Record<string, string>>;
}

const OWN_KEY: LeasedCredential = {
  read: readOwnClaudeKey,
  forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
  placeholder: { ANTHROPIC_AUTH_TOKEN: LOOPBACK_BROKER_AUTH_TOKEN },
};

const SIGN_IN_TOKEN: LeasedCredential = {
  read: readClaudeSignInToken,
  forwardHeaders: CLAUDE_SIGN_IN_FORWARD_HEADERS,
  placeholder: {
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_OAUTH_TOKEN: LOOPBACK_BROKER_AUTH_TOKEN,
  },
};

type LeaseClaudeCredential = (
  readEnvironment: () => Environment,
  broker: OwnKeyBroker,
  signal: AbortSignal,
) => Promise<OwnKeyRouteLease | null>;

export const leaseOwnClaudeKey: LeaseClaudeCredential = (...lease) =>
  leaseCredential(OWN_KEY, ...lease);

export const leaseClaudeSignInToken: LeaseClaudeCredential = (...lease) =>
  leaseCredential(SIGN_IN_TOKEN, ...lease);

async function leaseCredential(
  { read, forwardHeaders, placeholder }: LeasedCredential,
  readEnvironment: () => Environment,
  broker: OwnKeyBroker,
  signal: AbortSignal,
): Promise<OwnKeyRouteLease | null> {
  const key = read(readEnvironment());
  if (!key) return null;
  const identity = identityOf(key);
  const sessionId = `ephemeral:own-key:${randomUUID()}`;
  const { baseUrl } = await broker.registerRoute({
    sessionId,
    upstreamUrl: key.upstreamUrl,
    allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
    allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
    forwardHeaders,
    forwardCanopyHeaders: false,
    extraHeaders: key.headers,
    unlimitedRequestBody: true,
    apiKeyHeader: key.apiKeyHeader,
    refuseRedirects: true,
    resolveToken: () => {
      const now = read(readEnvironment());
      return Promise.resolve(
        now && identityOf(now) === identity ? now.token : null,
      );
    },
  });
  const release = holdRoute(broker, sessionId, signal);
  return {
    envOverride: {
      ...key.sideModels,
      ANTHROPIC_BASE_URL: baseUrl,
      ...placeholder,
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_USE_BEDROCK: '',
      CLAUDE_CODE_USE_VERTEX: '',
    },
    payer: identity,
    release,
  };
}
