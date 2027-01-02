import { createHash, randomUUID } from 'node:crypto';
import {
  CODEX_BROKER_ALLOWED_PATHS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/core-runtime/node/model-broker/broker-routes';
import type { GatewayRequestSigner } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import { turnWithholdsVariable } from '@canopy/core-runtime/user-environment';
import {
  CODEX_OWN_KEY_PROVIDER,
  type CodexOwnKeyConfig,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { holdRoute, type OwnKeyBroker } from './daemon-own-key-lease';

type Environment = Readonly<Record<string, string | undefined>>;
type Table = Readonly<Record<string, unknown>>;

const OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const APP_KEY = 'OPENAI_API_KEY';

const SIGN_IN_HEADERS = ['authorization', 'chatgpt-account-id'] as const;
const CODEX_FORWARD_HEADERS = [
  'originator',
  'session-id',
  'thread-id',
  'user-agent',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-exclude',
  'x-codex-exclude-stream-fields',
  'x-codex-installation-id',
  'x-codex-turn-metadata',
  'x-codex-window-id',
] as const;
const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'content-length',
  'content-type',
  'expect',
  'host',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]+$/;
const TOKEN = /^[\x20-\x7e]+$/;
const AUTH_SCHEME = /^(?:bearer|basic|token)\s+/i;

const RETRY_SETTINGS = {
  request_max_retries: [0, 100],
  stream_max_retries: [0, 100],
  stream_idle_timeout_ms: [1, 86_400_000],
} as const satisfies Partial<
  Record<
    keyof CodexOwnKeyConfig['model_providers'][typeof CODEX_OWN_KEY_PROVIDER],
    readonly [number, number]
  >
>;

export interface CodexOwnKey {
  readonly token: string | null;
  readonly usesSignIn: boolean;
  readonly upstreamUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly headerValues: readonly string[];
  readonly variables: readonly string[];
  readonly retries: Readonly<
    Partial<Record<keyof typeof RETRY_SETTINGS, number>>
  >;
}

export type CodexKeyRead =
  | { readonly kind: 'none' | 'native' | 'unserved' }
  | { readonly kind: 'key'; readonly key: CodexOwnKey };

export class CodexSettingsUnreadError extends Error {
  override readonly name = 'CodexSettingsUnreadError';
  constructor() {
    super('The Codex settings are unreadable.');
  }
}

const isTable = (value: unknown): value is Table =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSet = (value: unknown): boolean =>
  isTable(value) && Object.keys(value).length > 0;

const byName = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const textsOf = (value: unknown): [string, string][] =>
  isTable(value)
    ? Object.entries(value)
        .flatMap(([name, text]) =>
          typeof text === 'string' ? [[name, text] as [string, string]] : [],
        )
        .sort(([left], [right]) => byName(left, right))
    : [];

const valueOf = (env: Environment, name: string): string =>
  (env[name] ?? '').trim();

const holdsAppKey = (env: Environment): boolean => valueOf(env, APP_KEY) !== '';

function providerOf(config: unknown): Table | undefined {
  if (!isTable(config)) throw new CodexSettingsUnreadError();
  const { model_provider: named, model_providers: providers } = config;
  if (named === undefined || named === null) return undefined;
  if (typeof named !== 'string' || !isTable(providers ?? {}))
    throw new CodexSettingsUnreadError();
  const provider = isTable(providers) ? providers[named] : undefined;
  return isTable(provider) ? provider : undefined;
}

function upstreamOf(provider: Table): string | undefined {
  const { base_url: base = null, query_params: query = null } = provider;
  if (base !== null && typeof base !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(base?.trim() ? base.trim() : OPENAI_ENDPOINT);
  } catch {
    return undefined;
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  )
    return undefined;
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = textsOf(query)
    .map(([name, text]) => [name, text].map(encodeURIComponent).join('='))
    .join('&');
  return url.href;
}

function headersOf(
  provider: Table,
  env: Environment,
  ownAuthorization: boolean,
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const named = [
    ...textsOf(provider.http_headers),
    ...textsOf(provider.env_http_headers).map(
      ([name, variable]) => [name, valueOf(env, variable)] as const,
    ),
  ];
  for (const [given, text] of named) {
    const name = given.trim().toLowerCase();
    const content = text.trim();
    if (content === '') continue;
    if (
      !HEADER_NAME.test(name) ||
      !HEADER_VALUE.test(content) ||
      CONNECTION_HEADERS.has(name)
    )
      return undefined;
    if (name === 'authorization' && ownAuthorization) continue;
    headers[name] = content;
  }
  return headers;
}

function retriesOf(provider: Table): CodexOwnKey['retries'] {
  return Object.fromEntries(
    Object.entries(RETRY_SETTINGS).flatMap(([name, [least, most]]) => {
      const value = provider[name];
      return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= least &&
        value <= most
        ? [[name, value]]
        : [];
    }),
  );
}

export function readCodexKey(config: unknown, env: Environment): CodexKeyRead {
  const provider = providerOf(config);
  if (!provider || !holdsAppKey(env)) return { kind: 'none' };
  const { env_key: keyName, wire_api: wire = null } = provider;
  const named = [
    ...(typeof keyName === 'string' ? [keyName] : []),
    ...textsOf(provider.env_http_headers).map(([, variable]) => variable),
  ];
  if (!named.some((name) => turnWithholdsVariable('codex', name)))
    return { kind: 'none' };
  const variables = [...new Set(named)]
    .filter((name) => valueOf(env, name) !== '')
    .sort(byName);
  if (
    variables.length === 0 ||
    (typeof keyName === 'string' && !variables.includes(keyName))
  )
    return { kind: 'native' };
  const saved = provider.experimental_bearer_token;
  const token =
    typeof keyName === 'string'
      ? valueOf(env, keyName)
      : typeof saved === 'string' && saved.trim() !== ''
        ? saved.trim()
        : null;
  const usesSignIn = token === null && provider.requires_openai_auth === true;
  const upstreamUrl = upstreamOf(provider);
  const headers = headersOf(provider, env, token !== null || usesSignIn);
  const headerValues = textsOf(provider.env_http_headers)
    .map(([, variable]) => valueOf(env, variable))
    .filter((value) => value !== '');
  if (
    upstreamUrl === undefined ||
    headers === undefined ||
    (token !== null && !TOKEN.test(token)) ||
    (wire !== null && wire !== 'responses') ||
    isSet(provider.auth) ||
    isSet(provider.aws)
  )
    return { kind: 'unserved' };
  return {
    kind: 'key',
    key: {
      token,
      usesSignIn,
      upstreamUrl,
      headers,
      headerValues,
      variables,
      retries: retriesOf(provider),
    },
  };
}

async function readCodexConfig(
  projectId: string,
  worktreeId: string,
): Promise<unknown> {
  const [{ getCodexRuntimeService }, { resolveWorktreeCwd }] =
    await Promise.all([
      import('../codex/runtime-service'),
      import('../lib/resolve-worktree'),
    ]);
  const read: unknown = await getCodexRuntimeService()
    .admin()
    .request('config/read', {
      cwd: resolveWorktreeCwd(projectId, worktreeId),
    });
  return isTable(read) ? read.config : undefined;
}

export interface CodexKeyOfChat {
  readonly read: CodexKeyRead;
  readonly now: () => CodexKeyRead;
}

const NO_KEY: CodexKeyOfChat = {
  read: { kind: 'none' },
  now: () => NO_KEY.read,
};

export async function codexKeyOfChat(
  {
    workspaceId,
    worktreeId,
  }: { readonly workspaceId: string; readonly worktreeId: string },
  served: boolean,
): Promise<CodexKeyOfChat> {
  const { getEnhancedEnv } = await import('../pipelines/config-paths');
  const environment = (): Environment =>
    getEnhancedEnv({ environment: { runtime: 'agent', workspaceId } });
  if (!holdsAppKey(environment())) return NO_KEY;
  const lends = served && workspaceId !== PIPELINE_EDITOR_PROJECT_ID;
  const read = async (): Promise<CodexKeyOfChat> => {
    const config = await readCodexConfig(workspaceId, worktreeId);
    const now = (): CodexKeyRead => {
      const found = readCodexKey(config, environment());
      return found.kind === 'key' && !lends ? { kind: 'unserved' } : found;
    };
    return { read: now(), now };
  };
  return read()
    .catch(read)
    .catch((): never => {
      throw new CodexSettingsUnreadError();
    });
}

const identityOf = (key: CodexOwnKey): string =>
  createHash('sha256').update(JSON.stringify(key)).digest('hex');

export interface CodexKeyRouteLease {
  readonly codexConfig: CodexOwnKeyConfig;
  readonly hiddenVariables: readonly string[];
  readonly payer: string;
  release(): void;
}

export async function leaseCodexKey(
  { read, now }: CodexKeyOfChat,
  broker: OwnKeyBroker,
  signal: AbortSignal,
): Promise<CodexKeyRouteLease | null> {
  if (read.kind !== 'key') return null;
  const { key } = read;
  const { token, usesSignIn, headers, retries } = key;
  const identity = identityOf(key);
  const sessionId = `ephemeral:own-key:${randomUUID()}`;
  const withoutToken: GatewayRequestSigner = ({ headers: sent }) => {
    if (headers.authorization !== undefined)
      sent.set('authorization', headers.authorization);
    return Promise.resolve(sent);
  };
  const secrets = [...(token === null ? [] : [token]), ...key.headerValues];
  const { baseUrl } = await broker.registerRoute({
    sessionId,
    upstreamUrl: key.upstreamUrl,
    allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
    allowedQueries: [],
    forwardHeaders: [
      ...CODEX_FORWARD_HEADERS,
      ...(usesSignIn ? SIGN_IN_HEADERS : []),
    ],
    forwardCanopyHeaders: false,
    extraHeaders: headers,
    unlimitedRequestBody: true,
    apiKeyHeader: false,
    refuseRedirects: true,
    ...(token === null && !usesSignIn && { signRequest: withoutToken }),
    hiddenInErrors: secrets.flatMap((secret) => [
      secret,
      secret.replace(AUTH_SCHEME, ''),
    ]),
    resolveToken: () => {
      const current = now();
      return Promise.resolve(
        current.kind === 'key' && identityOf(current.key) === identity
          ? (token ?? LOOPBACK_BROKER_AUTH_TOKEN)
          : null,
      );
    },
  });
  const release = holdRoute(broker, sessionId, signal);
  return {
    codexConfig: {
      model_provider: CODEX_OWN_KEY_PROVIDER,
      model_providers: {
        [CODEX_OWN_KEY_PROVIDER]: {
          name: 'Own API key',
          base_url: baseUrl,
          wire_api: 'responses',
          requires_openai_auth: usesSignIn,
          ...retries,
        },
      },
    },
    hiddenVariables: key.variables,
    payer: identity,
    release,
  };
}
