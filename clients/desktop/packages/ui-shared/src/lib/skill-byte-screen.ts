import { compiler, RuleType } from 'markdown-to-jsx';
import { decodeEntity } from 'markdown-to-jsx/entities';
import type { ReactNode } from 'react';
import { prepareMarkdownMath } from '../components/markdown-math';
import { splitMarkdownFrontmatter } from './markdown-frontmatter-split';
import { MARKDOWN_PARSE_FLAGS } from './markdown-parse-flags';

export type SharedSkillByteScreen =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'denied' };

const SCREEN_OK: SharedSkillByteScreen = Object.freeze({ ok: true });
const SCREEN_DENIED: SharedSkillByteScreen = Object.freeze({
  ok: false,
  reason: 'denied',
});

/** Query keys that make a link a signed, credential-bearing URL (lowercase). */
const SIGNING_QUERY_KEYS: ReadonlySet<string> = new Set([
  'x-amz-signature',
  'x-amz-credential',
  'x-goog-signature',
  'x-goog-credential',
  'sig',
  'signature',
  'key-pair-id',
]);

/** Raw HTML attributes that hold a URL, by name with non-letters removed. */
const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'href',
  'src',
  'srcset',
  'imagesrcset',
  'poster',
  'action',
  'formaction',
  'cite',
  'data',
  'background',
  'ping',
  'longdesc',
  'xlinkhref',
]);

/**
 * Relative destinations resolve against both, as pages would. A page served
 * over https reads `https:/u:p@h` as a path on itself and `\\u:p@h` as a
 * host; a page on any other scheme reads the first as a host with userinfo.
 */
const RESOLVE_BASES = [
  'https://skill-screen.invalid/',
  'skill-screen://skill-screen.invalid/',
] as const;

// Numeric references and `&amp` decode without their `;` too, as a browser
// may decode them in an attribute; other named ones need it.
const CHARACTER_REFERENCE =
  /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z][A-Za-z0-9]*);|(amp|AMP))/g;
const ASCII_PERCENT_ESCAPE = /%([0-7][0-9a-fA-F])/g;
const AUTHORITY_START = /^\s*(?:[A-Za-z][A-Za-z0-9+.-]*:)?[\\/]*/;
const PERCENT_DECODE_PASSES = 3;

function codePointText(value: number): string {
  return Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 0x10ffff &&
    (value < 0xd800 || value > 0xdfff)
    ? String.fromCodePoint(value)
    : '�';
}

/** Decodes HTML character references (`&#64;`, `&#x40;`, `&amp;`) once. */
function decodeCharacterReferences(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(
    CHARACTER_REFERENCE,
    (whole, hex?: string, decimal?: string, name?: string, amp?: string) => {
      if (amp !== undefined) return '&';
      if (hex !== undefined) return codePointText(Number.parseInt(hex, 16));
      if (decimal !== undefined)
        return codePointText(Number.parseInt(decimal, 10));
      return (name !== undefined ? decodeEntity(name) : undefined) ?? whole;
    },
  );
}

/**
 * True when a query key names a signing parameter once percent-decoded (up to
 * three times, so `%2573ig` counts as `sig`) and lowercased. Only ASCII
 * escapes decode: every signing key is ASCII, and a malformed escape elsewhere
 * in the key can't hide one.
 */
function isSigningQueryKey(rawKey: string): boolean {
  let key = rawKey.replaceAll('+', ' ');
  for (let pass = 0; pass <= PERCENT_DECODE_PASSES; pass += 1) {
    if (SIGNING_QUERY_KEYS.has(key.toLowerCase())) return true;
    const decoded = key.replace(ASCII_PERCENT_ESCAPE, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === key) return false;
    key = decoded;
  }
  return false;
}

/** `search` starts with `?`; both `&` and `;` separate parameters. */
function hasSigningQueryKey(search: string): boolean {
  for (const parameter of search.slice(1).split(/[&;]/)) {
    const equals = parameter.indexOf('=');
    if (
      isSigningQueryKey(equals === -1 ? parameter : parameter.slice(0, equals))
    )
      return true;
  }
  return false;
}

/**
 * Fallback for a destination the WHATWG parser refuses (a bad port or host,
 * say): a browser can't follow it, but its text still reaches the reader, so
 * the authority it would have had and its query are read directly.
 */
function unparsedDestinationIsUnsafe(destination: string): boolean {
  const text = destination.replace(/[\t\n\r]/g, '');
  const rest = text.slice(AUTHORITY_START.exec(text)?.[0].length ?? 0);
  const authority = rest.split(/[\\/?#]/, 1)[0] ?? '';
  if (authority.includes('@') || /%40/i.test(authority)) return true;
  const query = text.indexOf('?');
  if (query === -1) return false;
  const fragment = text.indexOf('#', query);
  return hasSigningQueryKey(
    fragment === -1 ? text.slice(query) : text.slice(query, fragment),
  );
}

function destinationIsUnsafe(destination: string): boolean {
  for (const base of RESOLVE_BASES) {
    let url: URL;
    try {
      url = new URL(destination, base);
    } catch {
      if (unparsedDestinationIsUnsafe(destination)) return true;
      continue;
    }
    if (url.username !== '' || url.password !== '') return true;
    if (url.search.length > 1 && hasSigningQueryKey(url.search)) return true;
  }
  return false;
}

interface ScreenState {
  /** Destinations already checked: a reference used many times costs once. */
  readonly checked: Set<string>;
  /** Reference collections already checked; each footnote revisits one. */
  readonly refs: WeakSet<object>;
}

/** Checks the destination as written and with character references decoded. */
function targetIsUnsafe(target: string, state: ScreenState): boolean {
  if (state.checked.has(target)) return false;
  state.checked.add(target);
  if (destinationIsUnsafe(target)) return true;
  const decoded = decodeCharacterReferences(target);
  return decoded !== target && destinationIsUnsafe(decoded);
}

function isHtmlSpace(character: string): boolean {
  return ' \t\n\f\r'.includes(character);
}

/** The candidate URLs of a `srcset`, split as HTML splits them. */
function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  let index = 0;
  while (index < value.length) {
    while (
      index < value.length &&
      (isHtmlSpace(value[index] ?? '') || value[index] === ',')
    ) {
      index += 1;
    }
    const start = index;
    while (index < value.length && !isHtmlSpace(value[index] ?? '')) index += 1;
    let end = index;
    if (value[end - 1] === ',') {
      while (end > start && value[end - 1] === ',') end -= 1;
    } else {
      // Descriptors run to the next comma outside parentheses.
      let inParentheses = false;
      for (; index < value.length; index += 1) {
        const character = value[index];
        if (character === '(') inParentheses = true;
        else if (character === ')') inParentheses = false;
        else if (character === ',' && !inParentheses) break;
      }
    }
    if (end > start) urls.push(value.slice(start, end));
  }
  return urls;
}

function attributeIsUnsafe(
  name: string,
  value: unknown,
  state: ScreenState,
): boolean {
  if (typeof value !== 'string') return false;
  const key = name.toLowerCase().replace(/[^a-z]/g, '');
  if (!URL_ATTRIBUTES.has(key)) return false;
  if (targetIsUnsafe(value, state)) return true;
  if (!key.endsWith('srcset')) return false;
  return [value, decodeCharacterReferences(value)].some((text) =>
    srcsetUrls(text).some((url) => targetIsUnsafe(url, state)),
  );
}

/** Attributes in HTML the compiler passes through as a string (`<pre>`). */
const HTML_ATTRIBUTE =
  /(?<=^|[\s/"'])([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/g;

function htmlIsUnsafe(html: string, state: ScreenState): boolean {
  for (const match of html.matchAll(HTML_ATTRIBUTE)) {
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (attributeIsUnsafe(match[1] ?? '', value, state)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function propsAreUnsafe(props: unknown, state: ScreenState): boolean {
  if (!isRecord(props)) return false;
  return Object.entries(props).some(([name, value]) =>
    name === 'dangerouslySetInnerHTML'
      ? isRecord(value) &&
        typeof value.__html === 'string' &&
        htmlIsUnsafe(value.__html, state)
      : attributeIsUnsafe(name, value, state),
  );
}

/**
 * Every reference definition, used or not, and every footnote body, which a
 * `[text][^note]` link uses as its destination.
 */
function refsAreUnsafe(
  refs: Readonly<Record<string, { readonly target: string }>>,
  state: ScreenState,
): boolean {
  if (state.refs.has(refs)) return false;
  state.refs.add(refs);
  return Object.values(refs).some(
    (ref) =>
      typeof ref.target === 'string' && targetIsUnsafe(ref.target, state),
  );
}

/**
 * markdown-to-jsx sets a destination its sanitizer refuses to null, and its
 * default sanitizer refuses more than the renderer's: a `javascript:` anywhere
 * in an https URL, say, which the renderer keeps as the link. The screen keeps
 * every destination instead. Each renderer sanitizer (the shared one and its
 * local-link and `attachment:` wrappers) only removes destinations, so the
 * screen checks everything any of them draws.
 */
function keepEveryDestination(value: string): string {
  return value;
}

/** Thrown out of the compiler at the first unsafe destination. */
class UnsafeDestination extends Error {}

/**
 * Renders the text with markdown-to-jsx's own compiler, as the renderer does
 * (its input handling, footnotes and reference scope included), with an
 * element factory that only reads each element's attributes.
 */
function screenRendering(
  markdown: string,
  disableParsingRawHTML: boolean,
  state: ScreenState,
): void {
  // The rendering itself is discarded; ReactNode's type includes a promise.
  void compiler(markdown, {
    ...MARKDOWN_PARSE_FLAGS,
    disableParsingRawHTML,
    sanitizer: keepEveryDestination,
    wrapper: null,
    createElement(_tag: unknown, props: unknown): null {
      if (propsAreUnsafe(props, state)) throw new UnsafeDestination();
      return null;
    },
    renderRule(next, node): ReactNode {
      if (
        node.type === RuleType.refCollection &&
        refsAreUnsafe(node.refs, state)
      ) {
        throw new UnsafeDestination();
      }
      return next();
    },
  });
}

/**
 * The texts the renderer may compile from one: the text itself and, after
 * the renderer's math preparation, with single-dollar math on and off.
 */
function renderedTexts(markdown: string): Set<string> {
  return new Set([
    markdown,
    prepareMarkdownMath(markdown, { singleDollar: true }).markdown,
    prepareMarkdownMath(markdown, { singleDollar: false }).markdown,
  ]);
}

/**
 * Screens a shared skill's text before main replies with it to the daemon
 * (`getSharedSkill`, `getPublicSkillShareSnapshot`,
 * `getPublicCollectionShareSnapshot`). It renders the text with the
 * renderer's own markdown-to-jsx compiler and flags, keeping every
 * destination its sanitizer would, as a whole and as the body after its
 * frontmatter, each as written and after the renderer's math preparation,
 * with raw HTML kept as text (the renderer) and parsed as tags. It refuses
 * when any rendered link, image, autolink, footnote, reference definition or
 * HTML URL attribute, read as written and with character references
 * decoded, has WHATWG userinfo or a signing query key (`X-Amz-Signature`,
 * `X-Amz-Credential`, `X-Goog-Signature`, `X-Goog-Credential`, `sig`,
 * `signature`, `Key-Pair-Id`, any case, percent-decoded). It never changes
 * the text; the reply carries the bytes and hash as stored, or a fixed
 * `denied`. Anything it can't render is denied.
 *
 * MUST: callers run this off the main event loop with a hard deadline and
 * reply `denied` on timeout. The screen's own work is linear, but
 * markdown-to-jsx parses some inputs in quadratic time (a 1 MiB run of
 * `[a](<` takes about 5 minutes), and the text comes from another person.
 */
export function screenSharedSkillBytes(
  rawSkill: string,
): SharedSkillByteScreen {
  if (typeof rawSkill !== 'string') return SCREEN_DENIED;
  try {
    const state: ScreenState = { checked: new Set(), refs: new WeakSet() };
    const texts = new Set([
      ...renderedTexts(rawSkill),
      ...renderedTexts(splitMarkdownFrontmatter(rawSkill).body),
    ]);
    for (const text of texts) {
      for (const disableParsingRawHTML of [true, false]) {
        screenRendering(text, disableParsingRawHTML, state);
      }
    }
    return SCREEN_OK;
  } catch {
    // An unsafe destination, or anything the compiler couldn't render.
    return SCREEN_DENIED;
  }
}
