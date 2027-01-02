export const TERMINAL_BROWSER_MAX_IN_APP_URL_LENGTH = 2048;

export function parseTerminalBrowserUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    ? parsed.href
    : null;
}
