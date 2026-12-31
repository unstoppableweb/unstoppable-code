export type ShortcutHintPlatform = 'mac' | 'other';

export interface ShortcutChord {
  readonly mac: readonly string[];
  readonly other: readonly string[];
}

export const ROW_SELECTION_CHORD: ShortcutChord = {
  mac: ['⌘', 'Click'],
  other: ['Ctrl', 'Click'],
};

export const DIALOG_CONFIRM_CHORD: ShortcutChord = {
  mac: ['↵'],
  other: ['Enter'],
};

export const DISMISS_CHORD: ShortcutChord = {
  mac: ['esc'],
  other: ['Esc'],
};

interface UserAgentDataLike {
  platform?: string;
}

interface NavigatorWithUserAgentData extends Navigator {
  userAgentData?: UserAgentDataLike;
}

function readUserAgentDataPlatform(nav: Navigator): string | undefined {
  const navigatorWithUserAgentData: NavigatorWithUserAgentData = nav;
  const platform = navigatorWithUserAgentData.userAgentData?.platform;
  return typeof platform === 'string' ? platform : undefined;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }

  const platform =
    readUserAgentDataPlatform(navigator) ?? navigator.platform ?? '';
  return platform.toLowerCase().includes('mac');
}

export function currentShortcutPlatform(): ShortcutHintPlatform {
  return isMacPlatform() ? 'mac' : 'other';
}

export function joinShortcutKeys(
  keys: readonly string[],
  platform: ShortcutHintPlatform,
): string {
  if (platform === 'mac' && keys.every((key) => key.length === 1)) {
    return keys.join('');
  }
  return keys.join(' ');
}

export function formatChord(
  chord: ShortcutChord,
  platform: ShortcutHintPlatform = currentShortcutPlatform(),
): string {
  return joinShortcutKeys(chord[platform], platform);
}
