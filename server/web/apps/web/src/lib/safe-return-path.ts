const PARSE_BASE = 'https://return.invalid';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export function isSafeReturnPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (value.includes('\\')) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  let parsed: URL;
  try {
    decodeURIComponent(value);
    parsed = new URL(value, PARSE_BASE);
  } catch {
    return false;
  }
  if (parsed.origin !== PARSE_BASE) return false;
  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (normalized.startsWith('//')) return false;
  return new URL(normalized, PARSE_BASE).origin === PARSE_BASE;
}

export function safeReturnPath(
  value: string | null | undefined,
  fallback: string,
): string {
  return isSafeReturnPath(value) ? value : fallback;
}
