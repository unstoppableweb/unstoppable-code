import { usesNativeWindowFrame } from '@canopy/desktop-shared/platform-capabilities';

export function localPlatform(): NodeJS.Platform {
  if (typeof window === 'undefined') return 'linux';
  return window.localPlatform ?? window.platform ?? 'linux';
}

export function shellDrawsTitlebarDragRegion(
  platform: NodeJS.Platform,
): boolean {
  return platform === 'darwin';
}

export function needsPageTitlebarDragRegion(
  platform: NodeJS.Platform,
): boolean {
  return (
    !usesNativeWindowFrame(platform) && !shellDrawsTitlebarDragRegion(platform)
  );
}
