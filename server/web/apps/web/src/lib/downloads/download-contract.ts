/** Platform keys mirror `DesktopDownloadInfo['platforms']` in the download service. */
export type DownloadFeedPlatform =
  | 'macArm64'
  | 'macIntel'
  | 'windowsX64'
  | 'linuxX64'
  | 'linuxArm64';

/**
 * Which download CTA fired the beacon. `'github'` is the download table in the
 * public client source README.
 */
export type DownloadFeedSource =
  | 'hero'
  | 'download-page'
  | 'dashboard'
  | 'github';

/**
 * Surfaces whose first run/launch counts as an install.
 *
 * Distinct from `DownloadFeedPlatform` on purpose: a download is a CLICK on a
 * web CTA (intent, before a byte is transferred), while an install is the app
 * actually running on a device for the first time. They are different funnel
 * stages and the feed keeps them as different lines.
 */
export type InstallFeedPlatform = 'desktop' | 'ios' | 'android';

const PLATFORMS: readonly DownloadFeedPlatform[] = [
  'macArm64',
  'macIntel',
  'windowsX64',
  'linuxX64',
  'linuxArm64',
];
const SOURCES: readonly DownloadFeedSource[] = [
  'hero',
  'download-page',
  'dashboard',
  'github',
];

export const DOWNLOAD_STARTED_PATH = '/download/started';

export interface DownloadStartIntent {
  platform: DownloadFeedPlatform;
  source: DownloadFeedSource;
}

/** Full-document destination for stable desktop installer controls. */
export function downloadStartedHref(
  platform: DownloadFeedPlatform,
  source: DownloadFeedSource,
): string {
  return `${DOWNLOAD_STARTED_PATH}?${new URLSearchParams({ platform, source }).toString()}`;
}

/** Page intents require exactly one explicit value for each field. */
export function parseDownloadStartIntent(
  params: Record<string, string | string[] | undefined>,
): DownloadStartIntent | null {
  if (
    typeof params.platform !== 'string' ||
    !params.platform ||
    typeof params.source !== 'string' ||
    !params.source
  ) {
    return null;
  }
  const payload = parseDownloadTrackPayload(params);
  return payload?.kind === 'download'
    ? { platform: payload.platform, source: payload.source }
    : null;
}

/**
 * Mobile platforms report a first launch rather than a download click: an app
 * store install is not observable from here, so the app's own first run is the
 * earliest install signal available.
 */
type MobileInstallPlatform = Extract<InstallFeedPlatform, 'ios' | 'android'>;
const MOBILE_INSTALL_PLATFORMS: readonly MobileInstallPlatform[] = [
  'ios',
  'android',
];

/** Discriminates the mobile first-launch beacon from a web download click. */
export const APP_FIRST_LAUNCH_SOURCE = 'app-first-launch';

function isDownloadFeedPlatform(value: unknown): value is DownloadFeedPlatform {
  return (
    typeof value === 'string' &&
    PLATFORMS.some((candidate): boolean => candidate === value)
  );
}

function isDownloadFeedSource(value: unknown): value is DownloadFeedSource {
  return (
    typeof value === 'string' &&
    SOURCES.some((candidate): boolean => candidate === value)
  );
}

function isMobileInstallPlatform(
  value: unknown,
): value is MobileInstallPlatform {
  return (
    typeof value === 'string' &&
    MOBILE_INSTALL_PLATFORMS.some((candidate): boolean => candidate === value)
  );
}

function readField(body: unknown, field: string): unknown {
  return body !== null && typeof body === 'object'
    ? Reflect.get(body, field)
    : undefined;
}

export type DownloadTrackPayload =
  | { kind: 'mobile-install'; platform: MobileInstallPlatform }
  | {
      kind: 'download';
      platform: DownloadFeedPlatform;
      source: DownloadFeedSource;
    };

export function parseDownloadTrackPayload(
  body: unknown,
): DownloadTrackPayload | null {
  const platform = readField(body, 'platform');
  const source = readField(body, 'source');

  if (source === APP_FIRST_LAUNCH_SOURCE && isMobileInstallPlatform(platform)) {
    return { kind: 'mobile-install', platform };
  }
  if (!isDownloadFeedPlatform(platform) || !isDownloadFeedSource(source)) {
    return null;
  }
  return { kind: 'download', platform, source };
}

/** Native links record server-side, including when JavaScript is disabled. */
export function downloadIntentHref(
  platform: DownloadFeedPlatform,
  source: DownloadFeedSource,
): string {
  return `/api/download/track?${new URLSearchParams({ platform, source }).toString()}`;
}
