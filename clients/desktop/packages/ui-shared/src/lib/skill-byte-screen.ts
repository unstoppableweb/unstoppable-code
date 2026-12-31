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

const SIGNING_QUERY_KEYS: ReadonlySet<string> = new Set([
  'x-amz-signature',
  'x-amz-credential',
  'x-goog-signature',
  'x-goog-credential',
  'sig',
  'signature',
  'key-pair-id',
]);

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

const RESOLVE_BASES = [
  'https://skill-screen.invalid/',
  'skill-screen://skill-screen.invalid/',
] as const;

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
  readonly checked: Set<string>;
  readonly refs: WeakSet<object>;
}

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

function keepEveryDestination(value: string): string {
  return value;
}

class UnsafeDestination extends Error {}

function screenRendering(
  markdown: string,
  disableParsingRawHTML: boolean,
  state: ScreenState,
): void {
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

function renderedTexts(markdown: string): Set<string> {
  return new Set([
    markdown,
    prepareMarkdownMath(markdown, { singleDollar: true }).markdown,
    prepareMarkdownMath(markdown, { singleDollar: false }).markdown,
  ]);
}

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
    return SCREEN_DENIED;
  }
}
