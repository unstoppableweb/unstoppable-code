import type { Session } from 'electron';
import { denyPermission } from './permission-denials';

const GRANTED: ReadonlySet<string> = new Set(['clipboard-sanitized-write']);

export function browserSiteMayUse(permission: string): boolean {
  return GRANTED.has(permission);
}

export function useBrowserSitePermissions(native: Session): void {
  native.setPermissionRequestHandler((contents, permission, callback) => {
    if (browserSiteMayUse(permission)) callback(true);
    else denyPermission(contents, permission, callback);
  });
  native.setPermissionCheckHandler((_contents, permission) =>
    browserSiteMayUse(permission),
  );
}
