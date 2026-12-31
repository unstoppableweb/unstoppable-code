import * as yaml from 'js-yaml';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

function isFrontmatterRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

export function parseFrontmatter<T = Record<string, unknown>>(
  content: string,
): T | null {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return null;
  try {
    return yaml.load(match[1]) as T;
  } catch {
    return null;
  }
}

export function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = raw.match(FRONTMATTER_RE);
  let frontmatter: Record<string, unknown> = {};
  let body = raw;

  if (match) {
    try {
      const parsed = yaml.load(match[1]);
      frontmatter = isFrontmatterRecord(parsed) ? parsed : {};
    } catch {}
    body = raw.slice(match[0].length).replace(/^\r?\n/, '');
  }

  return { frontmatter, body };
}

export function parseCatalogFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = FRONTMATTER_RE.exec(raw);
  const source = match?.[1];
  if (source === undefined || !match) return { frontmatter: {}, body: raw };
  let frontmatter: Record<string, unknown> = {};
  if (source.length <= 32 * 1024) {
    if (!(source.includes('&') && source.includes('*'))) {
      try {
        let depth = 0;
        const parsed: unknown = yaml.load(source, {
          schema: yaml.CORE_SCHEMA,
          listener(event): void {
            depth += event === 'open' ? 1 : -1;
            if (depth > 32)
              throw new Error('Front matter nesting limit exceeded.');
          },
        });
        if (isFrontmatterRecord(parsed)) frontmatter = parsed;
      } catch {}
    }
  }
  return {
    frontmatter,
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}

export function readCatalogScannerFrontmatter(
  prefix: string,
  whole: boolean,
): Record<string, unknown> | undefined {
  const source = FRONTMATTER_RE.exec(prefix)?.[1];
  if (source === undefined) return whole ? {} : undefined;
  if (source.includes('&') && source.includes('*')) return undefined;
  let tooDeep = false;
  try {
    let depth = 0;
    const parsed: unknown = yaml.load(source, {
      listener(event): void {
        depth += event === 'open' ? 1 : -1;
        if (depth > 32) {
          tooDeep = true;
          throw new Error('Front matter nesting limit exceeded.');
        }
      },
    });
    return isFrontmatterRecord(parsed) ? parsed : {};
  } catch {
    return tooDeep ? undefined : {};
  }
}
