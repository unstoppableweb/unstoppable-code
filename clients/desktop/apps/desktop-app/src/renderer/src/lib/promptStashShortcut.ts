import { useSyncExternalStore } from 'react';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { SCRIPT_ACTION_RESERVED_SHORTCUTS } from '@canopy/protocol/script-actions/reserved-shortcuts';
import {
  acceleratorFromKeyboardEvent,
  acceleratorSignature,
  normalizeAccelerator,
  parseAccelerator,
  validateGlobalShortcut,
  type AcceleratorKeyboardEventLike,
  type ShortcutPlatform,
} from '@canopy/protocol/shortcuts';
import { INTERFACE_SCALE_MENU_ACCELERATORS } from './globalFocusShortcut';
import {
  holdsStoredPreferences,
  type PreferenceMarkers,
} from '@/components/settings/stored-preference-reads';
import {
  emitPreferencesUpdated,
  subscribePreferencesUpdated,
} from './preferences-events';

export const PROMPT_STASH_DEFAULT_ACCELERATOR = 'CommandOrControl+S';

const STASH_COMMAND_ID = 'stash-prompt';

let accelerator: string | null = null;
let started = false;
let revision = 0;
const listeners = new Set<() => void>();

function effectiveAccelerator(
  preferences: Pick<PreferencesData, 'promptStashShortcut'>,
): string | null {
  const saved = preferences.promptStashShortcut;
  if (saved === null) return null;
  const accelerator = normalizeAccelerator(saved);
  const parsed = accelerator === null ? null : parseAccelerator(accelerator);
  return parsed !== null &&
    parsed.modifiers.some((modifier) => PRIMARY_MODIFIERS.has(modifier))
    ? accelerator
    : PROMPT_STASH_DEFAULT_ACCELERATOR;
}

function applyPreferences(
  preferences: PreferencesData & PreferenceMarkers,
): void {
  if (!holdsStoredPreferences(preferences)) return;
  revision += 1;
  const next = effectiveAccelerator(preferences);
  if (next === accelerator) return;
  accelerator = next;
  for (const listener of listeners) listener();
}

function start(): void {
  if (started) return;
  started = true;
  window.api.onPreferencesSynced(applyPreferences);
  subscribePreferencesUpdated(applyPreferences);
  const before = revision;
  void window.api
    .loadPreferences()
    .then((preferences) => {
      if (revision === before) applyPreferences(preferences);
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
    });
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function usePromptStashShortcut(): string | null {
  return useSyncExternalStore(subscribe, () => accelerator);
}

export function currentPromptStashShortcut(): string | null {
  start();
  return accelerator;
}

export function isSameChord(
  left: string,
  right: string,
  platform: ShortcutPlatform,
): boolean {
  const signature = acceleratorSignature(left, platform);
  return (
    signature !== null && signature === acceleratorSignature(right, platform)
  );
}

export function isPromptStashShortcutEvent(
  event: AcceleratorKeyboardEventLike & {
    readonly isComposing?: boolean;
    readonly altGraph?: boolean;
  },
  chord: string | null,
  platform: ShortcutPlatform,
): boolean {
  if (chord === null || event.isComposing === true || event.altGraph === true)
    return false;
  const pressed = acceleratorFromKeyboardEvent(event, platform);
  if (pressed === null) return false;
  const signature = acceleratorSignature(chord, platform);
  return (
    signature !== null && signature === acceleratorSignature(pressed, platform)
  );
}

const COMPOSER_CHORDS: readonly {
  readonly accelerator: string;
  readonly title: string;
}[] = [
  { accelerator: 'CommandOrControl+Enter', title: 'Send the other way' },
  { accelerator: 'CommandOrControl+Shift+Enter', title: 'Approve plan' },
];

const TYPING_SAFE_MODIFIERS: ReadonlySet<string> = new Set([
  'CommandOrControl',
  'Command',
  'Control',
]);

const CHARACTER_KEY = /^(?:[A-Z0-9]|[`\-=[\]\\;',./])$/;

const EDITING_KEYS: ReadonlySet<string> = new Set([
  'Backspace',
  'Delete',
  'Insert',
  'Tab',
  'Space',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Escape',
]);

const PRIMARY_MODIFIERS: ReadonlySet<string> = new Set([
  'CommandOrControl',
  'Command',
  'Control',
  'Alt',
]);

export const FOCUS_SHORTCUT_TITLE = 'Open the app from anywhere';

export function promptStashShortcutProblem(
  chord: string,
  platform: ShortcutPlatform,
  focusShortcut: string | null = null,
): string | null {
  const parsed = parseAccelerator(chord);
  if (parsed === null) return 'Choose another shortcut';
  if (!parsed.modifiers.some((modifier) => PRIMARY_MODIFIERS.has(modifier)))
    return 'Add Command, Control or Alt';
  if (focusShortcut !== null && isSameChord(chord, focusShortcut, platform))
    return `Already used by ${FOCUS_SHORTCUT_TITLE}`;
  const signature = acceleratorSignature(chord, platform);
  if (
    signature ===
    acceleratorSignature(PROMPT_STASH_DEFAULT_ACCELERATOR, platform)
  )
    return null;
  const system = validateGlobalShortcut(chord, platform);
  if (
    !system.ok &&
    !(system.reason === 'needs-modifier' && parsed.modifiers.includes('Alt'))
  )
    return system.reason === 'reserved'
      ? 'Reserved by your system. Choose another shortcut'
      : 'Choose another shortcut';
  const menuChord = INTERFACE_SCALE_MENU_ACCELERATORS.find((item) =>
    isSameChord(item.accelerator, chord, platform),
  );
  if (menuChord !== undefined) return `Already used by ${menuChord.title}`;
  const composerChord = COMPOSER_CHORDS.find(
    (binding) =>
      acceleratorSignature(binding.accelerator, platform) === signature,
  );
  if (composerChord !== undefined)
    return `Already used by ${composerChord.title}`;
  if (parsed.key === 'Return') return 'Already used by Send';
  if (EDITING_KEYS.has(parsed.key))
    return 'Already used by text editing. Choose another shortcut';
  if (
    platform === 'darwin' &&
    !parsed.modifiers.some((modifier) => TYPING_SAFE_MODIFIERS.has(modifier)) &&
    !/^F\d{1,2}$/.test(parsed.key)
  )
    return 'Option types a character with this key. Add Command or Control';
  if (
    platform !== 'darwin' &&
    parsed.modifiers.includes('Alt') &&
    parsed.modifiers.some((modifier) => TYPING_SAFE_MODIFIERS.has(modifier)) &&
    !parsed.modifiers.includes('Shift') &&
    CHARACTER_KEY.test(parsed.key)
  )
    return 'AltGr types a character with this key on some keyboards. Choose another shortcut';
  const taken = SCRIPT_ACTION_RESERVED_SHORTCUTS.find(
    (binding) =>
      binding.id !== STASH_COMMAND_ID &&
      acceleratorSignature(
        platform === 'darwin' ? binding.darwin : binding.other,
        platform,
      ) === signature,
  );
  return taken === undefined ? null : `Already used by ${taken.title}`;
}

export async function savePromptStashShortcut(
  chord: string | null,
): Promise<void> {
  const result = await window.api.savePreferences({
    promptStashShortcut: chord,
  });
  emitPreferencesUpdated(result);
}
