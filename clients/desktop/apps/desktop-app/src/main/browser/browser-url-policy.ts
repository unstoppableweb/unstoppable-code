import {
  isAllowedInAppBrowserUrl,
  isSafeExternalBrowserUrl,
  normalizeBrowserUrlInput,
} from '@canopy/desktop-shared/lib/browser-url-policy';

export function normalizeSafeExternalBrowserUrl(rawUrl: string): string | null {
  const normalized = normalizeBrowserUrlInput(rawUrl);
  if (!isSafeExternalBrowserUrl(normalized)) {
    return null;
  }
  try {
    return new URL(normalized).href;
  } catch {
    return null;
  }
}

export {
  isAllowedInAppBrowserUrl,
  isFileBrowserUrl,
  isSafeExternalBrowserUrl,
  normalizeBrowserUrlInput,
  sameBrowserUrl,
} from '@canopy/desktop-shared/lib/browser-url-policy';

export type AppLinkTarget =
  | 'in-app'
  | 'external'
  | 'external-blocked-by-local-only'
  | 'settings';

export function resolveAppLinkTarget(args: {
  url: string;
  openAppLinksInBuiltInBrowser: boolean;
  localServersOnly: boolean;
  hasWorktreeContext: boolean;
}): AppLinkTarget {
  let parsed: URL;
  try {
    parsed = new URL(args.url);
  } catch {
    return 'external';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'external';
  }
  if (!args.openAppLinksInBuiltInBrowser || !args.hasWorktreeContext) {
    return 'external';
  }
  if (args.localServersOnly && !isAllowedInAppBrowserUrl(args.url, true)) {
    return 'external-blocked-by-local-only';
  }
  return 'in-app';
}
