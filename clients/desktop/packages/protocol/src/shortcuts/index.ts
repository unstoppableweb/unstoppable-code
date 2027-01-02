export type ShortcutPlatform = 'darwin' | 'win32' | 'linux';

export function toShortcutPlatform(platform: string): ShortcutPlatform {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

export const GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR =
  'CommandOrControl+Shift+O';

export type AcceleratorModifier =
  | 'CommandOrControl'
  | 'Command'
  | 'Control'
  | 'Alt'
  | 'Shift'
  | 'Super';

const MODIFIER_ORDER: readonly AcceleratorModifier[] = [
  'CommandOrControl',
  'Command',
  'Control',
  'Alt',
  'Shift',
  'Super',
];

const MODIFIER_ALIASES: Readonly<Record<string, AcceleratorModifier>> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
};

const NAMED_KEYS: Readonly<Record<string, string>> = {
  space: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  return: 'Return',
  enter: 'Return',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  escape: 'Escape',
  esc: 'Escape',
};

const PUNCTUATION_KEYS: ReadonlySet<string> = new Set([
  '`',
  '-',
  '=',
  '[',
  ']',
  '\\',
  ';',
  "'",
  ',',
  '.',
  '/',
]);

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Enter: 'Return',
  NumpadEnter: 'Return',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Escape: 'Escape',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
};

export interface ParsedAccelerator {
  modifiers: readonly AcceleratorModifier[];
  key: string;
}

function normalizeKeyToken(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  if (/^[a-z]$/i.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9]$/.test(trimmed)) return trimmed;
  if (PUNCTUATION_KEYS.has(trimmed)) return trimmed;
  const functionKey = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(trimmed);
  if (functionKey) return `F${functionKey[1]}`;
  return NAMED_KEYS[trimmed.toLowerCase()] ?? null;
}

export function parseAccelerator(value: unknown): ParsedAccelerator | null {
  if (typeof value !== 'string') return null;
  const tokens = value.split('+').map((token) => token.trim());
  if (tokens.length === 0 || tokens.some((token) => token.length === 0)) {
    return null;
  }
  const keyToken = tokens[tokens.length - 1];
  if (keyToken === undefined) return null;
  const key = normalizeKeyToken(keyToken);
  if (key === null) return null;
  const modifiers = new Set<AcceleratorModifier>();
  for (const token of tokens.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[token.toLowerCase()];
    if (modifier === undefined || modifiers.has(modifier)) return null;
    modifiers.add(modifier);
  }
  return {
    modifiers: MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)),
    key,
  };
}

export function formatAccelerator(parsed: ParsedAccelerator): string {
  return [...parsed.modifiers, parsed.key].join('+');
}

export function normalizeAccelerator(value: unknown): string | null {
  const parsed = parseAccelerator(value);
  return parsed === null ? null : formatAccelerator(parsed);
}

export interface AcceleratorKeyboardEventLike {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

function keyFromEventCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1] ?? null;
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1] ?? null;
  const functionKey = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
  if (functionKey) return `F${functionKey[1]}`;
  return CODE_TO_KEY[code] ?? null;
}

export function acceleratorFromKeyboardEvent(
  event: AcceleratorKeyboardEventLike,
  platform: ShortcutPlatform,
): string | null {
  const key = keyFromEventCode(event.code);
  if (key === null) return null;
  const modifiers = new Set<AcceleratorModifier>();
  if (platform === 'darwin') {
    if (event.metaKey) modifiers.add('CommandOrControl');
    if (event.ctrlKey) modifiers.add('Control');
  } else {
    if (event.ctrlKey) modifiers.add('CommandOrControl');
    if (event.metaKey) modifiers.add('Super');
  }
  if (event.altKey) modifiers.add('Alt');
  if (event.shiftKey) modifiers.add('Shift');
  return formatAccelerator({
    modifiers: MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)),
    key,
  });
}

type ResolvedModifier = 'Command' | 'Control' | 'Alt' | 'Shift' | 'Super';

function resolveModifiers(
  modifiers: readonly AcceleratorModifier[],
  platform: ShortcutPlatform,
): Set<ResolvedModifier> {
  const resolved = new Set<ResolvedModifier>();
  for (const modifier of modifiers) {
    if (modifier === 'CommandOrControl') {
      resolved.add(platform === 'darwin' ? 'Command' : 'Control');
    } else if (modifier === 'Super' && platform === 'darwin') {
      resolved.add('Command');
    } else {
      resolved.add(modifier);
    }
  }
  return resolved;
}

const MAC_GLYPHS: Readonly<Record<ResolvedModifier, string>> = {
  Control: '⌃',
  Command: '⌘',
  Alt: '⌥',
  Shift: '⇧',
  Super: '⌘',
};

const OTHER_LABELS: Readonly<Record<ResolvedModifier, string>> = {
  Control: 'Ctrl',
  Super: 'Win',
  Alt: 'Alt',
  Shift: 'Shift',
  Command: 'Cmd',
};

const MAC_DISPLAY_ORDER: readonly ResolvedModifier[] = [
  'Control',
  'Command',
  'Super',
  'Alt',
  'Shift',
];
const OTHER_DISPLAY_ORDER: readonly ResolvedModifier[] = [
  'Control',
  'Super',
  'Alt',
  'Shift',
  'Command',
];

const MAC_KEY_LABELS: Readonly<Record<string, string>> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Return: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Escape: '⎋',
  Tab: '⇥',
};

const OTHER_KEY_LABELS: Readonly<Record<string, string>> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Return: 'Enter',
  Delete: 'Del',
  Escape: 'Esc',
};

export function formatAcceleratorForDisplay(
  accelerator: string,
  platform: ShortcutPlatform,
): string {
  const parsed = parseAccelerator(accelerator);
  if (parsed === null) return accelerator;
  const resolved = resolveModifiers(parsed.modifiers, platform);
  if (platform === 'darwin') {
    const glyphs = Array.from(
      new Set(
        MAC_DISPLAY_ORDER.filter((modifier) => resolved.has(modifier)).map(
          (modifier) => MAC_GLYPHS[modifier],
        ),
      ),
    );
    const keyLabel = MAC_KEY_LABELS[parsed.key] ?? parsed.key;
    const parts = [...glyphs, keyLabel];
    return keyLabel.length > 1 ? parts.join(' ') : parts.join('');
  }
  const labels = OTHER_DISPLAY_ORDER.filter((modifier) =>
    resolved.has(modifier),
  ).map((modifier) => OTHER_LABELS[modifier]);
  return [...labels, OTHER_KEY_LABELS[parsed.key] ?? parsed.key].join(' ');
}

export type GlobalShortcutValidationFailure =
  | 'invalid'
  | 'needs-modifier'
  | 'reserved';

export type GlobalShortcutValidation =
  | { ok: true; accelerator: string }
  | { ok: false; reason: GlobalShortcutValidationFailure };

const RESERVED_BY_PLATFORM: Readonly<
  Record<ShortcutPlatform, readonly string[]>
> = {
  darwin: [
    'CommandOrControl+Space',
    'CommandOrControl+Alt+Space',
    'CommandOrControl+Tab',
    'CommandOrControl+Shift+Tab',
    'CommandOrControl+Q',
    'CommandOrControl+Shift+Q',
    'CommandOrControl+Control+Q',
    'CommandOrControl+H',
    'CommandOrControl+Alt+H',
    'CommandOrControl+M',
    'CommandOrControl+Shift+3',
    'CommandOrControl+Shift+4',
    'CommandOrControl+Shift+5',
    'CommandOrControl+Alt+Escape',
    'CommandOrControl+Control+F',
    'Control+Up',
    'Control+Down',
    'Control+Left',
    'Control+Right',
    'CommandOrControl+,',
    'Control+A',
    'Control+B',
    'Control+C',
    'Control+D',
    'Control+E',
    'Control+F',
    'Control+H',
    'Control+K',
    'Control+L',
    'Control+N',
    'Control+O',
    'Control+P',
    'Control+T',
    'Control+U',
    'Control+V',
    'Control+W',
    'Control+Y',
    'Control+Z',
    'Control+Space',
  ],
  win32: [
    'Control+Alt+Delete',
    'Control+Shift+Escape',
    'Control+Escape',
    'Alt+Tab',
    'Alt+Shift+Tab',
    'Alt+Escape',
    'Alt+F4',
    'Alt+Space',
    'Super+L',
    'Super+D',
    'Super+Tab',
    'Super+A',
    'Super+E',
    'Super+G',
    'Super+I',
    'Super+P',
    'Super+R',
    'Super+S',
    'Super+X',
  ],
  linux: [
    'Control+Alt+Delete',
    'Control+Alt+Backspace',
    'Alt+Tab',
    'Alt+Shift+Tab',
    'Alt+F4',
    'Super+L',
  ],
};

const RESERVED_EVERYWHERE: readonly string[] = [
  'CommandOrControl+A',
  'CommandOrControl+C',
  'CommandOrControl+V',
  'CommandOrControl+X',
  'CommandOrControl+Z',
  'CommandOrControl+Shift+Z',
  'CommandOrControl+Y',
  'CommandOrControl+S',
  'CommandOrControl+F',
  'CommandOrControl+W',
  'CommandOrControl+P',
  'CommandOrControl+N',
  'CommandOrControl+T',
];

function modifierSignature(
  parsed: ParsedAccelerator,
  platform: ShortcutPlatform,
): string {
  const resolved = resolveModifiers(parsed.modifiers, platform);
  return `${Array.from(resolved).sort().join('+')}|${parsed.key}`;
}

function isReserved(
  parsed: ParsedAccelerator,
  platform: ShortcutPlatform,
): boolean {
  const signature = modifierSignature(parsed, platform);
  return [...RESERVED_EVERYWHERE, ...RESERVED_BY_PLATFORM[platform]].some(
    (reserved) => {
      const reservedParsed = parseAccelerator(reserved);
      return (
        reservedParsed !== null &&
        modifierSignature(reservedParsed, platform) === signature
      );
    },
  );
}

type ParsedGlobalShortcut = NonNullable<ReturnType<typeof parseAccelerator>>;

function collapseRedundantModifiers(
  parsed: ParsedGlobalShortcut,
  platform: ShortcutPlatform,
): ParsedGlobalShortcut {
  if (!parsed.modifiers.includes('CommandOrControl')) return parsed;
  const redundant: readonly string[] =
    platform === 'darwin' ? ['Command', 'Super'] : ['Control'];
  const modifiers = parsed.modifiers.filter(
    (modifier) => !redundant.includes(modifier),
  );
  return modifiers.length === parsed.modifiers.length
    ? parsed
    : { ...parsed, modifiers };
}

export function validateGlobalShortcut(
  accelerator: unknown,
  platform: ShortcutPlatform,
): GlobalShortcutValidation {
  const raw = parseAccelerator(accelerator);
  if (raw === null) return { ok: false, reason: 'invalid' };
  if (platform !== 'darwin' && raw.modifiers.includes('Command')) {
    return { ok: false, reason: 'invalid' };
  }
  const parsed = collapseRedundantModifiers(raw, platform);
  const hasStrongModifier = parsed.modifiers.some(
    (modifier) =>
      modifier !== 'Shift' && !(platform === 'darwin' && modifier === 'Alt'),
  );
  if (!hasStrongModifier) {
    return { ok: false, reason: 'needs-modifier' };
  }
  if (isReserved(parsed, platform)) return { ok: false, reason: 'reserved' };
  return { ok: true, accelerator: formatAccelerator(parsed) };
}

export function acceleratorSignature(
  accelerator: string,
  platform: ShortcutPlatform,
): string | null {
  const parsed = parseAccelerator(accelerator);
  if (parsed === null) return null;
  const resolved = new Set<string>();
  for (const modifier of parsed.modifiers) {
    if (modifier === 'CommandOrControl')
      resolved.add(platform === 'darwin' ? 'Command' : 'Control');
    else if (modifier === 'Super' && platform === 'darwin')
      resolved.add('Command');
    else resolved.add(modifier);
  }
  return `${Array.from(resolved).sort().join('+')}|${parsed.key}`;
}
