export function readAllCookieValues(
  cookieHeader: string | null | undefined,
  name: string,
): string[] {
  const values: string[] = [];
  if (!cookieHeader) return values;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    if (separator > 0 && trimmed.slice(0, separator) === name) {
      values.push(trimmed.slice(separator + 1));
    }
  }
  return values;
}

export function readFirstCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | undefined {
  return readAllCookieValues(cookieHeader, name)[0];
}
