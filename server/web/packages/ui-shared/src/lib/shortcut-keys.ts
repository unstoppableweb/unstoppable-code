const PLUS_SEPARATED_CHORD = /^[^+\s]+(?:\+[^+\s]+)+$/u;

const GLYPH_RUN_TOKEN = /[A-Za-z0-9]{2,}|./gu;

export function splitShortcutKeys(shortcut: string): string[] {
  const trimmed = shortcut.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (/\s/u.test(trimmed)) {
    return trimmed.split(/\s+/u);
  }
  if (PLUS_SEPARATED_CHORD.test(trimmed)) {
    return trimmed.split('+');
  }
  return trimmed.match(GLYPH_RUN_TOKEN) ?? [];
}

export const SHORTCUT_MODIFIER_GLYPHS: ReadonlySet<string> = new Set([
  '⌘',
  '⇧',
  '⌥',
  '⌃',
]);

const SHORTCUT_DESCENDING_GLYPHS: ReadonlySet<string> = new Set([
  '@',
  '/',
  '\\',
  '|',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ';',
  '_',
]);

export function shortcutGlyphSitsLow(key: string): boolean {
  return SHORTCUT_DESCENDING_GLYPHS.has(key);
}
