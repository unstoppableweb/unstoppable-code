const MEMORY_CITATION_TAG_SOURCE = String.raw`</?memory_citation\b[^>]*>`;

export function memoryCitationFiles(text: string): string[] {
  const files = new Set<string>();
  const bounded = text.slice(0, text.lastIndexOf('>') + 1);
  for (const tag of bounded.matchAll(/<memory_citation\b[^>]*>/gi)) {
    const attribute = /\bfiles\s*=\s*["']([^"']*)["']/i.exec(tag[0]);
    for (const value of (attribute?.[1] ?? '').split(/[,，]/)) {
      const file = value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (/^(?:MEMORY\.md|topics\/[^/]+\.md|inbox\/[^/]+\.md)$/i.test(file)) {
        files.add(file);
      }
    }
  }
  return [...files];
}

export interface StripMemoryCitationTagsOptions {
  trimEnd?: boolean;
}

export function stripMemoryCitationTags(
  text: string,
  options: StripMemoryCitationTagsOptions = {},
): string {
  if (!/<\/?memory_citation/i.test(text)) {
    return text;
  }
  const stripped = text.replace(
    new RegExp(MEMORY_CITATION_TAG_SOURCE, 'gi'),
    '',
  );
  if (stripped === text) return text;
  return options.trimEnd === false ? stripped : stripped.trimEnd();
}
