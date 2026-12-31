import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

declare module 'http' {
  export function setGlobalProxyFromEnv(
    env: Record<string, string>,
  ): () => void;
}

type Environment = Readonly<Record<string, string | undefined>>;

interface FetchOrigin {
  readonly origin?: string | URL;
}

interface FetchDispatcher {
  dispatch: (options: FetchOrigin, handler: unknown) => boolean;
}

export interface EnvironmentProxyOptions {
  readonly environment: Environment;
  readonly isBlocked: (proxyOrigin: string) => Promise<boolean>;
  readonly report: (message: string) => void;
}

const FETCH_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
const PROXY_SCHEMES = new Set(['http:', 'https:']);
const NODE_LOOPBACK_BYPASS = [
  'localhost',
  '.localhost',
  '127.0.0.0-127.255.255.255',
  '0.0.0.0',
  '::',
  '::1',
  '::ffff:7f00:1',
];

export function normalizeEgressHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

export function isLoopbackHost(rawHost: string): boolean {
  const host = normalizeEgressHost(rawHost);
  if (host === 'localhost') return true;
  if (isIP(host) === 4) return host.split('.')[0] === '127';
  if (isIP(host) !== 6) return false;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(
    host,
  )?.[1];
  if (mapped !== undefined) return isLoopbackHost(mapped);
  const hexMapped =
    /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host)?.[1];
  return hexMapped !== undefined && parseInt(hexMapped, 16) >> 8 === 0x7f;
}

export function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function reachesThisComputer(rawHost: string): boolean {
  const host = normalizeEgressHost(rawHost);
  return (
    isLoopbackHost(host) ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::'
  );
}

function readEnvCaseInsensitive(
  env: Environment,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const direct = env[name]?.trim();
    if (direct) return direct;
  }
  const upperTargets = new Set(names.map((name) => name.toUpperCase()));
  for (const [key, value] of Object.entries(env)) {
    if (upperTargets.has(key.toUpperCase()) && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function matchesNoProxy(
  target: URL,
  noProxyValue: string | undefined,
): boolean {
  if (!noProxyValue) return false;
  const targetHost = normalizeEgressHost(target.hostname);
  const targetPort = effectivePort(target);
  for (const rawEntry of noProxyValue.split(/[\s,]+/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let hostPart = entry;
    let portPart: string | undefined;
    if (hostPart.startsWith('[')) {
      const closing = hostPart.indexOf(']');
      if (closing !== -1) {
        const after = hostPart.slice(closing + 1);
        if (after.startsWith(':')) portPart = after.slice(1);
        hostPart = hostPart.slice(1, closing);
      }
    } else {
      const lastColon = hostPart.lastIndexOf(':');
      if (lastColon !== -1 && hostPart.indexOf(':') === lastColon) {
        portPart = hostPart.slice(lastColon + 1);
        hostPart = hostPart.slice(0, lastColon);
      }
    }
    if (portPart && portPart !== targetPort) continue;
    if (hostPart.startsWith('*.')) {
      hostPart = hostPart.slice(2);
    } else if (hostPart.startsWith('.')) {
      hostPart = hostPart.slice(1);
    }
    const normalized = normalizeEgressHost(hostPart);
    if (!normalized) continue;
    if (targetHost === normalized || targetHost.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

function schemeProxy(protocol: string, env: Environment): string | undefined {
  return readEnvCaseInsensitive(
    env,
    protocol === 'https:'
      ? ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
      : ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'],
  );
}

export function environmentProxyFor(
  target: URL,
  env: Environment,
): string | undefined {
  if (reachesThisComputer(target.hostname)) return undefined;
  const noProxy = readEnvCaseInsensitive(env, ['NO_PROXY', 'no_proxy']);
  if (matchesNoProxy(target, noProxy)) return undefined;
  return schemeProxy(target.protocol, env);
}

function usableProxyUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!PROXY_SCHEMES.has(url.protocol)) return null;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.href;
  } catch {
    return null;
  }
}

function nodeNoProxy(value: string | undefined): string {
  const entries = (value ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .flatMap((raw) => {
      const entry = raw.replace(/^\[([^\]]*)\]/, '$1').replace(/^\*?\./, '');
      return isIP(entry) || entry === '*' || /:\d+$/.test(entry)
        ? [entry]
        : [entry, `.${entry}`];
    });
  return [...NODE_LOOPBACK_BYPASS, ...entries].join(',');
}

function fetchDispatcher(): FetchDispatcher | null {
  const value: unknown = Reflect.get(globalThis, FETCH_DISPATCHER);
  return isFetchDispatcher(value) ? value : null;
}

function isFetchDispatcher(value: unknown): value is FetchDispatcher {
  return (
    typeof value === 'object' &&
    value !== null &&
    'dispatch' in value &&
    typeof value.dispatch === 'function'
  );
}

function installProxies(rule: Environment, env: Record<string, string>): void {
  http.setGlobalProxyFromEnv(env)();
  const direct = fetchDispatcher();
  const { globalAgent: directHttp } = http;
  const { globalAgent: directHttps } = https;
  const restore = http.setGlobalProxyFromEnv(env);
  const proxied = fetchDispatcher();
  if (!direct || !proxied || direct === proxied) {
    restore();
    throw new Error('Unsupported fetch dispatcher.');
  }
  if (rule.HTTP_PROXY === undefined) http.globalAgent = directHttp;
  if (rule.HTTPS_PROXY === undefined) https.globalAgent = directHttps;
  const send = proxied.dispatch.bind(proxied);
  proxied.dispatch = (options, handler): boolean =>
    options.origin !== undefined &&
    environmentProxyFor(new URL(options.origin), rule) === undefined
      ? direct.dispatch(options, handler)
      : send(options, handler);
}

export async function applyEnvironmentProxy(
  options: EnvironmentProxyOptions,
): Promise<void> {
  const { environment, isBlocked, report } = options;
  const accept = async (protocol: string): Promise<string | undefined> => {
    const raw = schemeProxy(protocol, environment);
    if (raw === undefined) return undefined;
    const kind = protocol.slice(0, -1);
    const proxy = usableProxyUrl(raw);
    if (proxy === null) {
      report(
        `The proxy set for ${kind} requests is not used: it is not a valid http:// or https:// URL.`,
      );
      return undefined;
    }
    if (await isBlocked(new URL(proxy).origin)) {
      report(
        `The proxy set for ${kind} requests is not used: this build blocks its host. Add it to allowedHosts in local-only.json, then restart.`,
      );
      return undefined;
    }
    const { username, password } = new URL(proxy);
    if (username !== '' && password === '') {
      report(
        `The proxy set for ${kind} requests has a user name but no password. Some requests reach it without a sign-in.`,
      );
    }
    return proxy;
  };
  const httpProxy = await accept('http:');
  const httpsProxy = await accept('https:');
  const anyProxy = httpsProxy ?? httpProxy;
  if (anyProxy === undefined) return;
  const noProxy = readEnvCaseInsensitive(environment, ['NO_PROXY', 'no_proxy']);
  const rule: Environment = {
    HTTP_PROXY: httpProxy,
    HTTPS_PROXY: httpsProxy,
    NO_PROXY: noProxy,
  };
  try {
    installProxies(rule, {
      http_proxy: httpProxy ?? anyProxy,
      https_proxy: httpsProxy ?? anyProxy,
      no_proxy: nodeNoProxy(noProxy),
    });
  } catch {
    report('The proxy settings could not be applied. Requests go direct.');
  }
}
