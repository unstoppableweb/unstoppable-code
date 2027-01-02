import {
  parseSettingsRoutePath,
  type SettingsRoute,
} from '@canopy/protocol/settings';

export function pathSegments(pathname: string | null | undefined): string[] {
  if (!pathname) return [];
  const path = pathname.split(/[?#]/, 1)[0] ?? '';
  return path.split('/').filter((segment) => segment !== '');
}

export function parseSettingsPathname(
  pathname: string | null | undefined,
): SettingsRoute | null {
  if (!pathname) return null;
  const [path = '', ...rest] = pathname.split('?');
  const search = rest.join('?').split('#', 1)[0] ?? '';
  return parseSettingsRoutePath(path.split('#', 1)[0] ?? '', search);
}
