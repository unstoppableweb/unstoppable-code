import type { Input } from 'electron';
import type { BrowserShortcutEventAction } from '@canopy/desktop-shared/types';

export type BrowserShortcutAction =
  | 'back'
  | 'forward'
  | BrowserShortcutEventAction;

export type BrowserShortcutInput = Pick<
  Input,
  'type' | 'code' | 'alt' | 'control' | 'meta' | 'shift'
>;

export function resolveBrowserShortcutAction(
  input: BrowserShortcutInput,
  platform: NodeJS.Platform,
): BrowserShortcutAction | null {
  if (input.type !== 'keyDown') {
    return null;
  }
  const isMac = platform === 'darwin';
  const tabCycle = resolveTabCycleAction(input, isMac);
  if (tabCycle !== null) {
    return tabCycle;
  }
  if (input.shift) {
    return null;
  }

  if (isMac) {
    if (!input.meta || input.control || input.alt) {
      return null;
    }
    switch (input.code) {
      case 'KeyT':
        return 'new-tab';
      case 'KeyL':
        return 'focus-address-bar';
      case 'KeyB':
        return 'toggle-sidebar';
      case 'KeyF':
        return 'find-in-page';
      case 'KeyW':
        return 'close-tab';
      case 'ArrowLeft':
        return 'back';
      case 'ArrowRight':
        return 'forward';
      default:
        return null;
    }
  }

  if (input.control && !input.meta && !input.alt) {
    switch (input.code) {
      case 'KeyT':
        return 'new-tab';
      case 'KeyL':
        return 'focus-address-bar';
      case 'KeyB':
        return 'toggle-sidebar';
      case 'KeyF':
        return 'find-in-page';
      case 'KeyW':
        return 'close-tab';
      default:
        return null;
    }
  }
  if (input.alt && !input.control && !input.meta) {
    switch (input.code) {
      case 'ArrowLeft':
        return 'back';
      case 'ArrowRight':
        return 'forward';
      default:
        return null;
    }
  }
  return null;
}

function resolveTabCycleAction(
  input: BrowserShortcutInput,
  isMac: boolean,
): 'select-next-tab' | 'select-previous-tab' | null {
  if (input.alt) {
    return null;
  }
  if (isMac) {
    if (!input.meta || input.control || !input.shift) {
      return null;
    }
    switch (input.code) {
      case 'BracketRight':
        return 'select-next-tab';
      case 'BracketLeft':
        return 'select-previous-tab';
      default:
        return null;
    }
  }
  if (!input.control || input.meta) {
    return null;
  }
  switch (input.code) {
    case 'Tab':
      return input.shift ? 'select-previous-tab' : 'select-next-tab';
    case 'PageDown':
      return input.shift ? null : 'select-next-tab';
    case 'PageUp':
      return input.shift ? null : 'select-previous-tab';
    default:
      return null;
  }
}
