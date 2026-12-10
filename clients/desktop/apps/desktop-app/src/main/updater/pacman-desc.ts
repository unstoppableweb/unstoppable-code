/** Parse pacman desc sections without accepting ambiguous headers or values. */
export function parsePacmanDescStrict(
  text: string,
): Map<string, string[]> | null {
  if (new TextEncoder().encode(text).byteLength > 64 * 1024) return null;
  const sections = new Map<string, string[]>();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let current: string | null = null;
  let needBlank = false;
  for (const line of lines) {
    if (line === '') {
      current = null;
      needBlank = false;
      continue;
    }
    if (line.includes('\r') || line.includes('\0')) return null;
    if (/^%[A-Z][A-Z0-9_]*%$/.test(line)) {
      if (needBlank || sections.has(line)) return null;
      sections.set(line, []);
      current = line;
      needBlank = true;
      continue;
    }
    if (current === null || line.startsWith('%')) return null;
    sections.get(current)?.push(line);
  }
  return sections;
}
