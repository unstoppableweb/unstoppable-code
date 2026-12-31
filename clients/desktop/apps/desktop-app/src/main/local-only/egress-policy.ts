import { readFile, stat } from 'node:fs/promises';
import { getLocalOnlySettingsFilePath } from '../lib/paths';
import { isLoopbackHost, normalizeEgressHost } from './loopback';
import { isEgressGuardedBuild } from './profile';

export type EgressAllowedHostSource = () => Iterable<string>;

export interface EgressAllowedOrigin {
  readonly secure: boolean;
  readonly host: string;
  readonly port: number;
}

export type EgressAllowedOriginSource = () => Iterable<EgressAllowedOrigin>;

export interface EgressAllowedOriginSourceOptions {
  readonly static?: boolean;
}

export const GITHUB_CONNECTED_HOSTS: readonly string[] = Object.freeze([
  'github.com',
  'api.github.com',
  'uploads.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
]);

export const PROVIDER_API_HOSTS = Object.freeze({
  claude: Object.freeze(['api.anthropic.com']),
  codex: Object.freeze(['api.openai.com', 'chatgpt.com']),
});

const CUSTOM_BASE_URL_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
] as const;

const NETWORK_SCHEMES: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ws:',
  'wss:',
]);

const sources = new Map<string, EgressAllowedHostSource>();
const originSources = new Map<
  string,
  { readonly source: EgressAllowedOriginSource; readonly static: boolean }
>();
let ready = false;

const SECURE_SCHEMES: ReadonlySet<string> = new Set(['https:', 'wss:']);

export function egressOriginFromUrl(value: string): EgressAllowedOrigin | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!NETWORK_SCHEMES.has(url.protocol)) return null;
  const host = normalizeEgressHost(url.hostname);
  if (!host) return null;
  const secure = SECURE_SCHEMES.has(url.protocol);
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  return { secure, host, port };
}

export function registerEgressAllowedOriginSource(
  name: string,
  source: EgressAllowedOriginSource,
  options: EgressAllowedOriginSourceOptions = {},
): () => void {
  const entry = { source, static: options.static === true };
  originSources.set(name, entry);
  return () => {
    if (originSources.get(name) === entry) originSources.delete(name);
  };
}

function originAllows(host: string, port: number, secure?: boolean): boolean {
  for (const entry of originSources.values()) {
    if (!ready && !entry.static) continue;
    try {
      for (const origin of entry.source()) {
        if (
          normalizeEgressHost(origin.host) === host &&
          origin.port === port &&
          (secure === undefined || origin.secure === secure)
        ) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

export function registerEgressAllowedHostSource(
  name: string,
  source: EgressAllowedHostSource,
): () => void {
  sources.set(name, source);
  return () => {
    if (sources.get(name) === source) sources.delete(name);
  };
}

export function markEgressPolicyReady(): void {
  ready = true;
}

const SETTINGS_RECHECK_MS = 2_000;
let settingsCache:
  | { checkedAt: number; mtimeMs: number; hosts: ReadonlySet<string> }
  | undefined;
let settingsRefresh: Promise<void> | null = null;
const NO_HOSTS: ReadonlySet<string> = new Set();

function parseAllowedHosts(raw: string): ReadonlySet<string> {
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
}

async function refreshConfiguredAllowedHosts(): Promise<void> {
  const checkedAt = Date.now();
  try {
    const path = getLocalOnlySettingsFilePath();
    let mtimeMs = -1;
    try {
      mtimeMs = (await stat(path)).mtimeMs;
    } catch {
      settingsCache = { checkedAt, mtimeMs, hosts: NO_HOSTS };
      return;
    }
    if (settingsCache && settingsCache.mtimeMs === mtimeMs) {
      settingsCache = { ...settingsCache, checkedAt };
      return;
    }
    let hosts: ReadonlySet<string> = NO_HOSTS;
    try {
      hosts = parseAllowedHosts(await readFile(path, 'utf8'));
    } catch {}
    settingsCache = { checkedAt, mtimeMs, hosts };
  } catch {
    settingsCache = { checkedAt, mtimeMs: -1, hosts: NO_HOSTS };
  }
}

function refreshSettings(): Promise<void> {
  settingsRefresh ??= refreshConfiguredAllowedHosts().finally(() => {
    settingsRefresh = null;
  });
  return settingsRefresh;
}

export function loadEgressPolicySettings(): Promise<void> {
  return refreshSettings();
}

export function egressPolicySettingsLoaded(): boolean {
  return settingsCache !== undefined;
}

function readConfiguredAllowedHosts(now = Date.now()): ReadonlySet<string> {
  if (!settingsCache || now - settingsCache.checkedAt >= SETTINGS_RECHECK_MS) {
    void refreshSettings();
  }
  return settingsCache?.hosts ?? NO_HOSTS;
}

function customBaseUrlHosts(): string[] {
  const hosts: string[] = [];
  for (const key of CUSTOM_BASE_URL_ENV_KEYS) {
    const value = process.env[key]?.trim();
    if (!value) continue;
    try {
      hosts.push(new URL(value).hostname);
    } catch {}
  }
  return hosts;
}

function sourceAllows(source: EgressAllowedHostSource, host: string): boolean {
  try {
    for (const candidate of source()) {
      if (normalizeEgressHost(candidate) === host) return true;
    }
  } catch {}
  return false;
}

export function isEgressHostAllowed(
  rawHost: string,
  port?: number | null,
): boolean {
  const host = normalizeEgressHost(rawHost);
  if (!host || isLoopbackHost(host)) return true;
  if (typeof port === 'number' && originAllows(host, port)) return true;
  if (!ready) return false;
  if (readConfiguredAllowedHosts().has(host)) return true;
  if (customBaseUrlHosts().some((h) => normalizeEgressHost(h) === host)) {
    return true;
  }
  for (const source of sources.values()) {
    if (sourceAllows(source, host)) return true;
  }
  return false;
}

export type EgressUrlDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly host: string };

export function evaluateEgressUrl(value: string): EgressUrlDecision {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return /^(?:https?|wss?):/i.test(value)
      ? { allowed: false, host: '(invalid)' }
      : { allowed: true };
  }
  if (!NETWORK_SCHEMES.has(url.protocol)) return { allowed: true };
  const host = normalizeEgressHost(url.hostname);
  const origin = egressOriginFromUrl(value);
  if (origin && originAllows(origin.host, origin.port, origin.secure)) {
    return { allowed: true };
  }
  return isEgressHostAllowed(host)
    ? { allowed: true }
    : { allowed: false, host };
}

export function isDesktopEgressGuarded(): boolean {
  return isEgressGuardedBuild();
}

export async function localOnlyBlockedHost(
  url: string,
): Promise<string | null> {
  if (!isEgressGuardedBuild()) return null;
  await refreshSettings();
  const decision = evaluateEgressUrl(url);
  return decision.allowed ? null : decision.host;
}
