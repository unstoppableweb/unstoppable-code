import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES } from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_SITE_PAGES,
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  SHARED_ARTIFACT_SITE_MEDIA_TYPE,
  SHARED_ARTIFACT_SITE_REFUSAL_REASONS,
  normalizeSharedArtifactSitePagePath,
  parseSharedArtifactSiteBundle,
  serializeSharedArtifactSiteBundle,
  type SharedArtifactSitePage,
  type SharedArtifactSiteRefusalReason,
} from '@canopy/protocol/shared-artifacts';
import {
  imageMime,
  inlineConfinedVisualImages,
  isVisualText,
  isWindowsNetworkOrDevicePath,
  openConfinedRegularFile,
  readHandleUpTo,
  stripHttpEquivMetaTags,
} from './shared-artifact-source-html';

/**
 * Site-folder preparation for `worker.sharedArtifact.source.*` in `core-daemon`
 * (CAN-9907). Mirrors Electron main's `shared-artifacts/prepare-site.ts` with
 * identical bounds, inlining rules, and deterministic refusal ordering.
 */

export const MAX_SHARED_ARTIFACT_SITE_FOLDER_ENTRIES = 2000;
export const MAX_SHARED_ARTIFACT_SITE_FOLDER_DEPTH = 8;
export const MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES = 2 * 1024 * 1024;
export const MAX_SHARED_ARTIFACT_SITE_CSS_IMPORT_DEPTH = 4;

const SKIPPED_FOLDER_NAMES: ReadonlySet<string> = new Set(['node_modules']);

const FONT_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const SOURCE_ERROR_MESSAGE = 'The shared artifact source cannot be read.';

export function sharedArtifactTooLargeError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.tooLarge,
    message: SOURCE_ERROR_MESSAGE,
    retry: { kind: 'never' },
  });
}

export function sharedArtifactUnsupportedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent,
    message: SOURCE_ERROR_MESSAGE,
    retry: { kind: 'never' },
  });
}

export function sharedArtifactSiteRefusalError(
  reason: SharedArtifactSiteRefusalReason,
  page?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent,
    message: SOURCE_ERROR_MESSAGE,
    details: { reason, ...(page === undefined ? {} : { page }) },
    retry: { kind: 'never' },
  });
}

export function sharedArtifactNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: SOURCE_ERROR_MESSAGE,
    retry: { kind: 'never' },
  });
}

export function sharedArtifactInvalidArgumentError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: SOURCE_ERROR_MESSAGE,
    retry: { kind: 'never' },
  });
}

function reasonOrder(reason: SharedArtifactSiteRefusalReason): number {
  return SHARED_ARTIFACT_SITE_REFUSAL_REASONS.indexOf(reason);
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isInside(pathValue: string, root: string): boolean {
  const inside = relative(root, pathValue);
  return (
    inside.length === 0 ||
    (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  );
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

export interface ResolvedDaemonWorkspaceFolder {
  readonly rootReal: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly folderReal: string;
}

export interface ResolvedSourceTarget {
  readonly rootReal: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly joinedAbsolutePath: string;
}

const MAX_SYMLINK_HOPS = 16;

/**
 * Walks `relativePath` segment-by-segment from `confinedRoot` (already
 * canonical) using `lstat` and `readlink` BEFORE following any symlink.
 * Rejects Windows network/device targets (`\\server\share`, `\\?\`, `\\.\`,
 * `\??\`, `\GLOBALROOT\`) and symlink escapes (including intermediate
 * directories and chained symlinks) without traversing them.
 */
async function resolveLinkAwareInsideRoot(
  confinedRoot: string,
  relativePath: string,
): Promise<
  | { readonly state: 'ok'; readonly path: string; readonly stat: Stats }
  | { readonly state: 'missing' }
  | { readonly state: 'outside' }
  | { readonly state: 'unreadable' }
> {
  if (
    isWindowsNetworkOrDevicePath(confinedRoot) ||
    isWindowsNetworkOrDevicePath(relativePath)
  ) {
    return { state: 'outside' };
  }
  const queue = relativePath
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0 && segment !== '.');
  let current = confinedRoot;
  let lastStat: Stats | null = null;
  let hops = 0;

  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === undefined || segment === '' || segment === '.') continue;
    if (segment === '..') {
      const parent = dirname(current);
      if (!isInside(parent, confinedRoot)) {
        return { state: 'outside' };
      }
      current = parent;
      lastStat = null;
      continue;
    }
    const candidate = join(current, segment);
    if (
      isWindowsNetworkOrDevicePath(candidate) ||
      !isInside(candidate, confinedRoot)
    ) {
      return { state: 'outside' };
    }
    let entryStat: Stats;
    try {
      entryStat = await lstat(candidate);
    } catch (error) {
      return hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')
        ? { state: 'missing' }
        : { state: 'unreadable' };
    }
    if (entryStat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        return { state: 'unreadable' };
      }
      let linkTarget: string;
      try {
        linkTarget = await readlink(candidate);
      } catch {
        return { state: 'unreadable' };
      }
      if (isWindowsNetworkOrDevicePath(linkTarget)) {
        return { state: 'outside' };
      }
      const resolvedTarget = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(current, linkTarget);
      if (
        isWindowsNetworkOrDevicePath(resolvedTarget) ||
        !isInside(resolvedTarget, confinedRoot)
      ) {
        return { state: 'outside' };
      }
      const relFromRoot = relative(confinedRoot, resolvedTarget);
      const nextSegments = relFromRoot
        .split(/[/\\]+/)
        .filter((part) => part.length > 0 && part !== '.');
      queue.unshift(...nextSegments);
      current = confinedRoot;
      lastStat = null;
      continue;
    }
    current = candidate;
    lastStat = entryStat;
  }

  if (lastStat === null) {
    try {
      lastStat = await lstat(current);
    } catch (error) {
      return hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')
        ? { state: 'missing' }
        : { state: 'unreadable' };
    }
  }
  return { state: 'ok', path: current, stat: lastStat };
}

/**
 * Validates that a resolved target is a directory strictly inside its root
 * (never the root itself, never escaping via symlink).
 */
export async function resolveDaemonWorkspaceFolder(
  target: ResolvedSourceTarget,
): Promise<ResolvedDaemonWorkspaceFolder> {
  if (!target.relativePath) throw sharedArtifactUnsupportedError();
  const precheck = await resolveLinkAwareInsideRoot(
    target.rootReal,
    target.relativePath,
  );
  if (precheck.state === 'outside')
    throw sharedArtifactSiteRefusalError('referenceOutsideFolder');
  if (precheck.state !== 'ok') throw sharedArtifactNotFoundError();
  let folderReal: string;
  try {
    folderReal = await realpath(precheck.path);
  } catch {
    throw sharedArtifactNotFoundError();
  }
  if (folderReal === target.rootReal) throw sharedArtifactUnsupportedError();
  if (
    isWindowsNetworkOrDevicePath(folderReal) ||
    !isInside(folderReal, target.rootReal)
  )
    throw sharedArtifactSiteRefusalError('referenceOutsideFolder');
  let isDirectory = false;
  try {
    isDirectory = (await stat(folderReal)).isDirectory();
  } catch {
    throw sharedArtifactNotFoundError();
  }
  if (!isDirectory) throw sharedArtifactUnsupportedError();
  return {
    rootReal: target.rootReal,
    rootId: target.rootId,
    relativePath: target.relativePath,
    folderReal,
  };
}

/** The folder's path inside its root with symlinks resolved, `/`-separated. */
export function canonicalDaemonFolderRelativePath(
  folder: ResolvedDaemonWorkspaceFolder,
): string {
  return relative(folder.rootReal, folder.folderReal).split(sep).join('/');
}

/**
 * Confirms top-level `index.html` is a regular file strictly inside
 * `folderReal`, using link-aware `lstat`/`readlink` validation before
 * following anything so symlink escapes and Windows network/device targets
 * are refused without traversing them.
 */
export async function requireDaemonFolderEntry(
  folder: ResolvedDaemonWorkspaceFolder,
  canonicalDataRoot: string,
): Promise<void> {
  const precheck = await resolveLinkAwareInsideRoot(
    folder.folderReal,
    SHARED_ARTIFACT_SITE_ENTRY_PATH,
  );
  if (precheck.state === 'outside') {
    throw sharedArtifactSiteRefusalError('referenceOutsideFolder');
  }
  if (precheck.state !== 'ok') {
    throw sharedArtifactSiteRefusalError('entryMissing');
  }
  if (!precheck.stat.isFile()) {
    throw sharedArtifactSiteRefusalError('entryMissing');
  }
  let entryReal: string;
  try {
    entryReal = await realpath(precheck.path);
  } catch {
    throw sharedArtifactSiteRefusalError('entryMissing');
  }
  if (
    isWindowsNetworkOrDevicePath(entryReal) ||
    !isInside(entryReal, folder.folderReal)
  ) {
    throw sharedArtifactSiteRefusalError('referenceOutsideFolder');
  }
  let opened: Awaited<ReturnType<typeof openConfinedRegularFile>>;
  try {
    opened = await openConfinedRegularFile(
      entryReal,
      { paths: [folder.folderReal] },
      canonicalDataRoot,
    );
  } catch {
    throw sharedArtifactSiteRefusalError('entryMissing');
  }
  await opened.fileHandle.close();
}

// ---------------------------------------------------------------- the walk

interface WalkEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isPageCandidate: boolean;
}

async function walkPages(folderReal: string): Promise<string[]> {
  const pages: string[] = [];
  let entries = 0;
  const visit = async (
    directory: string,
    segments: readonly string[],
  ): Promise<void> => {
    let listed: WalkEntry[];
    try {
      const dirents = await readdir(directory, { withFileTypes: true });
      listed = dirents.map((dirent) => ({
        name: dirent.name,
        isDirectory: dirent.isDirectory(),
        isPageCandidate:
          (dirent.isFile() || dirent.isSymbolicLink()) &&
          dirent.name.endsWith('.html'),
      }));
    } catch {
      throw sharedArtifactNotFoundError();
    }
    listed.sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of listed) {
      entries += 1;
      if (entries > MAX_SHARED_ARTIFACT_SITE_FOLDER_ENTRIES)
        throw sharedArtifactSiteRefusalError('folderTooLarge');
      if (entry.isDirectory) {
        if (entry.name.startsWith('.') || SKIPPED_FOLDER_NAMES.has(entry.name))
          continue;
        if (segments.length + 1 > MAX_SHARED_ARTIFACT_SITE_FOLDER_DEPTH)
          throw sharedArtifactSiteRefusalError('folderTooLarge');
        await visit(join(directory, entry.name), [...segments, entry.name]);
      } else if (entry.isPageCandidate) {
        pages.push([...segments, entry.name].join('/'));
      }
    }
  };
  await visit(folderReal, []);
  return pages;
}

function checkPagePaths(found: readonly string[]): string[] {
  if (found.length > MAX_SHARED_ARTIFACT_SITE_PAGES)
    throw sharedArtifactSiteRefusalError('tooManyPages');
  const paths: string[] = [];
  const folded = new Set<string>();
  for (const raw of found) {
    const normalized = normalizeSharedArtifactSitePagePath(raw);
    if (normalized === null)
      throw sharedArtifactSiteRefusalError('invalidPagePath');
    const key = normalized.toLowerCase();
    if (folded.has(key))
      throw sharedArtifactSiteRefusalError('invalidPagePath', normalized);
    folded.add(key);
    paths.push(normalized);
  }
  return paths.sort(compareCodeUnits);
}

// ------------------------------------------------------------ confined reads

type ConfinedReadFailure = SharedArtifactSiteRefusalReason | 'tooLarge';

type ConfinedRead =
  | { readonly ok: true; readonly bytes: Buffer; readonly absolutePath: string }
  | { readonly ok: false; readonly reason: ConfinedReadFailure };

async function readConfined(
  absolutePath: string,
  folderReal: string,
  maxBytes: number,
  overLimit: ConfinedReadFailure,
  canonicalDataRoot: string,
): Promise<ConfinedRead> {
  if (
    isWindowsNetworkOrDevicePath(absolutePath) ||
    !isInside(absolutePath, folderReal)
  )
    return { ok: false, reason: 'referenceOutsideFolder' };
  const precheck = await resolveLinkAwareInsideRoot(
    folderReal,
    relative(folderReal, absolutePath),
  );
  if (precheck.state === 'outside')
    return { ok: false, reason: 'referenceOutsideFolder' };
  if (precheck.state === 'missing')
    return { ok: false, reason: 'referenceNotFound' };
  if (precheck.state !== 'ok')
    return { ok: false, reason: 'unsupportedReference' };
  let real: string;
  try {
    real = await realpath(precheck.path);
  } catch (error) {
    return {
      ok: false,
      reason:
        hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')
          ? 'referenceNotFound'
          : 'unsupportedReference',
    };
  }
  if (isWindowsNetworkOrDevicePath(real) || !isInside(real, folderReal))
    return { ok: false, reason: 'referenceOutsideFolder' };
  let opened: Awaited<ReturnType<typeof openConfinedRegularFile>>;
  try {
    opened = await openConfinedRegularFile(
      real,
      { paths: [folderReal] },
      canonicalDataRoot,
    );
  } catch {
    return { ok: false, reason: 'unsupportedReference' };
  }
  try {
    if (opened.fileStat.size > maxBytes)
      return { ok: false, reason: overLimit };
    const bytes = await readHandleUpTo(opened.fileHandle, maxBytes + 1);
    if (bytes.byteLength > maxBytes) return { ok: false, reason: overLimit };
    return {
      ok: true,
      bytes,
      absolutePath: opened.absolutePath,
    };
  } finally {
    await opened.fileHandle.close();
  }
}

// -------------------------------------------------------------- references

function isRelativeReference(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.startsWith('#') &&
    !trimmed.startsWith('//') &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  );
}

function referencedPath(
  reference: string,
  baseDirectory: string,
  folderReal: string,
): string | null {
  const bare = reference.trim().replace(/[?#][\s\S]*$/, '');
  let decoded: string;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes('\0') || decoded.includes('\\'))
    return null;
  if (decoded.startsWith('/'))
    return resolve(folderReal, ...decoded.slice(1).split('/'));
  return resolve(baseDirectory, ...decoded.split('/'));
}

interface PageContext {
  readonly folderReal: string;
  readonly canonicalDataRoot: string;
  readonly refusals: SharedArtifactSiteRefusalReason[];
  tooLarge: boolean;
  budget: number;
  readonly assetUrls: Map<string, string>;
}

function refuse(context: PageContext, reason: ConfinedReadFailure): null {
  if (reason === 'tooLarge') context.tooLarge = true;
  else context.refusals.push(reason);
  return null;
}

function spend(context: PageContext, text: string): boolean {
  context.budget -= Buffer.byteLength(text, 'utf8');
  if (context.budget >= 0) return true;
  context.tooLarge = true;
  return false;
}

async function readReference(
  context: PageContext,
  reference: string,
  baseDirectory: string,
): Promise<{ bytes: Buffer; absolutePath: string } | null> {
  const target = referencedPath(reference, baseDirectory, context.folderReal);
  if (target === null) return refuse(context, 'unsupportedReference');
  const read = await readConfined(
    target,
    context.folderReal,
    MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES,
    'assetLimitExceeded',
    context.canonicalDataRoot,
  );
  if (!read.ok) return refuse(context, read.reason);
  return { bytes: read.bytes, absolutePath: read.absolutePath };
}

async function readTextReference(
  context: PageContext,
  reference: string,
  baseDirectory: string,
): Promise<{ text: string; absolutePath: string } | null> {
  const read = await readReference(context, reference, baseDirectory);
  if (read === null) return null;
  const text = decodeUtf8(read.bytes);
  if (text === undefined) return refuse(context, 'unsupportedReference');
  return { text: text.replace(/^\uFEFF/, ''), absolutePath: read.absolutePath };
}

async function replaceAsync(
  text: string,
  pattern: RegExp,
  replace: (match: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  let cursor = 0;
  const matcher = new RegExp(pattern.source, pattern.flags);
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    parts.push(text.slice(cursor, match.index), await replace(match));
    cursor = match.index + match[0].length;
    if (match[0].length === 0) matcher.lastIndex += 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

// --------------------------------------------------------------------- CSS

const CSS_STRING_OR_COMMENT =
  /("(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*')|\/\*[\s\S]*?(?:\*\/|$)/g;

function stripCssComments(css: string): string {
  return css.replace(
    CSS_STRING_OR_COMMENT,
    (_match: string, quoted: string | undefined) => quoted ?? '',
  );
}

const CSS_IMPORT =
  /@import\s+(?:url\(\s*(["']?)([^"')]*)\1\s*\)|(["'])([^"']*)\3)\s*([^;]*);?/gi;
const CSS_URL = /url\(\s*(["']?)([^"')]*?)\1\s*\)/gi;
const UNSUPPORTED_IMPORT_CONDITION = /\b(?:layer|supports)\b/i;

async function cssAssetUrl(
  context: PageContext,
  reference: string,
  baseDirectory: string,
): Promise<string | null> {
  if (context.tooLarge) return null;
  const key = referencedPath(reference, baseDirectory, context.folderReal);
  let url = key === null ? undefined : context.assetUrls.get(key);
  if (url === undefined) {
    const read = await readReference(context, reference, baseDirectory);
    if (read === null) return null;
    const mime =
      imageMime(read.bytes) ??
      FONT_EXTENSION_TYPES[extname(read.absolutePath).toLowerCase()];
    if (mime === undefined) return refuse(context, 'unsupportedReference');
    url = `data:${mime};base64,${read.bytes.toString('base64')}`;
    if (key !== null) context.assetUrls.set(key, url);
  }
  const fragment = /#([^#]*)$/.exec(reference.trim())?.[1];
  if (fragment && url.startsWith('data:image/svg+xml;'))
    url = `${url}#${fragment}`;
  return spend(context, url) ? url : null;
}

async function inlineCss(
  context: PageContext,
  css: string,
  cssDirectory: string,
  depth: number,
  stack: readonly string[],
): Promise<string> {
  const imported = await replaceAsync(
    stripCssComments(css),
    CSS_IMPORT,
    async (match) => {
      const reference = match[2] ?? match[4] ?? '';
      if (context.tooLarge || !isRelativeReference(reference)) return match[0];
      const condition = (match[5] ?? '').trim();
      if (
        UNSUPPORTED_IMPORT_CONDITION.test(condition) ||
        depth >= MAX_SHARED_ARTIFACT_SITE_CSS_IMPORT_DEPTH
      ) {
        refuse(context, 'unsupportedReference');
        return match[0];
      }
      const read = await readTextReference(context, reference, cssDirectory);
      if (read === null) return match[0];
      if (stack.includes(read.absolutePath)) return '';
      if (!spend(context, stripCssComments(read.text))) return match[0];
      const inner = await inlineCss(
        context,
        read.text,
        dirname(read.absolutePath),
        depth + 1,
        [...stack, read.absolutePath],
      );
      return condition.length > 0 ? `@media ${condition}{${inner}}` : inner;
    },
  );
  return replaceAsync(imported, CSS_URL, async (match) => {
    const reference = match[2] ?? '';
    if (!isRelativeReference(reference)) return match[0];
    const url = await cssAssetUrl(context, reference, cssDirectory);
    return url === null ? match[0] : `url("${url}")`;
  });
}

// ----------------------------------------------------------------- scripts

const STATIC_IMPORT_FROM =
  /(?:^|[^.\w$])(?:import|export)\b[^;'"`]*?\bfrom\s*(["'])([^"'\n]+)\1/g;
const BARE_IMPORT = /(?:^|[^.\w$])import\s*(["'])([^"'\n]+)\1/g;
const DYNAMIC_IMPORT = /(?:^|[^.\w$])import\s*\(\s*(["'`])([^"'`\n]+)\1/g;

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    (specifier.startsWith('/') && !specifier.startsWith('//'))
  );
}

function importsAnotherFile(script: string): boolean {
  for (const pattern of [STATIC_IMPORT_FROM, BARE_IMPORT, DYNAMIC_IMPORT]) {
    const matcher = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(script)) !== null) {
      if (isRelativeSpecifier(match[2] ?? '')) return true;
    }
  }
  return false;
}

function importMapHasRelativeEntry(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') return isRelativeReference(value);
    if (Array.isArray(value)) return value.some(visit);
    if (typeof value === 'object' && value !== null)
      return Object.values(value).some(visit);
    return false;
  };
  return visit(parsed);
}

const SCRIPT_TYPES: ReadonlySet<string> = new Set([
  '',
  'module',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'text/jscript',
  'application/x-javascript',
  'application/x-ecmascript',
]);

function escapeScript(text: string): string {
  return text.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\x21--');
}

function escapeStyle(text: string): string {
  return text.replace(/<\/style/gi, '<\\/style');
}

// ------------------------------------------------------------ tag scanning

const TAG =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'noscript',
]);

function decodeAttribute(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function parseAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const matcher = new RegExp(ATTRIBUTE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(source)) !== null) {
    const name = (match[1] ?? '').toLowerCase();
    if (name.length === 0 || attributes.has(name)) continue;
    attributes.set(
      name,
      decodeAttribute(match[2] ?? match[3] ?? match[4] ?? ''),
    );
  }
  return attributes;
}

function rawTextEnd(html: string, name: string, from: number): number {
  const closer = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
  closer.lastIndex = from;
  const match = closer.exec(html);
  return match === null ? -1 : match.index;
}

function closingTagEnd(html: string, from: number): number {
  const end = html.indexOf('>', from);
  return end === -1 ? html.length : end + 1;
}

async function inlinePageAssets(
  context: PageContext,
  html: string,
  pageDirectory: string,
): Promise<string> {
  const parts: string[] = [];
  const deferred: string[] = [];
  const matcher = new RegExp(TAG.source, 'g');
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(html)) !== null) {
    if (context.tooLarge) break;
    const name = (match[2] ?? '').toLowerCase();
    if (name.length === 0 || match[1] === '/') continue;
    const tagEnd = match.index + match[0].length;
    const attributes = parseAttributes(match[3] ?? '');

    if (name === 'base') {
      parts.push(html.slice(cursor, match.index));
      cursor = tagEnd;
      continue;
    }

    if (name === 'link') {
      const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
      const href = attributes.get('href') ?? '';
      if (!rel.includes('stylesheet') || !isRelativeReference(href)) continue;
      const read = await readTextReference(context, href, pageDirectory);
      if (read === null || !spend(context, stripCssComments(read.text)))
        continue;
      const css = await inlineCss(
        context,
        read.text,
        dirname(read.absolutePath),
        0,
        [read.absolutePath],
      );
      const media = attributes.get('media');
      parts.push(
        html.slice(cursor, match.index),
        `<style${media === undefined ? '' : ` media="${escapeAttribute(media)}"`}>${escapeStyle(css)}</style>`,
      );
      cursor = tagEnd;
      continue;
    }

    if (!RAW_TEXT_ELEMENTS.has(name)) continue;
    const bodyEnd = rawTextEnd(html, name, tagEnd);
    const elementEnd =
      bodyEnd === -1 ? html.length : closingTagEnd(html, bodyEnd);
    matcher.lastIndex = elementEnd;
    if (name === 'style' && bodyEnd !== -1) {
      const body = html.slice(tagEnd, bodyEnd);
      const css = await inlineCss(context, body, pageDirectory, 0, []);
      if (css !== stripCssComments(body)) {
        parts.push(html.slice(cursor, tagEnd), escapeStyle(css));
        cursor = bodyEnd;
      }
      continue;
    }
    if (name !== 'script') continue;

    const type = (attributes.get('type') ?? '').trim().toLowerCase();
    const body = html.slice(tagEnd, bodyEnd === -1 ? html.length : bodyEnd);
    if (type === 'importmap') {
      if (importMapHasRelativeEntry(body)) refuse(context, 'moduleImport');
      continue;
    }
    if (!SCRIPT_TYPES.has(type)) continue;
    const src = attributes.get('src');
    if (src === undefined || !isRelativeReference(src)) {
      if (importsAnotherFile(body)) refuse(context, 'moduleImport');
      continue;
    }
    const read = await readTextReference(context, src, pageDirectory);
    if (read === null || !spend(context, read.text)) continue;
    if (importsAnotherFile(read.text)) {
      refuse(context, 'moduleImport');
      continue;
    }
    const inlined = `<script${type === '' ? '' : ` type="${escapeAttribute(type)}"`}>${escapeScript(read.text)}</script>`;
    parts.push(html.slice(cursor, match.index));
    cursor = elementEnd;
    if (
      attributes.has('defer') &&
      !attributes.has('async') &&
      type !== 'module'
    ) {
      deferred.push(inlined);
    } else {
      parts.push(inlined);
    }
  }
  parts.push(html.slice(cursor));
  const prepared = parts.join('');
  if (deferred.length === 0) return prepared;
  const bodyClose = prepared.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return bodyClose === -1
    ? `${prepared}${deferred.join('')}`
    : `${prepared.slice(0, bodyClose)}${deferred.join('')}${prepared.slice(bodyClose)}`;
}

function outsideInlineScripts(html: string): string {
  const parts: string[] = [];
  const matcher = new RegExp(TAG.source, 'g');
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(html)) !== null) {
    if (match[1] === '/' || (match[2] ?? '').toLowerCase() !== 'script')
      continue;
    const tagEnd = match.index + match[0].length;
    const bodyEnd = rawTextEnd(html, 'script', tagEnd);
    parts.push(html.slice(cursor, tagEnd));
    cursor = bodyEnd === -1 ? html.length : bodyEnd;
    matcher.lastIndex = cursor;
  }
  parts.push(html.slice(cursor));
  return parts.join('');
}

const SCRIPT_ONLY_SKIPPED_REASONS: ReadonlySet<ConfinedReadFailure> = new Set([
  'referenceNotFound',
  'referenceOutsideFolder',
  'unsupportedReference',
]);

function writtenAsImageReference(text: string, candidate: string): boolean {
  const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(["'\`])${escaped}\\1|url\\(\\s*${escaped}\\s*\\)`,
    'i',
  ).test(text);
}

async function classifyUnreadableImage(
  context: PageContext,
  candidate: string,
  pageDirectory: string,
): Promise<ConfinedReadFailure> {
  if (/^[\\/]/.test(candidate) || isAbsolute(candidate))
    return 'unsupportedReference';
  const read = await readConfined(
    resolve(pageDirectory, candidate),
    context.folderReal,
    MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES,
    'assetLimitExceeded',
    context.canonicalDataRoot,
  );
  if (!read.ok) return read.reason;
  return imageMime(read.bytes) === undefined
    ? 'unsupportedReference'
    : 'tooLarge';
}

async function preparePage(
  folderReal: string,
  canonicalDataRoot: string,
  page: string,
  html: string,
  budget: number,
): Promise<string> {
  const context: PageContext = {
    folderReal,
    canonicalDataRoot,
    refusals: [],
    tooLarge: false,
    budget,
    assetUrls: new Map(),
  };
  const pageDirectory = dirname(join(folderReal, ...page.split('/')));
  const inlined = await inlineConfinedVisualImages(html, pageDirectory, {
    unresolved: 'report',
    maxPreparedBytes: Math.max(1, budget),
    roots: { paths: [folderReal] },
    canonicalDataRoot,
  });
  let withImages = html;
  if (!inlined.ok) {
    refuse(
      context,
      inlined.reason === 'tooManyImages'
        ? 'assetLimitExceeded'
        : inlined.reason === 'tooLarge'
          ? 'tooLarge'
          : 'unsupportedReference',
    );
  } else {
    const outside = outsideInlineScripts(html);
    for (const candidate of inlined.value.unresolvedImagePaths) {
      const reason = await classifyUnreadableImage(
        context,
        candidate,
        pageDirectory,
      );
      if (
        SCRIPT_ONLY_SKIPPED_REASONS.has(reason) &&
        !writtenAsImageReference(outside, candidate)
      )
        continue;
      refuse(context, reason);
    }
    withImages = inlined.value.html;
  }
  context.budget = budget - Buffer.byteLength(withImages, 'utf8');
  const prepared = context.tooLarge
    ? withImages
    : await inlinePageAssets(context, withImages, pageDirectory);
  const [first] = [...context.refusals].sort(
    (left, right) => reasonOrder(left) - reasonOrder(right),
  );
  if (first !== undefined) throw sharedArtifactSiteRefusalError(first, page);
  if (context.tooLarge) throw sharedArtifactTooLargeError();
  return stripHttpEquivMetaTags(prepared);
}

// ------------------------------------------------------------------- entry

export interface PreparedDaemonSiteArtifact {
  readonly kind: 'site';
  readonly mediaType: typeof SHARED_ARTIFACT_SITE_MEDIA_TYPE;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly entryPageHtml?: string;
}

/**
 * Prepares a confirmed folder as a deterministic `site` bundle.
 */
export async function prepareDaemonWorkspaceFolder(
  folder: ResolvedDaemonWorkspaceFolder,
  canonicalDataRoot: string,
): Promise<PreparedDaemonSiteArtifact> {
  await requireDaemonFolderEntry(folder, canonicalDataRoot);
  const paths = checkPagePaths(await walkPages(folder.folderReal));

  const sources: { path: string; html: string }[] = [];
  let rawTotal = 0;
  for (const pagePath of paths) {
    const read = await readConfined(
      join(folder.folderReal, ...pagePath.split('/')),
      folder.folderReal,
      MAX_SHARED_ARTIFACT_BYTES,
      'tooLarge',
      canonicalDataRoot,
    );
    if (!read.ok) {
      if (read.reason === 'tooLarge') throw sharedArtifactTooLargeError();
      if (read.reason === 'referenceOutsideFolder')
        throw sharedArtifactSiteRefusalError(
          'referenceOutsideFolder',
          pagePath,
        );
      throw sharedArtifactNotFoundError();
    }
    rawTotal += read.bytes.byteLength;
    if (rawTotal > MAX_SHARED_ARTIFACT_BYTES)
      throw sharedArtifactTooLargeError();
    const decoded = decodeUtf8(read.bytes);
    if (decoded === undefined)
      throw sharedArtifactSiteRefusalError('invalidPageEncoding', pagePath);
    const html = decoded.replace(/^\uFEFF/, '');
    if (!isVisualText(html))
      throw sharedArtifactSiteRefusalError('invalidPageEncoding', pagePath);
    sources.push({ path: pagePath, html });
  }

  const pages: SharedArtifactSitePage[] = [];
  let preparedTotal = 0;
  for (const page of sources) {
    const html = await preparePage(
      folder.folderReal,
      canonicalDataRoot,
      page.path,
      page.html,
      MAX_SHARED_ARTIFACT_BYTES - preparedTotal,
    );
    preparedTotal += Buffer.byteLength(html, 'utf8');
    if (preparedTotal > MAX_SHARED_ARTIFACT_BYTES)
      throw sharedArtifactTooLargeError();
    pages.push({ path: page.path, html });
  }

  const text = serializeSharedArtifactSiteBundle(pages);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES)
    throw sharedArtifactTooLargeError();
  if (!parseSharedArtifactSiteBundle(text).ok)
    throw sharedArtifactUnsupportedError();
  const entry = pages.find(
    (page) => page.path === SHARED_ARTIFACT_SITE_ENTRY_PATH,
  );
  return {
    kind: 'site',
    mediaType: SHARED_ARTIFACT_SITE_MEDIA_TYPE,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(entry === undefined ? {} : { entryPageHtml: entry.html }),
  };
}
