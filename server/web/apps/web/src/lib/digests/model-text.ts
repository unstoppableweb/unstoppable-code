import { GITHUB_PR_URL_PATTERN } from '@canopy/protocol/settings/digest-report';

export { GITHUB_PR_URL_PATTERN };

const FACT_REF_PATTERN = /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#(\d+)$/;

const FENCED_CODE_BLOCK = /(```[\s\S]*?```)/;

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\([^)]*\)/g;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const MARKDOWN_REFERENCE_LINK = /!?\[([^\]]*)\]\[[^\]]*\]/g;
const MARKDOWN_REFERENCE_DEFINITION = /^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm;
const MARKDOWN_AUTOLINK = /<(https?:\/\/[^>\s]+)>/gi;
const BARE_URL = /`[^`]*`|((?:https?:)?\/\/[^\s<>()[\]`]+)/gi;
const MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH = 64 * 1024;
const MAX_STRIP_PASSES = 64;
const MARKDOWN_NAVIGATION_PUNCTUATION = /[!()[\]<>]/g;

function clampUntrustedProseSegment(segment: string): string {
  if (segment.length <= MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH) return segment;
  let truncated = segment.slice(0, MAX_UNTRUSTED_PROSE_SEGMENT_LENGTH - 1);
  const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}…`;
}

function stripOnce(segment: string): string {
  return segment
    .replace(MARKDOWN_IMAGE, '$1')
    .replace(MARKDOWN_LINK, '$1')
    .replace(MARKDOWN_REFERENCE_LINK, '$1')
    .replace(MARKDOWN_REFERENCE_DEFINITION, '')
    .replace(MARKDOWN_AUTOLINK, '$1');
}

function stripSegment(segment: string): string {
  let current = clampUntrustedProseSegment(segment);
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const next = stripOnce(current);
    if (next === current) {
      return current.replace(BARE_URL, (match, bare: string | undefined) =>
        bare === undefined ? match : `\`${bare}\``,
      );
    }
    current = next;
  }
  current = current.replace(MARKDOWN_NAVIGATION_PUNCTUATION, '');
  return current.replace(BARE_URL, (match, bare: string | undefined) =>
    bare === undefined ? match : `\`${bare}\``,
  );
}

export function stripModelAuthoredLinks(markdown: string): string {
  return markdown
    .split(FENCED_CODE_BLOCK)
    .map((segment, index) =>
      index % 2 === 1 ? segment : stripSegment(segment),
    )
    .join('');
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function sanitizeModelText(value: string): string {
  return oneLine(stripSegment(value));
}

export function renderFactAnchor(
  ref: string | null,
  url: string | null,
): string {
  if (ref === null || url === null) return '';
  const refMatch = FACT_REF_PATTERN.exec(ref);
  const urlMatch = GITHUB_PR_URL_PATTERN.exec(url);
  if (refMatch === null || urlMatch === null) return '';
  const [, refOwner, refRepo, refNumber] = refMatch;
  const [, urlOwner, urlRepo, urlNumber] = urlMatch;
  if (refNumber !== urlNumber || refRepo !== urlRepo) return '';
  if (refOwner !== undefined && refOwner !== urlOwner) return '';
  return `[${ref}](${url})`;
}
