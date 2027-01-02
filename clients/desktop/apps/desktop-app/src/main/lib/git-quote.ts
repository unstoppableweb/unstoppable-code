export const LEGACY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const C_ESCAPES: Readonly<Record<number, string>> = {
  0x07: '\\a',
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0b: '\\v',
  0x0c: '\\f',
  0x0d: '\\r',
  0x22: '\\"',
  0x5c: '\\\\',
};

const octal = (byte: number): string =>
  `\\${byte.toString(8).padStart(3, '0')}`;

export function quoteGitPath(path: string, quotePath = false): string {
  let quoted = '';
  let needsQuotes = false;
  for (const character of path) {
    const unit = character.charCodeAt(0);
    const escape = C_ESCAPES[unit];
    if (escape !== undefined) {
      quoted += escape;
      needsQuotes = true;
    } else if (unit < 0x20 || unit === 0x7f) {
      quoted += octal(unit);
      needsQuotes = true;
    } else if (quotePath && unit >= 0x80) {
      for (const byte of Buffer.from(character, 'utf8')) quoted += octal(byte);
      needsQuotes = true;
    } else quoted += character;
  }
  return needsQuotes ? `"${quoted}"` : path;
}
