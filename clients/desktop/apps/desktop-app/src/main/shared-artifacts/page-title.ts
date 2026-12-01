/**
 * A page's `<title>` (CAN-8219), read from its HTML source in main, where
 * there is no DOM. This is the title a shared HTML file or site defaults to,
 * so it follows the browser closely enough for that: the first `<title>`
 * outside comments, raw-text elements and SVG or MathML (whose `<title>`
 * names a graphic, not the page).
 *
 * The scan only moves forward, so its cost stays linear in the page, however
 * malformed: it runs in main on a file from the workspace.
 */

/** Elements whose content can hold a `<title>` that isn't the document's. */
const SKIPPED_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'textarea',
  'xmp',
  'noscript',
  'noembed',
  'noframes',
  'iframe',
  'template',
  'svg',
  'math',
]);

/** Tag names this scan needs are short; longer ones are never matched. */
const MAX_TAG_NAME_LENGTH = 16;

const TAG_NAME = /^[a-z][a-z0-9-]*/;

/** The named references a title commonly uses; others stay as written. */
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  middot: '·',
  bull: '•',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeCharacterReferences(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7});?|#[xX]([\da-fA-F]{1,6});?|([a-zA-Z]+);)/g,
    (reference, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED_REFERENCES[name] ?? reference;
      const codePoint = Number.parseInt(
        decimal ?? hex ?? '',
        decimal ? 10 : 16,
      );
      const usable =
        codePoint > 0 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff);
      return usable ? String.fromCodePoint(codePoint) : reference;
    },
  );
}

/** Whether a tag name ends at `index`: end of input, space, `/` or `>`. */
function endsTagName(source: string, index: number): boolean {
  const next = source[index];
  return next === undefined || /[\s/>]/.test(next);
}

/** Where `</name` closes an element opened before `from`, or -1. */
function closingTagIndex(source: string, name: string, from: number): number {
  let index = source.indexOf(`</${name}`, from);
  while (index !== -1 && !endsTagName(source, index + name.length + 2))
    index = source.indexOf(`</${name}`, index + 1);
  return index;
}

/**
 * The document's title: the first `<title>`'s text with character
 * references decoded, whitespace collapsed and trimmed. Undefined when there
 * is none, it is empty, or the source ends before it closes.
 */
export function htmlDocumentTitle(html: string): string | undefined {
  // ASCII-only lowercasing keeps every index aligned with `html`.
  const source = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let position = 0;
  while (position < source.length) {
    const open = source.indexOf('<', position);
    if (open === -1) return undefined;
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open + 4);
      if (end === -1) return undefined;
      position = end + 3;
      continue;
    }
    const name = TAG_NAME.exec(
      source.slice(open + 1, open + 2 + MAX_TAG_NAME_LENGTH),
    )?.[0];
    if (name === undefined || !endsTagName(source, open + 1 + name.length)) {
      position = open + 1;
      continue;
    }
    const tagEnd = source.indexOf('>', open + 1 + name.length);
    if (tagEnd === -1) return undefined;
    if (name === 'title') {
      const close = closingTagIndex(source, 'title', tagEnd + 1);
      if (close === -1) return undefined;
      const title = decodeCharacterReferences(html.slice(tagEnd + 1, close))
        .replace(/\s+/g, ' ')
        .trim();
      return title.length > 0 ? title : undefined;
    }
    if (SKIPPED_ELEMENTS.has(name)) {
      const close = closingTagIndex(source, name, tagEnd + 1);
      if (close === -1) return undefined;
      position = close + name.length + 2;
      continue;
    }
    position = tagEnd + 1;
  }
  return undefined;
}
