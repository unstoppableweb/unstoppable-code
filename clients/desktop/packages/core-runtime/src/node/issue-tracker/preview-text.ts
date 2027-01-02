const MAX_DESCRIPTION_SOURCE = 4_000;
const MAX_DESCRIPTION_EXCERPT = 280;
const MAX_FIELD = 200;

export function boundedText(value: unknown, max = MAX_FIELD): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const codePoints = Array.from(text);
  return codePoints.length > max
    ? `${codePoints
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

export function descriptionExcerpt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return boundedText(
    value
      .slice(0, MAX_DESCRIPTION_SOURCE)
      .replace(/!\[(?:\\.|[^\]\\])*\]\((?:<[^>]*>|[^)]*)\)/g, ' ')
      .replace(
        /\[((?:\\.|[^\]\\])*)\]\((?:<[^>]*>|[^)]*)\)/g,
        (_link, label: string) => label.replace(/\\([[\]\\])/g, '$1'),
      )
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*_~#>|]/g, ''),
    MAX_DESCRIPTION_EXCERPT,
  );
}
