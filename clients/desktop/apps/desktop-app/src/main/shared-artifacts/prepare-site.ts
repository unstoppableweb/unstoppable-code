import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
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
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import { SHARED_ARTIFACT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { AGENT_VISUAL_STRIPPED_HTTP_EQUIV } from '@canopy/ui-shared/lib/agent-visual-html';
import { stripHttpEquivMetaTags } from '@canopy/ui-shared/lib/strip-http-equiv-meta';
import { openAuthorizedRegularFile } from '../lib/authorized-file-open';
import { validateId } from '../lib/validation';
import {
  imageMime,
  inlineVisualImages,
  isVisualText,
} from '../canopy-tools/prepare-visual-html';
import { resolveRemoteControlFileTarget } from '../services/files-service';
import {
  sharedArtifactFailure,
  sharedArtifactSiteRefusal,
} from './hosted-client';

/**
 * Site preparation in main (CAN-8079, docs/shared-artifacts.md). A
 * `workspaceFolder` locator names a folder with a top-level `index.html`;
 * every `.html` file under it is a page. Each page is prepared like a chat
 * visual (images inlined, http-equiv metas stripped) and also gets its
 * relative stylesheets and scripts inlined, so a page needs nothing at
 * runtime. The result is one deterministic bundle document of kind `site`.
 *
 * Refusals are `unsupportedContent` with a local detail (and the failing
 * page), checked in `SHARED_ARTIFACT_SITE_REFUSAL_REASONS` order: the folder
 * checks first, then pages in sorted path order, each page reporting its
 * earliest refusal in that order, then `tooLarge`. The same folder always
 * gives the same refusal.
 *
 * Like the single-file preparation, this is for correctness and defense in
 * depth, not a trust boundary: the viewer's sandbox keeps pages inert.
 */

export type WorkspaceFolderSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFolder' }
>;

/** Entries the folder walk reads before refusing (`folderTooLarge`). */
export const MAX_SHARED_ARTIFACT_SITE_FOLDER_ENTRIES = 2000;
/** Folder levels below the shared folder the walk descends. */
export const MAX_SHARED_ARTIFACT_SITE_FOLDER_DEPTH = 8;
/** Per inlined stylesheet, script, font or CSS image, as for chat images. */
export const MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES = 2 * 1024 * 1024;
/** Nested `@import` levels inlined before refusing. */
export const MAX_SHARED_ARTIFACT_SITE_CSS_IMPORT_DEPTH = 4;

/** Folders never searched for pages; assets inside them can still be inlined. */
const SKIPPED_FOLDER_NAMES: ReadonlySet<string> = new Set(['node_modules']);

const FONT_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const tooLarge = (): Error =>
  sharedArtifactFailure(
    'failed_precondition',
    SHARED_ARTIFACT_ERROR_CODES.tooLarge,
  );
const unsupported = (): Error =>
  sharedArtifactFailure(
    'invalid_argument',
    SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
  );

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

function isInside(path: string, root: string): boolean {
  const inside = relative(root, path);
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

// -------------------------------------------------------------- resolution

export interface ResolvedWorkspaceFolder {
  readonly rootReal: string;
  readonly rootId: string;
  /** As requested, `/`-separated, never empty. */
  readonly relativePath: string;
  /** The folder with symlinks resolved, strictly inside `rootReal`. */
  readonly folderReal: string;
}

/**
 * Resolves a folder locator through the files service, as a file locator
 * resolves, and requires a directory strictly inside the worktree root. The
 * root itself can't be shared as a site (R4).
 */
export async function resolveWorkspaceFolder(
  source: WorkspaceFolderSource,
): Promise<ResolvedWorkspaceFolder> {
  try {
    validateId(source.projectId, 'projectId');
    validateId(source.worktreeId, 'worktreeId');
  } catch {
    throw sharedArtifactFailure('invalid_argument');
  }
  // Another person's shared folder is not this person's to publish.
  if (source.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw unsupported();
  let target: Awaited<ReturnType<typeof resolveRemoteControlFileTarget>>;
  try {
    target = await resolveRemoteControlFileTarget({
      projectId: source.projectId,
      worktreeId: source.worktreeId,
      ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
      ...(source.fileRootLocalId === undefined
        ? {}
        : { fileRootLocalId: source.fileRootLocalId }),
      relativePath: source.relativePath,
    });
  } catch {
    // An unknown root, an ambiguous one, or a path with `..` segments.
    throw sharedArtifactFailure('not_found');
  }
  if (!target.relativePath) throw unsupported();
  let folderReal: string;
  try {
    folderReal = await realpath(target.joinedAbsolutePath);
  } catch {
    throw sharedArtifactFailure('not_found');
  }
  if (folderReal === target.rootReal) throw unsupported();
  if (!isInside(folderReal, target.rootReal))
    throw sharedArtifactSiteRefusal('referenceOutsideFolder');
  let isDirectory = false;
  try {
    isDirectory = (await stat(folderReal)).isDirectory();
  } catch {
    throw sharedArtifactFailure('not_found');
  }
  if (!isDirectory) throw unsupported();
  return {
    rootReal: target.rootReal,
    rootId: target.root.repoId,
    relativePath: target.relativePath,
    folderReal,
  };
}

/** The folder's path inside its root with symlinks resolved, `/`-separated. */
export function canonicalFolderRelativePath(
  folder: ResolvedWorkspaceFolder,
): string {
  return relative(folder.rootReal, folder.folderReal).split(sep).join('/');
}

async function requireEntry(folder: ResolvedWorkspaceFolder): Promise<void> {
  try {
    const entry = await stat(
      join(folder.folderReal, SHARED_ARTIFACT_SITE_ENTRY_PATH),
    );
    if (entry.isFile()) return;
  } catch {
    // Missing or unreadable: refused below.
  }
  throw sharedArtifactSiteRefusal('entryMissing');
}

/**
 * Confirms a folder source: a directory strictly inside its root with a
 * regular top-level `index.html`. Reads no page.
 */
export async function confirmWorkspaceFolderSource(
  source: WorkspaceFolderSource,
): Promise<ResolvedWorkspaceFolder> {
  const folder = await resolveWorkspaceFolder(source);
  await requireEntry(folder);
  return folder;
}

// ---------------------------------------------------------------- the walk

interface WalkEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isPageCandidate: boolean;
}

/**
 * Every `.html` file under the folder, as site-relative paths. Directories
 * are read in sorted order. Dot-folders and `node_modules` count as one entry
 * and are not descended; symlinked directories are not followed. Passing a
 * bound refuses: the walk never returns a partial site.
 */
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
        // A symlinked file is a page candidate; its confined read refuses one
        // that leaves the folder.
        isPageCandidate:
          (dirent.isFile() || dirent.isSymbolicLink()) &&
          dirent.name.endsWith('.html'),
      }));
    } catch {
      throw sharedArtifactFailure('not_found');
    }
    listed.sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of listed) {
      entries += 1;
      if (entries > MAX_SHARED_ARTIFACT_SITE_FOLDER_ENTRIES)
        throw sharedArtifactSiteRefusal('folderTooLarge');
      if (entry.isDirectory) {
        if (entry.name.startsWith('.') || SKIPPED_FOLDER_NAMES.has(entry.name))
          continue;
        if (segments.length + 1 > MAX_SHARED_ARTIFACT_SITE_FOLDER_DEPTH)
          throw sharedArtifactSiteRefusal('folderTooLarge');
        await visit(join(directory, entry.name), [...segments, entry.name]);
      } else if (entry.isPageCandidate) {
        pages.push([...segments, entry.name].join('/'));
      }
    }
  };
  await visit(folderReal, []);
  return pages;
}

/** Normalized, sorted page paths; refuses too many and bad or colliding paths. */
function checkPagePaths(found: readonly string[]): string[] {
  if (found.length > MAX_SHARED_ARTIFACT_SITE_PAGES)
    throw sharedArtifactSiteRefusal('tooManyPages');
  const paths: string[] = [];
  const folded = new Set<string>();
  for (const raw of found) {
    const path = normalizeSharedArtifactSitePagePath(raw);
    // A path the normalizer can't name is reported without a page.
    if (path === null) throw sharedArtifactSiteRefusal('invalidPagePath');
    const key = path.toLowerCase();
    if (folded.has(key))
      throw sharedArtifactSiteRefusal('invalidPagePath', path);
    folded.add(key);
    paths.push(path);
  }
  return paths.sort(compareCodeUnits);
}

// ------------------------------------------------------------ confined reads

type ConfinedReadFailure = SharedArtifactSiteRefusalReason | 'tooLarge';

type ConfinedRead =
  | { readonly ok: true; readonly bytes: Buffer; readonly absolutePath: string }
  | { readonly ok: false; readonly reason: ConfinedReadFailure };

/**
 * Reads a regular file confined to the shared folder (symlinks resolved), at
 * most `maxBytes`. A file that resolves outside the folder is
 * `referenceOutsideFolder`, a missing one `referenceNotFound`.
 */
async function readConfined(
  absolutePath: string,
  folderReal: string,
  maxBytes: number,
  overLimit: ConfinedReadFailure,
): Promise<ConfinedRead> {
  if (!isInside(absolutePath, folderReal))
    return { ok: false, reason: 'referenceOutsideFolder' };
  let real: string;
  try {
    real = await realpath(absolutePath);
  } catch (error) {
    return {
      ok: false,
      reason:
        hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')
          ? 'referenceNotFound'
          : 'unsupportedReference',
    };
  }
  if (!isInside(real, folderReal))
    return { ok: false, reason: 'referenceOutsideFolder' };
  let opened: Awaited<ReturnType<typeof openAuthorizedRegularFile>>;
  try {
    opened = await openAuthorizedRegularFile(real, { paths: [folderReal] });
  } catch {
    // A directory, a device, or a file that changed in between.
    return { ok: false, reason: 'unsupportedReference' };
  }
  try {
    if (opened.fileStat.size > maxBytes)
      return { ok: false, reason: overLimit };
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= maxBytes) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, maxBytes + 1 - size),
      );
      const { bytesRead } = await opened.fileHandle.read(
        chunk,
        0,
        chunk.length,
        null,
      );
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    if (size > maxBytes) return { ok: false, reason: overLimit };
    return {
      ok: true,
      bytes: Buffer.concat(chunks, size),
      absolutePath: opened.absolutePath,
    };
  } finally {
    await opened.fileHandle.close();
  }
}

// -------------------------------------------------------------- references

/** A reference this preparation may inline: no scheme, not `//host`, not `#…`. */
function isRelativeReference(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.startsWith('#') &&
    !trimmed.startsWith('//') &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  );
}

/**
 * The file a relative reference names: query and fragment stripped,
 * percent-decoded, resolved against `baseDirectory`, or against the shared
 * folder for a root-absolute reference (R10). Null when it can't be decoded.
 */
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

/** One page's preparation state: refusals are collected, then ranked. */
interface PageContext {
  readonly folderReal: string;
  readonly refusals: SharedArtifactSiteRefusalReason[];
  tooLarge: boolean;
  /** Bytes the page may still grow by before it is `tooLarge`. */
  budget: number;
  /** CSS data URLs by resolved path, so a repeated `url()` reads once. */
  readonly assetUrls: Map<string, string>;
}

function refuse(context: PageContext, reason: ConfinedReadFailure): null {
  if (reason === 'tooLarge') context.tooLarge = true;
  else context.refusals.push(reason);
  return null;
}

/**
 * Counts text spliced into the page against its budget. Past the budget the
 * page is `tooLarge` and nothing more is read or spliced, so repeated
 * references can't build an unbounded string in main.
 */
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
  const path = referencedPath(reference, baseDirectory, context.folderReal);
  if (path === null) return refuse(context, 'unsupportedReference');
  const read = await readConfined(
    path,
    context.folderReal,
    MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES,
    'assetLimitExceeded',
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
  return { text: text.replace(/^﻿/, ''), absolutePath: read.absolutePath };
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

// A quoted string is matched first and kept, so a `/*` inside one is not a comment.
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

/** A data URL for a CSS image or font, or null when refused. */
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
  // An SVG reference keeps its fragment (`filters.svg#blur`, a sprite's
  // `#icon`), which the data URL still resolves.
  const fragment = /#([^#]*)$/.exec(reference.trim())?.[1];
  if (fragment && url.startsWith('data:image/svg+xml;'))
    url = `${url}#${fragment}`;
  return spend(context, url) ? url : null;
}

/**
 * Inlines a stylesheet's relative `@import`s (depth-bounded, cycle-safe; a
 * media condition becomes an `@media` wrapper) and relative `url()` images
 * and fonts, resolved against the stylesheet's own directory.
 */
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
      // A cycle imports nothing the second time.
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

/** Static and best effort: an import or re-export of another file. */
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

/** `<\/` and `<\x21` keep the text's meaning in strings, templates and regexes. */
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

/** Lower-case attribute names to their first value; a bare attribute is ''. */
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

/** Where `</name` closes a raw-text element whose body starts at `from`. */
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

/**
 * Removes `<base>`, inlines relative stylesheets and scripts, and checks
 * every script for imports of other files. Inlined `defer` classic scripts
 * move to the end of the body, in document order.
 */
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
      // The viewer resolves links against the page's own path.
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
      // The page's own styles: relative imports and fonts resolve against
      // the page (relative images are already inlined).
      const body = html.slice(tagEnd, bodyEnd);
      const css = await inlineCss(context, body, pageDirectory, 0, []);
      // Rewritten only when something was inlined; otherwise kept as written.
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
    // An inline classic script ignores `defer`; module scripts defer anyway.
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

/** The page with its inline `<script>` bodies left out. */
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

/** Unreadable-image refusals that don't apply to a name only a script uses. */
const SCRIPT_ONLY_SKIPPED_REASONS: ReadonlySet<ConfinedReadFailure> = new Set([
  'referenceNotFound',
  'referenceOutsideFolder',
  'unsupportedReference',
]);

/** Whether `text` holds `candidate` the way the image inliner matches it. */
function writtenAsImageReference(text: string, candidate: string): boolean {
  const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(["'\`])${escaped}\\1|url\\(\\s*${escaped}\\s*\\)`,
    'i',
  ).test(text);
}

/** Maps an image the visual inliner couldn't read to its refusal. */
async function classifyUnreadableImage(
  context: PageContext,
  candidate: string,
  pageDirectory: string,
): Promise<ConfinedReadFailure> {
  // The visual inliner reads a root-absolute path as a host path, so it
  // never resolves against the site root (a documented limitation).
  if (/^[\\/]/.test(candidate) || isAbsolute(candidate))
    return 'unsupportedReference';
  const read = await readConfined(
    resolve(pageDirectory, candidate),
    context.folderReal,
    MAX_SHARED_ARTIFACT_SITE_ASSET_BYTES,
    'assetLimitExceeded',
  );
  if (!read.ok) return read.reason;
  // Readable, inside the folder and within the image cap: either not an
  // image, or the inliner ran out of the document's byte budget.
  return imageMime(read.bytes) === undefined
    ? 'unsupportedReference'
    : 'tooLarge';
}

async function preparePage(
  scope: { projectId: string; worktreeId: string },
  folderReal: string,
  page: string,
  html: string,
  budget: number,
): Promise<string> {
  const context: PageContext = {
    folderReal,
    refusals: [],
    tooLarge: false,
    budget,
    assetUrls: new Map(),
  };
  const pageDirectory = dirname(join(folderReal, ...page.split('/')));
  // Images resolve against the page's directory and only inside the shared
  // folder. `report` lets each unread image be classified on its own. They
  // are inlined before stylesheets and scripts, so a string in an inlined
  // script that merely ends in `.png` is never read as an image.
  const inlined = await inlineVisualImages(
    html,
    { scope, cwd: pageDirectory },
    {
      unresolved: 'report',
      maxPreparedBytes: Math.max(1, budget),
      roots: { paths: [folderReal] },
    },
  );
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
      // A string in an inline script that only looks like an image path
      // (`` `photos/${n}.jpg` ``, `'.png'`, `"/logo.png"`) names no file the
      // folder can inline: left as written. Written anywhere else on the page,
      // the same name is still refused.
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
  if (first !== undefined) throw sharedArtifactSiteRefusal(first, page);
  if (context.tooLarge) throw tooLarge();
  return stripHttpEquivMetaTags(prepared, AGENT_VISUAL_STRIPPED_HTTP_EQUIV);
}

// ------------------------------------------------------------------- entry

export interface PreparedSharedArtifactSite {
  readonly kind: 'site';
  readonly mediaType: typeof SHARED_ARTIFACT_SITE_MEDIA_TYPE;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/**
 * Prepares a folder as a site bundle. Throws a typed failure: a site refusal
 * (`unsupportedContent` with its detail and page), `tooLarge`, or
 * `not_found`.
 */
export async function prepareWorkspaceFolder(
  source: WorkspaceFolderSource,
): Promise<PreparedSharedArtifactSite> {
  const folder = await confirmWorkspaceFolderSource(source);
  const paths = checkPagePaths(await walkPages(folder.folderReal));

  // Read every page once, refusing invalid UTF-8 before preparing any.
  const sources: { path: string; html: string }[] = [];
  let rawTotal = 0;
  for (const path of paths) {
    const read = await readConfined(
      join(folder.folderReal, ...path.split('/')),
      folder.folderReal,
      MAX_SHARED_ARTIFACT_BYTES,
      'tooLarge',
    );
    if (!read.ok) {
      if (read.reason === 'tooLarge') throw tooLarge();
      // A page that is a symlink out of the folder is refused, not skipped.
      if (read.reason === 'referenceOutsideFolder')
        throw sharedArtifactSiteRefusal('referenceOutsideFolder', path);
      // Removed or replaced since the walk.
      throw sharedArtifactFailure('not_found');
    }
    rawTotal += read.bytes.byteLength;
    // An early exit only: the binding check is on the serialized bundle.
    if (rawTotal > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
    const decoded = decodeUtf8(read.bytes);
    if (decoded === undefined)
      throw sharedArtifactSiteRefusal('invalidPageEncoding', path);
    const html = decoded.replace(/^﻿/, '');
    if (!isVisualText(html))
      throw sharedArtifactSiteRefusal('invalidPageEncoding', path);
    sources.push({ path, html });
  }

  const scope = { projectId: source.projectId, worktreeId: source.worktreeId };
  const pages: SharedArtifactSitePage[] = [];
  let preparedTotal = 0;
  for (const page of sources) {
    const html = await preparePage(
      scope,
      folder.folderReal,
      page.path,
      page.html,
      MAX_SHARED_ARTIFACT_BYTES - preparedTotal,
    );
    preparedTotal += Buffer.byteLength(html, 'utf8');
    if (preparedTotal > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
    pages.push({ path: page.path, html });
  }

  const text = serializeSharedArtifactSiteBundle(pages);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw tooLarge();
  // The server's own check, so a bad bundle never reaches the upload route,
  // which would answer 422 and read as `conflict`.
  if (!parseSharedArtifactSiteBundle(text).ok) throw unsupported();
  const entry = pages.find(
    (page) => page.path === SHARED_ARTIFACT_SITE_ENTRY_PATH,
  );
  return {
    kind: 'site',
    mediaType: SHARED_ARTIFACT_SITE_MEDIA_TYPE,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    // The poster shows the entry page's first screen (CAN-8231), without
    // parsing the bundle again.
    ...(entry === undefined ? {} : { posterHtml: entry.html }),
  };
}
