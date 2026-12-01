import {
  detectVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';

/**
 * Desktop build keys the download surfaces share, kept apart from the
 * `download-panel` component so pages can use them without pulling in (or,
 * in tests, mocking away) the panel itself.
 */
export type DownloadPlatformKey =
  | 'macArm64'
  | 'macIntel'
  | 'windowsX64'
  | 'linuxX64'
  | 'linuxArm64';

/**
 * Human-facing label for each downloadable platform build. The two macOS
 * builds keep their architecture qualifier to stay distinguishable; Windows
 * has a single build, so no qualifier. Linux names its supported architecture.
 */
export const PLATFORM_LABELS: Record<DownloadPlatformKey, string> = {
  macArm64: 'macOS (Apple Silicon)',
  macIntel: 'macOS (Intel)',
  windowsX64: 'Windows',
  linuxX64: 'Linux (x64)',
  linuxArm64: 'Linux (arm64)',
};

/** Supported releases and installer format, independent of wire metadata. */
export const PLATFORM_DETAILS: Partial<Record<DownloadPlatformKey, string>> = {
  linuxX64: 'Ubuntu 24.04 LTS or newer · .deb',
  linuxArm64: 'Ubuntu 24.04 LTS or newer · .deb',
};

/**
 * Arch Linux installs from a signed pacman repository rather than a download,
 * so it is not a `DownloadPlatformKey`: its option links to the install guide.
 */
export const ARCH_LINUX_LABEL = 'Arch Linux';
export const ARCH_LINUX_DETAILS = 'x86_64 · pacman repository';

/**
 * A one-command terminal install (Homebrew, Ubuntu): the command and the
 * site-relative path of the guide section that explains it.
 */
export interface TerminalInstall {
  readonly guidePath: string;
  readonly command: string;
}

/** Stable default display order for platform options. */
export const PLATFORM_ORDER: readonly DownloadPlatformKey[] = [
  'macArm64',
  'macIntel',
  'windowsX64',
  'linuxX64',
  'linuxArm64',
];

/** Narrow any visitor platform to the desktop artifact key it should download. */
export function desktopKeyFor(platform: VisitorPlatform): DownloadPlatformKey {
  if (platform === 'linux') return 'linuxX64';
  return platform === 'windows' ? 'windowsX64' : 'macArm64';
}

/**
 * Pick the primary *desktop* download CTA from the browser user agent. Windows
 * is detectable; macOS arm64 vs Intel is indistinguishable from the UA, so mac
 * users default to Apple Silicon with Intel offered as a secondary option.
 * Linux defaults to x64; ARM64 is always an explicit alternate choice.
 *
 * A narrowing delegate over {@link detectVisitorPlatform}: mobile visitors
 * still map to `macArm64` here; surfaces that can offer a store listing call
 * `detectVisitorPlatform` directly instead.
 */
export function detectPrimaryPlatform(userAgent: string): DownloadPlatformKey {
  const platform = detectVisitorPlatform(userAgent);
  if (platform === 'linux') return 'linuxX64';
  return platform === 'windows' ? 'windowsX64' : 'macArm64';
}

/** Format an artifact size as a whole-megabyte label, or null when unknown. */
export function formatSizeMb(sizeBytes?: number): string | null {
  if (
    sizeBytes === undefined ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0
  ) {
    return null;
  }
  return `${Math.round(sizeBytes / (1024 * 1024))} MB`;
}
