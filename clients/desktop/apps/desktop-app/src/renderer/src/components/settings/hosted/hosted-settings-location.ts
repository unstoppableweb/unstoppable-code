import {
  parseSettingsRoutePath,
  settingsRouteToPath,
  type SettingsRoute,
} from '@canopy/protocol/settings';

export interface HostedSettingsLocation {
  readonly route: SettingsRoute;
  readonly search: string;
  readonly hash: string;
  readonly notice?: 'access-lost';
}

export interface HostedSettingsLocationOptions {
  readonly search?: string;
  readonly hash?: string;
  readonly notice?: 'access-lost';
}

function stripPrefix(value: string | undefined, prefix: string): string {
  if (value === undefined) return '';
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

export function hostedSettingsLocation(
  route: SettingsRoute,
  options: HostedSettingsLocationOptions = {},
): HostedSettingsLocation {
  return {
    route,
    search: stripPrefix(options.search, '?'),
    hash: stripPrefix(options.hash, '#'),
    ...(options.notice === undefined ? {} : { notice: options.notice }),
  };
}

export function hostedSettingsPathname(route: SettingsRoute): string {
  return settingsRouteToPath(route).split('?', 1)[0] ?? '';
}

export function hostedSettingsRouteKey(route: SettingsRoute): string {
  return settingsRouteToPath(route);
}

export function sameHostedSettingsLocation(
  left: HostedSettingsLocation | null,
  right: HostedSettingsLocation | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    hostedSettingsRouteKey(left.route) ===
      hostedSettingsRouteKey(right.route) &&
    left.search === right.search &&
    left.hash === right.hash &&
    left.notice === right.notice
  );
}

export function hostedSettingsSearchParams(
  location: HostedSettingsLocation | null,
): URLSearchParams {
  if (location === null) return new URLSearchParams();
  const routeQuery = settingsRouteToPath(location.route).split('?')[1] ?? '';
  const params = new URLSearchParams(routeQuery);
  const routeKeys = new Set(params.keys());
  new URLSearchParams(location.search).forEach((value, key) => {
    if (!routeKeys.has(key)) params.append(key, value);
  });
  return params;
}

export type HostedSettingsLinkTarget =
  | { readonly kind: 'settings'; readonly location: HostedSettingsLocation }
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'none' };

const UNRESOLVED_ORIGIN = 'https://settings.invalid';

const EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set([
  'https:',
  'http:',
  'mailto:',
]);

function parseUrl(href: string, base: string): URL | null {
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
}

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, '');
}

export function resolveHostedSettingsHref(
  href: string,
  webOrigin: string,
  currentPath: string,
): HostedSettingsLinkTarget {
  const origin = trimOrigin(webOrigin);
  const base = origin === '' ? UNRESOLVED_ORIGIN : origin;
  const baseUrl = parseUrl(currentPath || '/', base);
  const url = baseUrl === null ? null : parseUrl(href, baseUrl.href);
  if (url === null) return { kind: 'none' };
  const baseOrigin = parseUrl(base, base)?.origin ?? '';
  if (url.origin === baseOrigin) {
    const route = parseSettingsRoutePath(url.pathname, url.search);
    if (route !== null)
      return {
        kind: 'settings',
        location: hostedSettingsLocation(route, {
          search: url.search,
          hash: url.hash,
        }),
      };
    if (origin === '') return { kind: 'none' };
    return { kind: 'external', url: url.href };
  }
  if (!EXTERNAL_PROTOCOLS.has(url.protocol)) return { kind: 'none' };
  return { kind: 'external', url: url.href };
}

export const HOSTED_SETTINGS_HISTORY_LIMIT = 50;

export function pushHostedSettingsHistory(
  history: readonly HostedSettingsLocation[],
  current: HostedSettingsLocation | null,
  next: HostedSettingsLocation,
): readonly HostedSettingsLocation[] {
  if (current === null || sameHostedSettingsLocation(current, next))
    return history;
  const pushed = [...history, current];
  return pushed.length > HOSTED_SETTINGS_HISTORY_LIMIT
    ? pushed.slice(pushed.length - HOSTED_SETTINGS_HISTORY_LIMIT)
    : pushed;
}

export const ORGANIZATIONS_LIST_LOCATION: HostedSettingsLocation =
  hostedSettingsLocation({ scope: 'organizations' });
