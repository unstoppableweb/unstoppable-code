import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import { MAX_SHARED_ARTIFACT_TITLE_LENGTH } from '@canopy/protocol/shared-artifacts';
import { WORKFLOW_ASSISTANT_CHAT_ROOT_NAME } from '@canopy/protocol/chat-targets';

/**
 * Pure HTML, image, title, path-normalization and confined-read primitives for
 * `worker.sharedArtifact.source.*` in `core-daemon` (CAN-9907). Matches
 * Electron main's `prepare.ts`, `prepare-site.ts`, `page-title.ts`,
 * `prepare-visual-html.ts`, `authorized-file-open.ts`, and
 * `strip-http-equiv-meta.ts` without importing Electron or UI packages.
 */

export const SHARED_ARTIFACT_STRIPPED_HTTP_EQUIV: ReadonlySet<string> = new Set(
  [
    'refresh',
    'content-security-policy',
    'x-dns-prefetch-control',
    'set-cookie',
  ],
);

const LEGACY_REPLAY_SIDECAR_FILENAME =
  'pipeline-definition-replay-sidecar-v1.cwfenc';

export interface ConfinedFileRoots {
  readonly paths: readonly string[];
}

export interface OpenedConfinedRegularFile {
  readonly absolutePath: string;
  readonly fileHandle: FileHandle;
  readonly fileStat: Stats;
}

function insideRoot(pathValue: string, root: string): boolean {
  return pathValue === root || pathValue.startsWith(`${root}${sep}`);
}

export function isWindowsNetworkOrDevicePath(pathValue: string): boolean {
  const windowsPath = pathValue.replace(/\//g, '\\');
  return (
    windowsPath.startsWith('\\\\') ||
    windowsPath.startsWith('\\??\\') ||
    windowsPath.toUpperCase().startsWith('\\GLOBALROOT\\')
  );
}

/**
 * Workflow assistant storage under `canonicalDataRoot` is never readable by
 * shared-artifact source preparation (CAN-8244). Core-daemon holds no live
 * navigation selection, so all workflow-assistant storage paths fail closed.
 */
async function assertNotWorkflowAssistantStorage(
  canonicalPath: string,
  canonicalDataRoot: string,
): Promise<void> {
  const sealedCandidates = [
    join(canonicalDataRoot, 'workflow-assistant-homes-v1'),
    join(canonicalDataRoot, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME),
    join(canonicalDataRoot, 'workflow-assistant-attachments-v1'),
    join(canonicalDataRoot, 'workflow-chat-registry-v1.cwfenc'),
    join(canonicalDataRoot, 'workflow-vault-keys-v1.bin'),
    join(canonicalDataRoot, LEGACY_REPLAY_SIDECAR_FILENAME),
    join(canonicalDataRoot, 'pipeline-upsert-intents-v1'),
  ];
  const sealedRoots = await Promise.all(
    sealedCandidates.map((candidate) =>
      realpath(candidate).catch(() => resolve(candidate)),
    ),
  );
  if (sealedRoots.some((root) => insideRoot(canonicalPath, root))) {
    throw new Error('Workflow assistant storage is not readable here.');
  }
}

/**
 * Nonblocking, identity-checked regular-file open confined to `roots`;
 * mirrors Electron main's `openAuthorizedRegularFile`.
 */
export async function openConfinedRegularFile(
  absolutePath: string,
  roots: ConfinedFileRoots,
  canonicalDataRoot: string,
): Promise<OpenedConfinedRegularFile> {
  if (isWindowsNetworkOrDevicePath(absolutePath)) {
    throw new Error(
      'Invalid absolutePath: network and device paths are not allowed',
    );
  }
  const canonical = await realpath(absolutePath);
  await assertNotWorkflowAssistantStorage(canonical, canonicalDataRoot);
  const root = roots.paths.find((candidate) =>
    insideRoot(canonical, candidate),
  );
  if (root === undefined) {
    throw new Error('Cannot read file outside the target project roots');
  }
  const pathStat = await lstat(canonical);
  if (!pathStat.isFile()) {
    throw new Error('Shared artifact source requires a regular file');
  }
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const fileHandle = await open(canonical, openFlags);
  try {
    const fileStat = await fileHandle.stat();
    if (!fileStat.isFile()) {
      throw new Error('Shared artifact source requires a regular file');
    }
    if (fileStat.dev !== pathStat.dev || fileStat.ino !== pathStat.ino) {
      throw new Error('Cannot read a file that changed while being validated');
    }
    const resolvedAgain = await realpath(canonical);
    if (!insideRoot(resolvedAgain, root)) {
      throw new Error('Cannot read file outside the target project roots');
    }
    const currentStat = await lstat(resolvedAgain);
    if (
      resolvedAgain !== canonical ||
      !currentStat.isFile() ||
      fileStat.dev !== currentStat.dev ||
      fileStat.ino !== currentStat.ino
    ) {
      throw new Error('Cannot read a file that changed while being validated');
    }
    return { absolutePath: canonical, fileHandle, fileStat };
  } catch (error) {
    await fileHandle.close();
    throw error;
  }
}

/** Reads at most `limit` bytes from the handle, regardless of its earlier stat. */
export async function readHandleUpTo(
  fileHandle: FileHandle,
  limit: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  while (size < limit) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit - size));
    const { bytesRead } = await fileHandle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return Buffer.concat(chunks, size);
}

/** Reads at most `maxBytes` of a confined regular file; refuses oversized files. */
export async function readConfinedRegularFile(
  absolutePath: string,
  roots: ConfinedFileRoots,
  maxBytes: number,
  canonicalDataRoot: string,
): Promise<Buffer> {
  const opened = await openConfinedRegularFile(
    absolutePath,
    roots,
    canonicalDataRoot,
  );
  try {
    if (opened.fileStat.size > maxBytes) {
      throw new Error('File exceeds the byte limit');
    }
    const data = await readHandleUpTo(opened.fileHandle, maxBytes + 1);
    if (data.length > maxBytes) {
      throw new Error('File exceeds the byte limit');
    }
    return data;
  } finally {
    await opened.fileHandle.close();
  }
}

/**
 * A file-tree path relative to its root, with `/` separators. Matches
 * `apps/desktop-app/src/main/services/file-tree-relative-path.ts`.
 */
export function normalizeSourceRelativePath(value: string): string | null {
  if (win32.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    return null;
  }
  const normalizedInput = sep === '\\' ? value.replace(/\\/g, '/') : value;
  if (posix.isAbsolute(normalizedInput)) {
    return null;
  }
  if (
    normalizedInput.split('/').some((segment) => segment === '..') ||
    value.split('\\').includes('..')
  ) {
    return null;
  }
  const normalized = posix.normalize(normalizedInput);
  if (normalized === '.') {
    return '';
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.join('/');
}

/** True when `value` holds no control characters or lone surrogates. */
export function isVisualText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0 ||
      (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
      code === 127
    )
      return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff)
        return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

const SVG_ROOT =
  /^\s*(?:<\?xml[^>]*>\s*)?(?:(?:<!--[^]*?-->|<!DOCTYPE\s+svg\b[^>[]*(?:\[[^\]]*\])?\s*>)\s*)*<svg(?:\s|>)/i;

/** The sniffed image media type of `bytes`, or undefined. */
export function imageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255
  )
    return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)))
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 4, 8) === 'ftyp' &&
    /^(avif|avis)$/.test(bytes.toString('ascii', 8, 12))
  )
    return 'image/avif';
  if (bytes.length >= 2 && bytes.toString('ascii', 0, 2) === 'BM')
    return 'image/bmp';
  if (
    bytes.length >= 4 &&
    bytes[0] === 0 &&
    bytes[1] === 0 &&
    (bytes[2] === 1 || bytes[2] === 2) &&
    bytes[3] === 0
  )
    return 'image/x-icon';
  if (
    SVG_ROOT.test(
      bytes
        .subarray(0, 1024)
        .toString('utf8')
        .replace(/^\uFEFF/, ''),
    )
  )
    return 'image/svg+xml';
  return undefined;
}

const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_REFERENCE =
  /(["'`])([^"'`]*?\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg))\1|url\(\s*([^\s"'()]+\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg))\s*\)/gi;

export type InlineVisualImagesFailureReason =
  | 'tooLarge'
  | 'tooManyImages'
  | 'unreadableImages';

export type InlineVisualImagesResult =
  | {
      readonly ok: true;
      readonly value: {
        readonly html: string;
        readonly unresolvedImagePaths: string[];
      };
    }
  | {
      readonly ok: false;
      readonly reason: InlineVisualImagesFailureReason;
    };

/**
 * Inlines workspace images as data URLs within `options.roots`, matching
 * `prepare-visual-html.ts#inlineVisualImages`.
 */
export async function inlineConfinedVisualImages(
  html: string,
  cwd: string,
  options: {
    readonly unresolved: 'error' | 'report';
    readonly maxPreparedBytes: number;
    readonly roots: ConfinedFileRoots;
    readonly canonicalDataRoot: string;
  },
): Promise<InlineVisualImagesResult> {
  const { maxPreparedBytes, roots, canonicalDataRoot } = options;
  const cache = new Map<string, string>();
  const unreadable = new Set<string>();
  const encountered = new Set<string>();
  const refused = new Set<string>();
  const prepared: string[] = [];
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  let preparedBytes = 0;
  let walkedBytes = 0;
  const append = (text: string): number => {
    const bytes = Buffer.byteLength(text, 'utf8');
    prepared.push(text);
    preparedBytes += bytes;
    return bytes;
  };
  let cursor = 0;
  const imageReference = new RegExp(IMAGE_REFERENCE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = imageReference.exec(html)) !== null) {
    const candidate = match[2] ?? match[3];
    if (!candidate || /^(?:data:|blob:|https?:|\/\/)/i.test(candidate))
      continue;
    const start = match.index;
    const written = match[0];
    walkedBytes += append(html.slice(cursor, start));
    const restBytes = htmlBytes - walkedBytes;
    cursor = start + written.length;
    walkedBytes += Buffer.byteLength(written, 'utf8');
    if (/^(?:\\\\|\\\?\?\\|\\GLOBALROOT\\)/i.test(candidate)) {
      refused.add(candidate);
      if (options.unresolved === 'report') append(written);
      continue;
    }
    const targetPath = isAbsolute(candidate)
      ? candidate
      : resolve(cwd, candidate);
    encountered.add(targetPath);
    if (encountered.size > 32) {
      return { ok: false, reason: 'tooManyImages' };
    }
    let url = cache.get(targetPath);
    if (!url) {
      try {
        const remaining = maxPreparedBytes - preparedBytes - restBytes;
        if (remaining < 32) return { ok: false, reason: 'tooLarge' };
        if (unreadable.has(targetPath))
          throw new Error('Image already refused');
        const bytes = await readConfinedRegularFile(
          targetPath,
          roots,
          Math.min(IMAGE_MAX_BYTES, Math.floor((remaining * 3) / 4)),
          canonicalDataRoot,
        );
        if (bytes.length > IMAGE_MAX_BYTES) throw new Error('Image too large');
        const mime = imageMime(bytes);
        if (!mime) throw new Error('Not an image');
        url = `data:${mime};base64,${bytes.toString('base64')}`;
        cache.set(targetPath, url);
      } catch {
        unreadable.add(targetPath);
        refused.add(candidate);
        if (options.unresolved === 'report') append(written);
        continue;
      }
    }
    append(match[1] ? `${match[1]}${url}${match[1]}` : `url(${url})`);
    if (preparedBytes + (htmlBytes - walkedBytes) > maxPreparedBytes) {
      return { ok: false, reason: 'tooLarge' };
    }
  }
  if (refused.size && options.unresolved === 'error') {
    return { ok: false, reason: 'unreadableImages' };
  }
  append(html.slice(cursor));
  if (preparedBytes > maxPreparedBytes) {
    return { ok: false, reason: 'tooLarge' };
  }
  return {
    ok: true,
    value: {
      html: prepared.join(''),
      unresolvedImagePaths: Array.from(refused),
    },
  };
}

/** A title within the protocol's bound, or undefined when nothing is left. */
export function sharedArtifactDefaultTitle(name: string): string | undefined {
  const bounded = name.trim().slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH);
  const trimmed = bounded.replace(/[\uD800-\uDBFF]$/u, '').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ----------------------------------------------------------------- page title

const SKIPPED_TITLE_ELEMENTS: ReadonlySet<string> = new Set([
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
const MAX_TAG_NAME_LENGTH = 16;
const TAG_NAME = /^[a-z][a-z0-9-]*/;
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

function endsTagName(source: string, index: number): boolean {
  const next = source[index];
  return next === undefined || /[\s/>]/.test(next);
}

function closingTagIndex(source: string, name: string, from: number): number {
  let index = source.indexOf(`</${name}`, from);
  while (index !== -1 && !endsTagName(source, index + name.length + 2))
    index = source.indexOf(`</${name}`, index + 1);
  return index;
}

/**
 * The document's `<title>` text with character references decoded, whitespace
 * collapsed and trimmed. Mirrors `shared-artifacts/page-title.ts`.
 */
export function htmlDocumentTitle(html: string): string | undefined {
  const source = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let position = 0;
  while (position < source.length) {
    const openIndex = source.indexOf('<', position);
    if (openIndex === -1) return undefined;
    if (source.startsWith('<!--', openIndex)) {
      const end = source.indexOf('-->', openIndex + 4);
      if (end === -1) return undefined;
      position = end + 3;
      continue;
    }
    const name = TAG_NAME.exec(
      source.slice(openIndex + 1, openIndex + 2 + MAX_TAG_NAME_LENGTH),
    )?.[0];
    if (
      name === undefined ||
      !endsTagName(source, openIndex + 1 + name.length)
    ) {
      position = openIndex + 1;
      continue;
    }
    const tagEnd = source.indexOf('>', openIndex + 1 + name.length);
    if (tagEnd === -1) return undefined;
    if (name === 'title') {
      const close = closingTagIndex(source, 'title', tagEnd + 1);
      if (close === -1) return undefined;
      const title = decodeCharacterReferences(html.slice(tagEnd + 1, close))
        .replace(/\s+/g, ' ')
        .trim();
      return title.length > 0 ? title : undefined;
    }
    if (SKIPPED_TITLE_ELEMENTS.has(name)) {
      const close = closingTagIndex(source, name, tagEnd + 1);
      if (close === -1) return undefined;
      position = close + name.length + 2;
      continue;
    }
    position = tagEnd + 1;
  }
  return undefined;
}

// -------------------------------------------------- http-equiv meta stripping

const META_TAG_OPEN_LENGTH = '<meta'.length;

interface CharacterBudget {
  limit: number;
  examined: number;
}

interface ValueRange {
  start: number;
  end: number;
}

type TagParseResult =
  | { kind: 'complete'; end: number; httpEquiv: ValueRange | null }
  | { kind: 'unterminated' }
  | { kind: 'budget-exhausted' };

type AttributeNameResult =
  | { kind: 'complete'; end: number; isHttpEquiv: boolean }
  | { kind: 'unterminated' }
  | { kind: 'budget-exhausted' };

type AttributeValueResult =
  | { kind: 'complete'; end: number; value: ValueRange }
  | { kind: 'unterminated' }
  | { kind: 'budget-exhausted' };

type AttributeResult =
  | { kind: 'complete'; next: number; isHttpEquiv: boolean; value: ValueRange }
  | { kind: 'unterminated' }
  | { kind: 'budget-exhausted' };

type OccurrenceDecision =
  | { kind: 'strip'; end: number }
  | { kind: 'keep'; extent: number }
  | { kind: 'budget-exhausted' };

interface CharacterReferenceResult {
  end: number;
  value: string;
}

interface NumericReferenceStart {
  digitStart: number;
  radix: number;
}

interface MetaWriter {
  readonly source: string;
  readonly modified: boolean;
  readonly tail: string;
  copyThrough(end: number): void;
  skipTo(end: number): void;
  renameTagAt(tagStart: number): void;
  toString(): string;
}

function createMetaWriter(content: string): MetaWriter {
  const output: string[] = [];
  let copied = 0;
  let tail = '';
  let modified = false;

  const copyThrough = (end: number): void => {
    if (end <= copied) return;
    output.push(content.slice(copied, end));
    const tailStart = Math.max(copied, end - META_TAG_OPEN_LENGTH);
    tail = `${tail}${content.slice(tailStart, end)}`.slice(
      -META_TAG_OPEN_LENGTH,
    );
    copied = end;
  };

  return {
    source: content,
    get modified(): boolean {
      return modified;
    },
    get tail(): string {
      return tail;
    },
    copyThrough,
    skipTo(end): void {
      copied = Math.max(copied, end);
      modified = true;
    },
    renameTagAt(tagStart): void {
      copyThrough(tagStart + 1);
      output.push('x-');
      tail = `${tail}x-`.slice(-META_TAG_OPEN_LENGTH);
      modified = true;
    },
    toString(): string {
      copyThrough(content.length);
      return output.join('');
    },
  };
}

function readCharacter(
  content: string,
  index: number,
  budget: CharacterBudget,
): number | undefined {
  if (budget.examined >= budget.limit) return undefined;
  budget.examined += 1;
  return content.charCodeAt(index);
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
}

function endsWithMetaPrefix(value: string): boolean {
  const metaPrefix = '<meta';
  const maxLength = Math.min(value.length, metaPrefix.length);
  for (let length = 1; length <= maxLength; length += 1) {
    let matches = true;
    for (let offset = 0; offset < length; offset += 1) {
      const valueCode = value.charCodeAt(value.length - length + offset);
      if (asciiLowerCode(valueCode) !== metaPrefix.charCodeAt(offset)) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function asciiLowercase(value: string): string {
  const lower: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    lower.push(String.fromCharCode(asciiLowerCode(value.charCodeAt(index))));
  }
  return lower.join('');
}

function trimAsciiWhitespace(
  value: string,
  budget: CharacterBudget,
): string | null {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const code = readCharacter(value, start, budget);
    if (code === undefined) return null;
    if (!isAsciiWhitespace(code)) break;
    start += 1;
  }
  while (end > start) {
    const code = readCharacter(value, end - 1, budget);
    if (code === undefined) return null;
    if (!isAsciiWhitespace(code)) break;
    end -= 1;
  }
  return value.slice(start, end);
}

function normalizeCodePoint(codePoint: number): string {
  if (codePoint === 0 || codePoint > 0x7f) return '\ufffd';
  return String.fromCharCode(asciiLowerCode(codePoint));
}

function numericDigit(code: number, radix: number): number | null {
  if (code >= 48 && code <= 57) return code - 48;
  if (radix === 16 && code >= 65 && code <= 70) return code - 55;
  if (radix === 16 && code >= 97 && code <= 102) return code - 87;
  return null;
}

function skipOptionalSemicolon(
  content: string,
  cursor: number,
  valueEnd: number,
  budget: CharacterBudget,
): number | null {
  if (cursor >= valueEnd) return cursor;
  const possibleSemicolon = readCharacter(content, cursor, budget);
  if (possibleSemicolon === undefined) return null;
  return possibleSemicolon === 59 ? cursor + 1 : cursor;
}

function readNumericReferenceDigits(
  content: string,
  referenceStart: number,
  digitStart: number,
  radix: number,
  valueEnd: number,
  budget: CharacterBudget,
): CharacterReferenceResult | null {
  let digitCount = 0;
  let codePoint = 0;
  let cursor = digitStart;
  while (cursor < valueEnd) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return null;
    const digit = numericDigit(code, radix);
    if (digit === null) break;
    digitCount += 1;
    codePoint = Math.min(0x110000, codePoint * radix + digit);
    cursor += 1;
  }
  if (digitCount === 0) {
    return {
      end: digitStart,
      value: asciiLowercase(content.slice(referenceStart, digitStart)),
    };
  }
  const referenceEnd = skipOptionalSemicolon(content, cursor, valueEnd, budget);
  if (referenceEnd === null) return null;
  return { end: referenceEnd, value: normalizeCodePoint(codePoint) };
}

function readNumericReferenceStart(
  content: string,
  start: number,
  valueEnd: number,
  budget: CharacterBudget,
): NumericReferenceStart | null {
  if (start >= valueEnd) return { digitStart: start, radix: 10 };
  const possibleHex = readCharacter(content, start, budget);
  if (possibleHex === undefined) return null;
  if (possibleHex === 120 || possibleHex === 88) {
    return { digitStart: start + 1, radix: 16 };
  }
  return { digitStart: start, radix: 10 };
}

function readNamedWhitespaceReference(
  content: string,
  start: number,
  valueEnd: number,
  name: string,
  value: string,
  budget: CharacterBudget,
): CharacterReferenceResult | null {
  for (let offset = 2; offset < name.length; offset += 1) {
    if (start + offset >= valueEnd) return { end: start + 1, value: '&' };
    const code = readCharacter(content, start + offset, budget);
    if (code === undefined) return null;
    if (code !== name.charCodeAt(offset)) return { end: start + 1, value: '&' };
  }
  return { end: start + name.length, value };
}

function readMetaCharacterReference(
  content: string,
  start: number,
  valueEnd: number,
  budget: CharacterBudget,
): CharacterReferenceResult | null {
  if (start + 1 >= valueEnd) return { end: start + 1, value: '&' };
  const marker = readCharacter(content, start + 1, budget);
  if (marker === undefined) return null;
  if (marker === 84) {
    return readNamedWhitespaceReference(
      content,
      start,
      valueEnd,
      '&Tab;',
      '\t',
      budget,
    );
  }
  if (marker === 78) {
    return readNamedWhitespaceReference(
      content,
      start,
      valueEnd,
      '&NewLine;',
      '\n',
      budget,
    );
  }
  if (marker !== 35) return { end: start + 1, value: '&' };
  const referenceStart = readNumericReferenceStart(
    content,
    start + 2,
    valueEnd,
    budget,
  );
  if (referenceStart === null) return null;
  return readNumericReferenceDigits(
    content,
    start,
    referenceStart.digitStart,
    referenceStart.radix,
    valueEnd,
    budget,
  );
}

function decodeAndNormalizeMetaValue(
  content: string,
  start: number,
  end: number,
  budget: CharacterBudget,
): string | null {
  const decoded: string[] = [];
  let cursor = start;
  while (cursor < end) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return null;
    if (code === 38) {
      const reference = readMetaCharacterReference(
        content,
        cursor,
        end,
        budget,
      );
      if (reference === null) return null;
      decoded.push(reference.value);
      cursor = reference.end;
    } else {
      decoded.push(String.fromCharCode(asciiLowerCode(code)));
      cursor += 1;
    }
  }
  return trimAsciiWhitespace(decoded.join(''), budget);
}

function matchesHttpEquivName(
  content: string,
  start: number,
  end: number,
  budget: CharacterBudget,
): boolean | null {
  const name = 'http-equiv';
  if (end - start !== name.length) return false;
  for (let offset = 0; offset < name.length; offset += 1) {
    const code = readCharacter(content, start + offset, budget);
    if (code === undefined) return null;
    if (asciiLowerCode(code) !== name.charCodeAt(offset)) return false;
  }
  return true;
}

function scanAttributeName(
  content: string,
  start: number,
  budget: CharacterBudget,
): AttributeNameResult {
  let cursor = start + 1;
  while (cursor < content.length) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return { kind: 'budget-exhausted' };
    if (isAsciiWhitespace(code) || code === 47 || code === 61 || code === 62) {
      const isHttpEquiv = matchesHttpEquivName(content, start, cursor, budget);
      if (isHttpEquiv === null) return { kind: 'budget-exhausted' };
      return { kind: 'complete', end: cursor, isHttpEquiv };
    }
    cursor += 1;
  }
  return { kind: 'unterminated' };
}

function skipWhitespace(
  content: string,
  start: number,
  budget: CharacterBudget,
): number | null {
  let cursor = start;
  while (cursor < content.length) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return null;
    if (!isAsciiWhitespace(code)) return cursor;
    cursor += 1;
  }
  return cursor;
}

function readQuotedValue(
  content: string,
  start: number,
  quote: number,
  budget: CharacterBudget,
): AttributeValueResult {
  const valueStart = start + 1;
  let cursor = valueStart;
  while (cursor < content.length) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return { kind: 'budget-exhausted' };
    if (code === quote) {
      return {
        kind: 'complete',
        end: cursor + 1,
        value: { start: valueStart, end: cursor },
      };
    }
    cursor += 1;
  }
  return { kind: 'unterminated' };
}

function readUnquotedValue(
  content: string,
  start: number,
  budget: CharacterBudget,
): AttributeValueResult {
  let cursor = start;
  while (cursor < content.length) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return { kind: 'budget-exhausted' };
    if (isAsciiWhitespace(code) || code === 62) {
      return { kind: 'complete', end: cursor, value: { start, end: cursor } };
    }
    cursor += 1;
  }
  return { kind: 'complete', end: cursor, value: { start, end: cursor } };
}

function readAttributeValue(
  content: string,
  start: number,
  budget: CharacterBudget,
): AttributeValueResult {
  if (start >= content.length) {
    return { kind: 'complete', end: start, value: { start, end: start } };
  }
  const firstCode = readCharacter(content, start, budget);
  if (firstCode === undefined) return { kind: 'budget-exhausted' };
  if (firstCode === 34 || firstCode === 39) {
    return readQuotedValue(content, start, firstCode, budget);
  }
  return readUnquotedValue(content, start, budget);
}

function parseMetaAttribute(
  content: string,
  start: number,
  budget: CharacterBudget,
): AttributeResult {
  const name = scanAttributeName(content, start, budget);
  if (name.kind !== 'complete') return name;
  const afterWhitespace = skipWhitespace(content, name.end, budget);
  if (afterWhitespace === null) return { kind: 'budget-exhausted' };
  if (afterWhitespace >= content.length) {
    return {
      kind: 'complete',
      next: afterWhitespace,
      isHttpEquiv: name.isHttpEquiv,
      value: { start: afterWhitespace, end: afterWhitespace },
    };
  }
  const possibleEquals = readCharacter(content, afterWhitespace, budget);
  if (possibleEquals === undefined) return { kind: 'budget-exhausted' };
  if (possibleEquals !== 61) {
    return {
      kind: 'complete',
      next: afterWhitespace,
      isHttpEquiv: name.isHttpEquiv,
      value: { start: afterWhitespace, end: afterWhitespace },
    };
  }
  const valueStart = skipWhitespace(content, afterWhitespace + 1, budget);
  if (valueStart === null) return { kind: 'budget-exhausted' };
  const value = readAttributeValue(content, valueStart, budget);
  if (value.kind !== 'complete') return value;
  return {
    kind: 'complete',
    next: value.end,
    isHttpEquiv: name.isHttpEquiv,
    value: value.value,
  };
}

function parseMetaTag(
  content: string,
  tagStart: number,
  budget: CharacterBudget,
): TagParseResult {
  let cursor = tagStart + 5;
  let firstHttpEquiv: ValueRange | null = null;
  while (cursor < content.length) {
    const code = readCharacter(content, cursor, budget);
    if (code === undefined) return { kind: 'budget-exhausted' };
    if (code === 62) {
      return { kind: 'complete', end: cursor + 1, httpEquiv: firstHttpEquiv };
    }
    if (isAsciiWhitespace(code) || code === 47) {
      cursor += 1;
      continue;
    }
    const attribute = parseMetaAttribute(content, cursor, budget);
    if (attribute.kind !== 'complete') return attribute;
    if (attribute.isHttpEquiv && firstHttpEquiv === null) {
      firstHttpEquiv = attribute.value;
    }
    cursor = attribute.next;
  }
  return { kind: 'unterminated' };
}

function classifyMetaOccurrence(
  content: string,
  tagStart: number,
  httpEquivValues: ReadonlySet<string>,
  budget: CharacterBudget,
): OccurrenceDecision {
  const parsed = parseMetaTag(content, tagStart, budget);
  if (parsed.kind === 'budget-exhausted') return parsed;
  if (parsed.kind === 'unterminated') {
    return { kind: 'keep', extent: content.length };
  }
  if (parsed.httpEquiv === null) return { kind: 'keep', extent: parsed.end };
  const value = decodeAndNormalizeMetaValue(
    content,
    parsed.httpEquiv.start,
    parsed.httpEquiv.end,
    budget,
  );
  if (value === null) return { kind: 'budget-exhausted' };
  return httpEquivValues.has(value)
    ? { kind: 'strip', end: parsed.end }
    : { kind: 'keep', extent: parsed.end };
}

function neutralizeFrom(
  writer: MetaWriter,
  start: number,
  pattern: RegExp,
): void {
  const content = writer.source;
  pattern.lastIndex = start;
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    writer.renameTagAt(match.index);
  }
}

/**
 * Strips `<meta http-equiv>` tags matching `httpEquivValues` with linear work
 * bounds; exact parity with `@canopy/ui-shared/lib/strip-http-equiv-meta`.
 */
export function stripHttpEquivMetaTags(
  content: string,
  httpEquivValues: ReadonlySet<string> = SHARED_ARTIFACT_STRIPPED_HTTP_EQUIV,
): string {
  if (httpEquivValues.size === 0) return content;
  const budget: CharacterBudget = {
    limit: 4 * content.length + 65_536,
    examined: 0,
  };
  const writer = createMetaWriter(content);
  const occurrencePattern = /<meta(?=[\t\n\f\r />])/gi;
  let keptExtent = 0;
  let scanFrom = 0;

  for (;;) {
    occurrencePattern.lastIndex = scanFrom;
    const match = occurrencePattern.exec(content);
    const tagStart = match === null ? null : match.index;
    if (tagStart === null) break;
    const decision = classifyMetaOccurrence(
      content,
      tagStart,
      httpEquivValues,
      budget,
    );
    if (decision.kind === 'budget-exhausted') {
      neutralizeFrom(writer, tagStart, occurrencePattern);
      return writer.modified ? writer.toString() : writer.source;
    }
    scanFrom = tagStart + META_TAG_OPEN_LENGTH;
    if (decision.kind === 'keep') {
      keptExtent = Math.max(keptExtent, decision.extent);
      continue;
    }
    writer.copyThrough(tagStart);
    if (tagStart < keptExtent || endsWithMetaPrefix(writer.tail)) {
      writer.renameTagAt(tagStart);
      keptExtent = Math.max(keptExtent, decision.end);
    } else {
      writer.skipTo(decision.end);
      scanFrom = decision.end;
    }
  }
  return writer.modified ? writer.toString() : writer.source;
}
