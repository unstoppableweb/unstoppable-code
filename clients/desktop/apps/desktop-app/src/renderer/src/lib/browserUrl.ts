import {
  classifyInAppBrowserInput,
  type InAppBrowserInputVerdict,
} from '@canopy/desktop-shared/lib/browser-url-policy';

export {
  classifyBrowserBarInput,
  classifyInAppBrowserInput,
  isAllowedInAppBrowserUrl,
  isFileBrowserUrl,
  isSafeExternalBrowserUrl,
  normalizeBrowserUrlInput,
  sameBrowserUrl,
  type InAppBrowserInputVerdict,
} from '@canopy/desktop-shared/lib/browser-url-policy';

export const IN_APP_BROWSER_INVALID_URL_MESSAGE =
  'Enter an http or https URL, or the full path to a local file.';

export const IN_APP_BROWSER_LOCAL_ONLY_URL_MESSAGE =
  'Enter a localhost URL or the full path to a local file while local-only browsing is on.';

export const IN_APP_BROWSER_NETWORK_PATH_URL_MESSAGE =
  'Enter a path on this computer, not a network share.';

export function browserBarPlaceholder(searchEngineName: string): string {
  return `Search ${searchEngineName} or type a URL`;
}

export function inAppBrowserInputMessage(
  verdict: Exclude<InAppBrowserInputVerdict, { kind: 'ok' }>,
): string {
  switch (verdict.kind) {
    case 'blocked-by-local-only':
      return IN_APP_BROWSER_LOCAL_ONLY_URL_MESSAGE;
    case 'network-path':
      return IN_APP_BROWSER_NETWORK_PATH_URL_MESSAGE;
    default:
      return IN_APP_BROWSER_INVALID_URL_MESSAGE;
  }
}

export function normalizeInAppBrowserInput(
  raw: string,
  localServersOnly: boolean,
): string | null {
  const verdict = classifyInAppBrowserInput(raw, localServersOnly);
  return verdict.kind === 'ok' ? verdict.url : null;
}

export function browserAddressSummary(url: string): string {
  if (url.length === 0 || url === 'about:blank') {
    return '';
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') {
      const name = parsed.pathname.split('/').filter(Boolean).pop();
      if (name !== undefined) {
        return decodeURIComponent(name);
      }
    } else if (parsed.host.length > 0) {
      return parsed.host;
    }
  } catch {}
  return url;
}

export function browserLoadingLabel(url: string): string {
  const summary = browserAddressSummary(url);
  return summary.length === 0 ? 'Opening Browser…' : `Loading ${summary}…`;
}
