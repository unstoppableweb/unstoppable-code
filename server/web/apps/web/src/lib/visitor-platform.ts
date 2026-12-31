export type MobileVisitorPlatform = 'ios' | 'android';

export type VisitorPlatform =
  | MobileVisitorPlatform
  | 'windows'
  | 'mac'
  | 'linux';

export function detectVisitorPlatform(userAgent: string): VisitorPlatform {
  if (/android/i.test(userAgent)) {
    return 'android';
  }
  if (/iphone|ipad|ipod/i.test(userAgent)) {
    return 'ios';
  }
  if (/windows/i.test(userAgent)) {
    return 'windows';
  }
  if (/linux/i.test(userAgent)) {
    return 'linux';
  }
  return 'mac';
}

export function isMobileVisitorPlatform(
  platform: VisitorPlatform,
): platform is MobileVisitorPlatform {
  return platform === 'ios' || platform === 'android';
}

export function detectBrowserVisitorPlatform(): VisitorPlatform {
  if (typeof navigator === 'undefined') {
    return 'mac';
  }
  const platform = detectVisitorPlatform(navigator.userAgent);
  if (
    platform === 'mac' &&
    /macintosh/i.test(navigator.userAgent) &&
    (navigator.maxTouchPoints ?? 0) > 1
  ) {
    return 'ios';
  }
  return platform;
}
