import {
  formatAcceleratorForDisplay,
  type ShortcutPlatform,
} from '@canopy/desktop-shared/lib/global-shortcut-accelerator';
import { COMMAND_DEFINITIONS, isMacPlatform } from './keyboardShortcuts';

export function rendererShortcutPlatform(): ShortcutPlatform {
  if (isMacPlatform()) return 'darwin';
  if (
    typeof navigator !== 'undefined' &&
    (navigator.platform ?? '').toLowerCase().includes('linux')
  ) {
    return 'linux';
  }
  return 'win32';
}

export const GLOBAL_FOCUS_SHORTCUT_SETTINGS_TARGET =
  'settings-global-focus-shortcut';

function shortcutKey(display: string): string {
  return display.replace(/\s+/g, '').toLowerCase();
}

export interface InAppShortcutConflict {
  title: string;
}

export const INTERFACE_SCALE_MENU_ACCELERATORS: readonly {
  title: string;
  accelerator: string;
}[] = [
  { title: 'Zoom In', accelerator: 'CommandOrControl+=' },
  { title: 'Zoom In', accelerator: 'CommandOrControl+Shift+=' },
  { title: 'Zoom Out', accelerator: 'CommandOrControl+-' },
  { title: 'Actual Size', accelerator: 'CommandOrControl+0' },
];

export function findInAppShortcutConflict(
  displayShortcut: string,
  platform: ShortcutPlatform = rendererShortcutPlatform(),
): InAppShortcutConflict | null {
  const key = shortcutKey(displayShortcut);
  if (key.length === 0) return null;
  const command = COMMAND_DEFINITIONS.find(
    (definition) =>
      definition.shortcut !== undefined &&
      shortcutKey(definition.shortcut) === key,
  );
  if (command !== undefined) {
    return { title: command.title };
  }
  const menuItem = INTERFACE_SCALE_MENU_ACCELERATORS.find(
    (item) =>
      shortcutKey(formatAcceleratorForDisplay(item.accelerator, platform)) ===
      key,
  );
  return menuItem === undefined ? null : { title: menuItem.title };
}
