import { lstat, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import {
  basename,
  isAbsolute,
  join,
  parse,
  posix,
  relative,
  sep,
  win32,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH,
  type WorkerFilesystemLinkResolveMode,
  type WorkerFilesystemLinkResolveResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { hasGitPathSegment } from './directory-reader';
import type { FilesystemRoot } from './root-catalog';
import { isSafeFilesystemRelativePath } from './relative-path';

export type FilesystemLinkFailure =
  | 'notFound'
  | 'ambiguous'
  | 'outsideRoots'
  | 'symlinkEscape'
  | 'unsupported';

const FAILURES: Readonly<
  Record<
    FilesystemLinkFailure,
    { kind: CanopyOperationError['payload']['kind']; message: string }
  >
> = {
  notFound: {
    kind: 'not_found',
    message: 'The link target does not exist.',
  },
  ambiguous: {
    kind: 'failed_precondition',
    message: 'The link matches a file in more than one root.',
  },
  outsideRoots: {
    kind: 'not_found',
    message: 'The link target is outside the workspace roots.',
  },
  symlinkEscape: {
    kind: 'not_found',
    message: 'The link target is a symlink that leaves its root.',
  },
  unsupported: {
    kind: 'invalid_argument',
    message: 'The link is not a workspace file link.',
  },
};

export function filesystemLinkError(
  reason: FilesystemLinkFailure,
): CanopyOperationError {
  const failure = FAILURES[reason];
  return new CanopyOperationError({
    kind: failure.kind,
    code: `worker.filesystem.link.${reason}`,
    message: failure.message,
    retry: { kind: 'never' },
  });
}

export interface FilesystemLinkIo {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<Stats>;
  lstat(path: string): Promise<Stats>;
}

const NODE_IO: FilesystemLinkIo = {
  realpath: (path) => realpath(path),
  stat: (path) => stat(path),
  lstat: (path) => lstat(path),
};

export type FilesystemLinkRoot = Pick<
  FilesystemRoot,
  'id' | 'name' | 'absolutePath'
>;

export type FilesystemLinkBase =
  | { kind: 'root'; fileRootId: string; relativePath: string }
  | { kind: 'host'; absolutePath: string };

export interface FilesystemLinkResolveInput {
  readonly roots: readonly FilesystemLinkRoot[];
  readonly mode: WorkerFilesystemLinkResolveMode;
  readonly href: string;
  readonly base?: FilesystemLinkBase;
  readonly io?: FilesystemLinkIo;
  readonly spelledInsideRootsOnly?: boolean;
  readonly signal?: AbortSignal;
}

export interface FilesystemLinkResolved {
  readonly result: WorkerFilesystemLinkResolveResult;
  readonly rootAbsolutePath: string;
}

function isPathInsideRoot(pathValue: string, rootPath: string): boolean {
  return pathValue === rootPath || pathValue.startsWith(`${rootPath}${sep}`);
}

function toPortableRelative(rootReal: string, targetReal: string): string {
  return relative(rootReal, targetReal).split(sep).join('/');
}

function createFileUrlFromAbsolutePath(pathValue: string): URL {
  return pathToFileURL(pathValue, {
    windows:
      /^[a-zA-Z]:[\\/]/.test(pathValue) ||
      pathValue.startsWith('\\\\') ||
      pathValue.startsWith('//'),
  });
}

export function fileUrlToAbsolutePath(url: URL): string {
  const pathname = decodeURIComponent(url.pathname);
  if (/^\/[a-zA-Z]:($|\/)/.test(pathname)) {
    return pathname.slice(1);
  }
  return url.host ? `//${url.host}${pathname}` : pathname;
}

export function markdownLinkCandidatePath(
  baseAbsolutePath: string,
  href: string,
  roots: readonly Pick<FilesystemLinkRoot, 'id' | 'name' | 'absolutePath'>[],
): string | null {
  if (href.length === 0 || href.startsWith('#') || href.startsWith('//')) {
    return null;
  }
  try {
    const normalizedHref = href.replace(/\\/g, '/');
    const [firstSegment, ...remainingSegments] = normalizedHref.split('/');
    if (
      firstSegment &&
      remainingSegments.length > 0 &&
      !firstSegment.includes(':') &&
      !normalizedHref.startsWith('/')
    ) {
      const matchingRoot = roots.find(
        (root) => root.name === firstSegment || root.id === firstSegment,
      );
      if (matchingRoot) {
        const lastIndex = remainingSegments.length - 1;
        const targetSegments = remainingSegments.map((segment, index) =>
          decodeURIComponent(
            index === lastIndex ? segment.replace(/[?#].*$/, '') : segment,
          ),
        );
        return join(matchingRoot.absolutePath, ...targetSegments);
      }
    }
    const resolvedUrl = new URL(
      href,
      createFileUrlFromAbsolutePath(baseAbsolutePath),
    );
    if (resolvedUrl.protocol !== 'file:') return null;
    return fileUrlToAbsolutePath(resolvedUrl);
  } catch {
    return null;
  }
}

export type TranscriptLinkTarget =
  | { ok: true; absolute: boolean; path: string }
  | { ok: false; reason: 'unsupported' | 'outsideRoots' };

function normalizeTranscriptRelativePath(
  value: string,
):
  | { ok: true; path: string }
  | { ok: false; reason: 'unsupported' | 'outsideRoots' } {
  if (win32.isAbsolute(value) || /^[a-zA-Z]:/.test(value))
    return { ok: false, reason: 'unsupported' };
  const normalizedInput = sep === '\\' ? value.replace(/\\/g, '/') : value;
  if (posix.isAbsolute(normalizedInput))
    return { ok: false, reason: 'unsupported' };
  if (normalizedInput.split('/').some((segment) => segment === '..'))
    return { ok: false, reason: 'outsideRoots' };
  const normalized = posix.normalize(normalizedInput);
  return {
    ok: true,
    path:
      normalized === '.' ? '' : normalized.split('/').filter(Boolean).join('/'),
  };
}

export function decodeTranscriptLink(href: string): TranscriptLinkTarget {
  const unsupported: TranscriptLinkTarget = {
    ok: false,
    reason: 'unsupported',
  };
  const trimmed = href.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    trimmed.split('').some((character) => character.charCodeAt(0) < 32)
  ) {
    return unsupported;
  }

  let decoded: string;
  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (
        url.protocol !== 'file:' ||
        (url.hostname && url.hostname !== 'localhost')
      ) {
        return unsupported;
      }
      decoded = fileURLToPath(url);
    } catch {
      return unsupported;
    }
  } else {
    const encodedPath = trimmed.split('#', 1)[0]?.split('?', 1)[0] ?? '';
    if (
      /^[a-z][a-z\d+.-]*:/i.test(encodedPath) &&
      !/^[a-z]:[\\/]/i.test(encodedPath)
    ) {
      return unsupported;
    }
    if (/^[\\/]{2}/.test(encodedPath)) return unsupported;
    try {
      const linkPath =
        posix.isAbsolute(encodedPath) || win32.isAbsolute(encodedPath)
          ? encodedPath
          : encodedPath.replace(/\\/g, '/');
      decoded = decodeURIComponent(linkPath);
    } catch {
      return unsupported;
    }
  }

  if (decoded.length === 0 || decoded.includes('\0')) return unsupported;
  const absolute = posix.isAbsolute(decoded) || win32.isAbsolute(decoded);
  if (absolute) return { ok: true, absolute, path: decoded };
  const normalized = normalizeTranscriptRelativePath(decoded);
  if (!normalized.ok) return normalized;
  if (!normalized.path) return unsupported;
  return { ok: true, absolute, path: normalized.path };
}

function fileUrlClimbs(href: string): boolean {
  const trimmed = href.trim();
  if (!/^file:/i.test(trimmed)) return false;
  const path = (trimmed.split(/[?#]/, 1)[0] ?? '').replace(
    /^file:(?:[\\/]{2}[^\\/]*)?/i,
    '',
  );
  return path.split(/[\\/]/).some((segment) => {
    try {
      return decodeURIComponent(segment) === '..';
    } catch {
      return false;
    }
  });
}

function trimTrailingSeparators(pathValue: string): string {
  const trimmed = pathValue.replace(/[\\/]+$/, '');
  return trimmed === '' ? pathValue : trimmed;
}

function rootedBasePath(
  roots: readonly FilesystemLinkRoot[],
  base: { fileRootId: string; relativePath: string },
): string {
  const root = roots.find((entry) => entry.id === base.fileRootId);
  if (!root) throw filesystemLinkError('notFound');
  if (
    !isSafeFilesystemRelativePath(
      base.relativePath,
      WORKER_FILESYSTEM_LINK_MAX_PATH_LENGTH,
    )
  )
    throw filesystemLinkError('unsupported');
  return `${trimTrailingSeparators(root.absolutePath)}/${base.relativePath}`;
}

async function resolvedRoots(
  roots: readonly FilesystemLinkRoot[],
  io: FilesystemLinkIo,
): Promise<Array<{ root: FilesystemLinkRoot; real: string } | null>> {
  return Promise.all(
    roots.map(async (root) => {
      try {
        return { root, real: await io.realpath(root.absolutePath) };
      } catch {
        return null;
      }
    }),
  );
}

function comparableSpelling(pathValue: string): string {
  return sep === '\\'
    ? trimTrailingSeparators(pathValue.replace(/\//g, '\\')).toLowerCase()
    : pathValue;
}

type ResolvedRoots = ReadonlyArray<{
  root: FilesystemLinkRoot;
  real: string;
} | null>;

function spelledInside(
  candidate: string,
  realRoots: ResolvedRoots,
  allRoots: readonly FilesystemLinkRoot[],
): 'resolvedRoot' | 'unresolvedRoot' | null {
  const spelled = comparableSpelling(candidate);
  const inside = (rootPath: string): boolean =>
    isPathInsideRoot(spelled, comparableSpelling(rootPath));
  let unresolved = false;
  for (let index = 0; index < allRoots.length; index += 1) {
    const root = allRoots[index];
    if (root === undefined) continue;
    const entry = realRoots[index] ?? null;
    if (entry === null) {
      unresolved ||= inside(root.absolutePath);
      continue;
    }
    if (inside(root.absolutePath) || inside(entry.real)) return 'resolvedRoot';
  }
  return unresolved ? 'unresolvedRoot' : null;
}

interface ExistingPart {
  readonly real: string;
  readonly exists: boolean;
  readonly brokenSymlink: boolean;
}

async function deepestExistingRealpath(
  candidate: string,
  io: FilesystemLinkIo,
  signal: AbortSignal | undefined,
): Promise<ExistingPart | null> {
  const tryRealpath = async (pathValue: string): Promise<string | null> => {
    signal?.throwIfAborted();
    try {
      return await io.realpath(pathValue);
    } catch {
      return null;
    }
  };
  const real = await tryRealpath(candidate);
  if (real !== null) return { real, exists: true, brokenSymlink: false };
  if (!isAbsolute(candidate)) return null;
  const { root } = parse(candidate);
  const ancestors = [root];
  const separator = sep === '\\' ? /[\\/]/ : /\//;
  for (let index = root.length; index < candidate.length; index += 1)
    if (separator.test(candidate.charAt(index)))
      ancestors.push(candidate.slice(0, index));
  let deepest: { real: string; index: number } | null = null;
  let low = 0;
  let high = ancestors.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const resolved = await tryRealpath(ancestors[middle] ?? '');
    if (resolved === null) {
      high = middle - 1;
    } else {
      deepest = { real: resolved, index: middle };
      low = middle + 1;
    }
  }
  if (deepest === null) return null;
  const below = ancestors[deepest.index + 1] ?? candidate;
  let brokenSymlink = false;
  signal?.throwIfAborted();
  try {
    brokenSymlink = (await io.lstat(below)).isSymbolicLink();
  } catch {}
  return { real: deepest.real, exists: false, brokenSymlink };
}

function unownedFailure(
  candidate: string,
  realRoots: ResolvedRoots,
  allRoots: readonly FilesystemLinkRoot[],
): FilesystemLinkFailure {
  switch (spelledInside(candidate, realRoots, allRoots)) {
    case 'resolvedRoot':
      return 'symlinkEscape';
    case 'unresolvedRoot':
      return 'notFound';
    case null:
      return 'outsideRoots';
  }
}

async function resolveMarkdownLink(
  input: FilesystemLinkResolveInput,
  io: FilesystemLinkIo,
): Promise<FilesystemLinkResolved> {
  const { roots, base, href } = input;
  if (!base) throw filesystemLinkError('unsupported');
  const baseAbsolutePath =
    base.kind === 'host' ? base.absolutePath : rootedBasePath(roots, base);
  const candidate = markdownLinkCandidatePath(baseAbsolutePath, href, roots);
  if (candidate === null) throw filesystemLinkError('unsupported');
  if (hasGitPathSegment(candidate)) throw filesystemLinkError('outsideRoots');
  const realRoots = await resolvedRoots(roots, io);
  input.signal?.throwIfAborted();
  if (
    input.spelledInsideRootsOnly &&
    (candidate.split(/[\\/]/).includes('..') ||
      spelledInside(candidate, realRoots, roots) === null)
  )
    throw filesystemLinkError('outsideRoots');
  const existing = await deepestExistingRealpath(candidate, io, input.signal);
  const owner =
    existing === null
      ? undefined
      : realRoots.find(
          (entry) =>
            entry !== null &&
            !hasGitPathSegment(entry.real) &&
            isPathInsideRoot(existing.real, entry.real),
        );
  if (!owner || existing === null)
    throw filesystemLinkError(unownedFailure(candidate, realRoots, roots));
  if (hasGitPathSegment(existing.real))
    throw filesystemLinkError('outsideRoots');
  if (!existing.exists)
    throw filesystemLinkError(
      existing.brokenSymlink ? 'symlinkEscape' : 'notFound',
    );
  const targetReal = existing.real;
  let targetStat: Stats;
  input.signal?.throwIfAborted();
  try {
    targetStat = await io.stat(targetReal);
  } catch {
    throw filesystemLinkError('notFound');
  }
  const kind = targetStat.isDirectory()
    ? 'directory'
    : targetStat.isFile()
      ? 'file'
      : null;
  if (kind === null) throw filesystemLinkError('unsupported');
  return {
    result: {
      fileRootId: owner.root.id,
      relativePath: toPortableRelative(owner.real, targetReal),
      name: basename(targetReal),
      kind,
    },
    rootAbsolutePath: owner.root.absolutePath,
  };
}

async function resolveTranscriptLink(
  input: FilesystemLinkResolveInput,
  io: FilesystemLinkIo,
): Promise<FilesystemLinkResolved> {
  if (input.base) throw filesystemLinkError('unsupported');
  if (input.spelledInsideRootsOnly && fileUrlClimbs(input.href))
    throw filesystemLinkError('outsideRoots');
  const link = decodeTranscriptLink(input.href);
  if (!link.ok) throw filesystemLinkError(link.reason);
  const matches: FilesystemLinkResolved[] = [];
  let escaped = false;
  let notFile = false;
  let checked = false;
  const realRoots = await resolvedRoots(input.roots, io);
  if (
    input.spelledInsideRootsOnly &&
    link.absolute &&
    (link.path.split(/[\\/]/).includes('..') ||
      spelledInside(link.path, realRoots, input.roots) === null)
  )
    throw filesystemLinkError('outsideRoots');
  const insideAnyRoot = (pathValue: string): boolean =>
    realRoots.some(
      (entry) => entry !== null && isPathInsideRoot(pathValue, entry.real),
    );
  for (const entry of realRoots) {
    input.signal?.throwIfAborted();
    if (entry === null) continue;
    checked = true;
    const { root, real: rootReal } = entry;
    const candidate = link.absolute
      ? link.path
      : join(root.absolutePath, ...link.path.split('/'));
    const existing = await deepestExistingRealpath(candidate, io, input.signal);
    if (existing === null) {
      escaped = true;
      continue;
    }
    if (!existing.exists) {
      if (
        existing.brokenSymlink ||
        (link.absolute
          ? !insideAnyRoot(existing.real)
          : !isPathInsideRoot(existing.real, rootReal))
      )
        escaped = true;
      continue;
    }
    const targetReal = existing.real;
    if (!isPathInsideRoot(targetReal, rootReal)) {
      escaped = true;
      continue;
    }
    input.signal?.throwIfAborted();
    try {
      if (!(await io.stat(targetReal)).isFile()) {
        notFile = true;
        continue;
      }
    } catch {
      continue;
    }
    const relativePath = toPortableRelative(rootReal, targetReal);
    if (!relativePath || relativePath.startsWith('../')) continue;
    matches.push({
      result: {
        fileRootId: root.id,
        relativePath,
        name: basename(targetReal),
        kind: 'file',
      },
      rootAbsolutePath: root.absolutePath,
    });
  }
  const [match, ...others] = matches;
  if (match && others.length === 0) return match;
  if (match) throw filesystemLinkError('ambiguous');
  if (notFile) throw filesystemLinkError('unsupported');
  if (link.absolute && (escaped || !checked))
    throw filesystemLinkError(
      unownedFailure(link.path, realRoots, input.roots),
    );
  throw filesystemLinkError(escaped ? 'symlinkEscape' : 'notFound');
}

export async function resolveFilesystemLink(
  input: FilesystemLinkResolveInput,
): Promise<FilesystemLinkResolved> {
  const io = input.io ?? NODE_IO;
  return input.mode === 'markdown'
    ? resolveMarkdownLink(input, io)
    : resolveTranscriptLink(input, io);
}
