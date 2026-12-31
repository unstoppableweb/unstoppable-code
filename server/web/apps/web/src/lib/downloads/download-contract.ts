export type DownloadFeedPlatform =
  | 'macArm64'
  | 'macIntel'
  | 'windowsX64'
  | 'linuxX64'
  | 'linuxArm64';

export type DownloadFeedSource =
  | 'hero'
  | 'download-page'
  | 'dashboard'
  | 'github';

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

export function downloadStartedHref(
  platform: DownloadFeedPlatform,
  source: DownloadFeedSource,
): string {
  return `${DOWNLOAD_STARTED_PATH}?${new URLSearchParams({ platform, source }).toString()}`;
}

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

type MobileInstallPlatform = Extract<InstallFeedPlatform, 'ios' | 'android'>;
const MOBILE_INSTALL_PLATFORMS: readonly MobileInstallPlatform[] = [
  'ios',
  'android',
];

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

export function downloadIntentHref(
  platform: DownloadFeedPlatform,
  source: DownloadFeedSource,
): string {
  return `/api/download/track?${new URLSearchParams({ platform, source }).toString()}`;
}
