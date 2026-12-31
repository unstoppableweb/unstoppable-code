const DIAGNOSTIC_MAX_LENGTH = 2_000;

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@'],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[redacted]'],
  [
    /\b(authorization|proxy-authorization)\s*:\s*\S+(?:[ \t]+\S+)?/gi,
    '$1: [redacted]',
  ],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [
    /\b(token|password|passwd|secret|api[_-]?key|access[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"']+/gi,
    '$1$2[redacted]',
  ],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
];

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

export function sanitizeDiagnostic(raw: string | null): string | null {
  return sanitizedOutput(raw, DIAGNOSTIC_MAX_LENGTH);
}

export const SETUP_OUTPUT_MAX_LENGTH = 128_000;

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
