import {
  detectVisitorPlatform,
  type VisitorPlatform,
} from '@/lib/visitor-platform';

export type DownloadPlatformKey =
  | 'macArm64'
  | 'macIntel'
  | 'windowsX64'
  | 'linuxX64'
  | 'linuxArm64';

export const PLATFORM_LABELS: Record<DownloadPlatformKey, string> = {
  macArm64: 'macOS (Apple Silicon)',
  macIntel: 'macOS (Intel)',
  windowsX64: 'Windows',
  linuxX64: 'Linux (x64)',
  linuxArm64: 'Linux (arm64)',
};

export const PLATFORM_DETAILS: Partial<Record<DownloadPlatformKey, string>> = {
  linuxX64: 'Ubuntu 24.04 LTS or newer · .deb',
  linuxArm64: 'Ubuntu 24.04 LTS or newer · .deb',
};

export const ARCH_LINUX_LABEL = 'Arch Linux';
export const ARCH_LINUX_DETAILS = 'x86_64 · pacman repository';

export interface TerminalInstall {
  readonly guidePath: string;
  readonly command: string;
}

export const PLATFORM_ORDER: readonly DownloadPlatformKey[] = [
  'macArm64',
  'macIntel',
  'windowsX64',
  'linuxX64',
  'linuxArm64',
];

export function desktopKeyFor(platform: VisitorPlatform): DownloadPlatformKey {
  if (platform === 'linux') return 'linuxX64';
  return platform === 'windows' ? 'windowsX64' : 'macArm64';
}

export function detectPrimaryPlatform(userAgent: string): DownloadPlatformKey {
  const platform = detectVisitorPlatform(userAgent);
  if (platform === 'linux') return 'linuxX64';
  return platform === 'windows' ? 'windowsX64' : 'macArm64';
}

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
