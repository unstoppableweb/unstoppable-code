const DIAGNOSTIC_MAX_LENGTH = 2_000;

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // Credentials in a URL's userinfo (`scheme://user:token@host`).
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@'],
  // GitHub tokens.
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[redacted]'],
  // Authorization headers and bearer tokens.
  [
    /\b(authorization|proxy-authorization)\s*:\s*\S+(?:[ \t]+\S+)?/gi,
    '$1: [redacted]',
  ],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  // `token=…`, `password: …` and their kin.
  [
    /\b(token|password|passwd|secret|api[_-]?key|access[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"']+/gi,
    '$1$2[redacted]',
  ],
  // AWS access key ids.
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
];

/** ANSI escape sequences (CSI and OSC). */
const ANSI_SEQUENCE =
  /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

function isKeptCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return (
    character === '\n' ||
    character === '\t' ||
    !(code < 0x20 || (code >= 0x7f && code <= 0x9f))
  );
}

/**
 * Setup output as a worktree may keep and show it: escape sequences and
 * control characters removed, credentials redacted, the tail kept.
 */
export function sanitizeDiagnostic(raw: string | null): string | null {
  return sanitizedOutput(raw, DIAGNOSTIC_MAX_LENGTH);
}

/** The setup output kept: a longer one keeps its tail behind an ellipsis. */
export const SETUP_OUTPUT_MAX_LENGTH = 128_000;

/** The Scripts log viewer retains a bounded log, beyond the notice tail. */
export function sanitizeSetupOutput(raw: string | null): string | null {
  return sanitizedOutput(raw, SETUP_OUTPUT_MAX_LENGTH);
}

function sanitizedOutput(raw: string | null, maxLength: number): string | null {
  if (raw === null) return null;
  let text = [...raw.replace(ANSI_SEQUENCE, '')]
    .filter(isKeptCharacter)
    .join('');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.trim();
  if (text.length > maxLength) {
    text = `…${text.slice(-maxLength)}`;
  }
  return text.length === 0 ? null : text;
}
