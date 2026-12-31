export type ScriptTerminalShell =
  | 'sh'
  | 'bash'
  | 'zsh'
  | 'fish'
  | 'powershell'
  | 'cmd';
/** Control characters (C0, DEL, C1) cannot be safely rendered for terminal input. */
function hasUnsafeControlChar(word: string): boolean {
  for (let i = 0; i < word.length; i += 1) {
    const code = word.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
/**
 * PowerShell treats Unicode typographic quotes as string delimiters alongside
 * ASCII apostrophes/quotes. Reject them so repository-controlled names cannot
 * break out of a single-quoted argument.
 */
const POWERSHELL_TYPOGRAPHIC_QUOTES = /[\u2018-\u201F\u2032\u2033]/;

/** Render arguments for the actual terminal shell; cmd cannot safely represent arbitrary tokens. */
export function renderScriptCommand(
  words: string[],
  shell: ScriptTerminalShell,
): string | null {
  if (words.some((word) => hasUnsafeControlChar(word))) return null;
  if (
    shell === 'powershell' &&
    words.some((word) => POWERSHELL_TYPOGRAPHIC_QUOTES.test(word))
  )
    return null;
  if (shell === 'cmd') {
    if (words.some((word) => !/^[A-Za-z0-9_./:@=-]+$/.test(word))) return null;
    return words.join(' ');
  }
  const rendered = words
    .map((word, index) => {
      if (index === 0 && /^[A-Za-z0-9_-]+$/.test(word)) return word;
      if (shell === 'powershell') return `'${word.replace(/'/g, "''")}'`;
      if (shell === 'fish')
        return `'${word.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
      return `'${word.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
  return shell === 'powershell' &&
    words[0] &&
    !/^[A-Za-z0-9_-]+$/.test(words[0])
    ? `& ${rendered}`
    : rendered;
}
