const FRONTMATTER_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?=\r?\n|$)/;

export interface MarkdownFrontmatterSplit {
  readonly frontmatter: string | null;
  readonly body: string;
}

export function splitMarkdownFrontmatter(
  raw: string,
): MarkdownFrontmatterSplit {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return { frontmatter: null, body: raw };
  return {
    frontmatter: match[1] ?? '',
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}
