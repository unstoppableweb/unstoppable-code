import type { KeyHint } from '../components/KeyHintFooter';
import {
  currentShortcutPlatform,
  DIALOG_CONFIRM_CHORD,
  DISMISS_CHORD,
  joinShortcutKeys,
  ROW_SELECTION_CHORD,
  type ShortcutChord,
  type ShortcutHintPlatform,
} from './shortcut-platform';

export {
  currentShortcutPlatform,
  isMacPlatform,
  joinShortcutKeys,
  type ShortcutChord,
  type ShortcutHintPlatform,
} from './shortcut-platform';

function primary(key: string, otherKey: string = key): ShortcutChord {
  return { mac: ['⌘', key], other: ['Ctrl', otherKey] };
}

function primaryShift(key: string): ShortcutChord {
  return { mac: ['⌘', '⇧', key], other: ['Ctrl', 'Shift', key] };
}

function primaryAlt(key: string): ShortcutChord {
  return { mac: ['⌘', '⌥', key], other: ['Ctrl', 'Alt', key] };
}

function alt(key: string): ShortcutChord {
  return { mac: ['⌥', key], other: ['Alt', key] };
}

function control(key: string): ShortcutChord {
  return { mac: ['⌃', key], other: ['Ctrl', key] };
}

function history(arrow: '←' | '→'): ShortcutChord {
  return { mac: ['⌘', arrow], other: ['Alt', arrow] };
}

const SHORTCUT_REGISTRY = {
  'open-command-palette': primary('K'),
  'open-file-search-palette': primary('P'),
  'new-task': primary('N'),
  'new-chat-tab': primary('T'),
  'new-terminal-tab': primary('T'),
  'new-browser-tab': primary('T'),
  'focus-browser-address-bar': primary('L'),
  'find-in-surface': primary('F'),
  'browser-history-back': history('←'),
  'browser-history-forward': history('→'),
  'app-history-back': history('←'),
  'app-history-forward': history('→'),
  'toggle-sidebar': primary('B'),
  'open-workspace-picker': alt('W'),
  'open-model-picker': alt('M'),
  'cycle-effort-level': alt('T'),
  'toggle-dictation': control('M'),
  'open-terminal': control('`'),
  'chat-attachments': primary('U'),
  'stash-prompt': primary('S'),
  'close-chat-tab': primary('W'),
  'open-app-advisor': primary('L'),
  'open-app-advisor-quick-prompt': primaryShift('L'),
  'open-settings': primary(','),
  'open-shortcuts-settings': primaryShift('K'),
  'open-current-pr': primaryShift('G'),
  'navigate-worktrees': primary('2'),
  'navigate-chat': primary('3'),
  'navigate-pipelines': primary('4'),
  'navigate-plugins': primary('5'),
  'navigate-audit': primary('6'),
  'navigate-usage': primary('7'),
  'navigate-automations': primary('8'),
  'navigate-statistics': primary('9'),
  'panel-split-right': primary('\\'),
  'panel-split-down': primaryShift('D'),
  'panel-focus-next-group': primary(']'),
  'panel-focus-previous-group': primary('['),
  'panel-focus-group-left': primaryAlt('←'),
  'panel-focus-group-right': primaryAlt('→'),
  'panel-focus-group-up': primaryAlt('↑'),
  'panel-focus-group-down': primaryAlt('↓'),
  'panel-move-to-next-group': primaryShift('M'),
  'panel-toggle-maximize': primaryShift('F'),
  'panel-close-group': primaryShift('W'),
  'panel-even-sizes': primaryShift('E'),
  'panel-select-next-tab': { mac: ['⌘', '⇧', ']'], other: ['Ctrl', 'Tab'] },
  'panel-select-previous-tab': {
    mac: ['⌘', '⇧', '['],
    other: ['Ctrl', 'Shift', 'Tab'],
  },
  'panel-select-next-tab-alternate': {
    mac: ['⌘', '⇧', ']'],
    other: ['Ctrl', 'PageDown'],
  },
  'panel-select-previous-tab-alternate': {
    mac: ['⌘', '⇧', '['],
    other: ['Ctrl', 'PageUp'],
  },

  'terminal-send-to-chat': primary('L'),
  undo: primary('Z'),
  redo: primaryShift('Z'),
  'toggle-row-selection': ROW_SELECTION_CHORD,

  'send-message': { mac: ['↵'], other: ['Enter'] },
  'send-message-other-way': primary('↵', 'Enter'),
  'list-move': { mac: ['↑', '↓'], other: ['↑', '↓'] },
  'list-open': { mac: ['↵'], other: ['Enter'] },
  'list-delete': { mac: ['⌫'], other: ['Backspace'] },
  dismiss: DISMISS_CHORD,
  'dialog-confirm': DIALOG_CONFIRM_CHORD,
  'palette-commands-prefix': { mac: ['>'], other: ['>'] },
} as const satisfies Record<string, ShortcutChord>;

export type ShortcutId = keyof typeof SHORTCUT_REGISTRY;

export const SHORTCUTS: Readonly<Record<ShortcutId, ShortcutChord>> =
  SHORTCUT_REGISTRY;

export function shortcutKeys(
  id: ShortcutId,
  platform: ShortcutHintPlatform = currentShortcutPlatform(),
): readonly string[] {
  return SHORTCUTS[id][platform];
}

export function formatShortcut(
  id: ShortcutId,
  platform: ShortcutHintPlatform = currentShortcutPlatform(),
): string {
  return joinShortcutKeys(shortcutKeys(id, platform), platform);
}

export function pickerKeyHints(
  actionLabel: string,
  platform?: ShortcutHintPlatform,
): readonly KeyHint[] {
  return [
    { shortcut: shortcutKeys('list-move', platform), label: 'move' },
    { shortcut: shortcutKeys('list-open', platform), label: actionLabel },
    { shortcut: shortcutKeys('dismiss', platform), label: 'close' },
  ];
}

export interface ShortcutKeyEvent {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
}

type ShortcutModifier = 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey';

const MODIFIER_KEYS: ReadonlyMap<string, ShortcutModifier> = new Map([
  ['⌘', 'metaKey'],
  ['⌃', 'ctrlKey'],
  ['Ctrl', 'ctrlKey'],
  ['⌥', 'altKey'],
  ['Alt', 'altKey'],
  ['⇧', 'shiftKey'],
  ['Shift', 'shiftKey'],
]);

const ARROW_KEYS: ReadonlyMap<string, string> = new Map([
  ['←', 'ArrowLeft'],
  ['→', 'ArrowRight'],
  ['↑', 'ArrowUp'],
  ['↓', 'ArrowDown'],
  ['↵', 'Enter'],
]);

const SHORTCUT_MODIFIERS: readonly ShortcutModifier[] = [
  'metaKey',
  'ctrlKey',
  'altKey',
  'shiftKey',
];

export function matchesShortcut(
  event: ShortcutKeyEvent,
  id: ShortcutId,
  platform: ShortcutHintPlatform = currentShortcutPlatform(),
): boolean {
  if (event.isComposing === true) return false;
  const modifiers = new Set<ShortcutModifier>();
  let mainKey: string | undefined;
  for (const key of shortcutKeys(id, platform)) {
    const modifier = MODIFIER_KEYS.get(key);
    if (modifier === undefined) mainKey = key;
    else modifiers.add(modifier);
  }
  if (mainKey === undefined) return false;
  if (SHORTCUT_MODIFIERS.some((flag) => event[flag] !== modifiers.has(flag))) {
    return false;
  }
  const expected = ARROW_KEYS.get(mainKey) ?? mainKey;
  if (event.key.toLowerCase() === expected.toLowerCase()) return true;
  return (
    /^[a-z]$/i.test(expected) && event.code === `Key${expected.toUpperCase()}`
  );
}
