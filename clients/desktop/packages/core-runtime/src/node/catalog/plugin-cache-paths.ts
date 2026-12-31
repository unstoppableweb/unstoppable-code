import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  WORKER_CATALOG_CACHE_PATH_KEY_PATTERN,
  WORKER_CATALOG_CACHE_ROOTS,
  type WorkerCatalogCacheRoot,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911 T03: the host-location projection of the plugin catalog documents
 * for `worker.catalog.cache.*`. A trusted host replaces each absolute value
 * of a path-named field with a reference to one of the admitted roots plus a
 * confined relative path, and resolves references back against its own
 * spelling of those roots. Electron main encodes before it publishes; the
 * daemon resolves the references against roots it resolves itself. The
 * reply carries no documents.
 */

export type PluginCacheRootPaths = Readonly<
  Partial<Record<WorkerCatalogCacheRoot, string>>
>;

export type PluginCacheRootDigests = Partial<
  Record<WorkerCatalogCacheRoot, string>
>;

/**
 * A path-named value outside every admitted root: the document is not
 * published. `field` names the value for logs; the message never does.
 */
export class PluginCachePathOutsideRootsError extends Error {
  public constructor(public readonly field: string) {
    super(
      "Couldn't save the plugin catalog because one of its folders is outside the folders the background service can write for. The existing file hasn't changed.",
    );
    this.name = 'PluginCachePathOutsideRootsError';
  }
}

/** A reference names a root this host did not resolve, or escapes it. */
export class PluginCachePathReferenceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PluginCachePathReferenceError';
  }
}

export interface PluginCacheProjectionOptions {
  readonly roots: PluginCacheRootPaths;
  /** Defaults to the running host's path flavor. */
  readonly pathApi?: path.PlatformPath;
}

/**
 * Where `value` really is: the real location of its longest existing
 * prefix, with the rest of the path after it. Null when no prefix resolves.
 */
function realLocation(
  value: string,
  realpath: (value: string) => string,
  pathApi: path.PlatformPath,
): string | null {
  let prefix = value;
  const rest: string[] = [];
  for (;;) {
    try {
      return pathApi.join(realpath(prefix), ...rest);
    } catch {
      const parent = pathApi.dirname(prefix);
      if (parent === prefix) return null;
      rest.unshift(pathApi.basename(prefix));
      prefix = parent;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPathKey(key: string | null): boolean {
  return key !== null && WORKER_CATALOG_CACHE_PATH_KEY_PATTERN.test(key);
}

/**
 * The host path a local `file:` source names, read as text: Git treats `#`,
 * `?` and `%` in such a source as literal path characters, so it is never
 * URL-decoded. Only `file:///…` and `file://localhost/…` qualify.
 */
function fileSourcePath(
  value: string,
  pathApi: path.PlatformPath,
): { authority: '' | 'localhost'; hostPath: string } | null {
  const match = /^file:\/\/(localhost)?(\/.*)$/i.exec(value);
  if (match === null) return null;
  const rest = match[2] ?? '';
  return {
    authority: match[1] === undefined ? '' : 'localhost',
    hostPath:
      pathApi === path.win32 && /^\/[A-Za-z]:/.test(rest)
        ? rest.slice(1)
        : rest,
  };
}

/** A root as it is spelled inside a `file:` source. */
function rootSourceText(root: string, pathApi: path.PlatformPath): string {
  return pathApi === path.win32 ? `/${root.replace(/\\/g, '/')}` : root;
}

/** The `file:` source text for a resolved host path, the inverse of {@link fileSourcePath}. */
function fileSourceText(resolved: string, pathApi: path.PlatformPath): string {
  return `file://${rootSourceText(resolved, pathApi)}`;
}

/**
 * Git may percent-decode a local `file:` source: the path with its valid
 * escapes decoded must stay in the same root too. A literal `%` that starts
 * no escape stays as it is. Plain paths are never decoded.
 */
function decodedInside(
  base: string,
  hostPath: string,
  pathApi: path.PlatformPath,
): boolean {
  if (!hostPath.includes('%')) return true;
  return (
    relativeInside(base, pathApi.resolve(gitDecoded(hostPath)), pathApi) !==
    null
  );
}

/** A `file:` source path with its valid escapes decoded, as Git may read it. */
function gitDecoded(hostPath: string): string {
  return hostPath.replace(/%[0-9A-Fa-f]{2}/g, (escape) =>
    String.fromCharCode(Number.parseInt(escape.slice(1), 16)),
  );
}

/**
 * Every host path a path-named value can name, read the way
 * {@link projectPluginCacheHostPaths} reads it: a plain absolute path
 * literally, a local `file:` source both literally and as Git may decode it.
 * Empty when the value names no host path.
 */
export function pluginCacheHostPathsNamed(
  value: string,
  pathApi: path.PlatformPath = path,
): string[] {
  const url = /^file:/i.test(value);
  const hostPath = url
    ? fileSourcePath(value, pathApi)?.hostPath
    : isAbsoluteAnywhere(value)
      ? value
      : undefined;
  if (hostPath === undefined || !pathApi.isAbsolute(hostPath)) return [];
  return url ? [hostPath, gitDecoded(hostPath)] : [hostPath];
}

/**
 * The literal text after `root` in `text`, when `text` spells the root as
 * this host does and continues with a separator; otherwise null.
 */
function literalTail(
  text: string,
  root: string,
  pathApi: path.PlatformPath,
): string | null {
  const win32 = pathApi === path.win32;
  const fold = (value: string): string =>
    win32 ? value.replace(/\//g, '\\').toLowerCase() : value;
  if (!fold(text).startsWith(fold(root))) return null;
  const tail = text.slice(root.length);
  return tail === '' || tail.startsWith('/') || (win32 && tail.startsWith('\\'))
    ? tail
    : null;
}

function isAbsoluteAnywhere(value: string): boolean {
  return (
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:$/.test(value)
  );
}

/** This host's file system, only for its own path flavor. */
function hostRealpath(
  pathApi: path.PlatformPath,
): ((value: string) => string) | null {
  return pathApi === path ? realpathSync.native : null;
}

/**
 * Canonical comparison spelling of a root: where it really is, so a caller
 * and the daemon that spell one folder differently (`/var` and
 * `/private/var`) attest the same root. win32 compares case-insensitively.
 */
function rootSpelling(root: string, pathApi: path.PlatformPath): string {
  const resolved = pathApi.resolve(root);
  const realpath = hostRealpath(pathApi);
  const located =
    (realpath && realLocation(resolved, realpath, pathApi)) ?? resolved;
  return pathApi === path.win32 ? located.toLowerCase() : located;
}

/** The digest a caller attests for one of its own roots. */
export function pluginCacheRootDigest(
  root: string,
  pathApi: path.PlatformPath = path,
): string {
  return createHash('sha256')
    .update(rootSpelling(root, pathApi), 'utf8')
    .digest('hex');
}

function relativeInside(
  root: string,
  candidate: string,
  pathApi: path.PlatformPath,
): string | null {
  const relative = pathApi.relative(pathApi.resolve(root), candidate);
  if (relative === '') return '';
  if (
    relative === '..' ||
    relative.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relative)
  )
    return null;
  return relative.split(pathApi.sep).join('/');
}

/**
 * Replace each absolute path-named value with `{ $hostPath: { root, path } }`
 * against the most specific admitted root that contains it. Returns the
 * projected document and the digests of the roots it used. Throws
 * {@link PluginCachePathOutsideRootsError} for a value under no root.
 */
export function projectPluginCacheHostPaths(
  document: unknown,
  options: PluginCacheProjectionOptions,
): { readonly document: unknown; readonly used: PluginCacheRootDigests } {
  const pathApi = options.pathApi ?? path;
  const realpath = hostRealpath(pathApi);
  const real = (value: string): string | null =>
    realpath === null ? null : realLocation(value, realpath, pathApi);
  // A root is matched as this host spells it and where it really is: a
  // provider may report a path under either (on macOS `/var` and `/tmp` are
  // symlinks into `/private`). Both name the same folder, so neither widens
  // what the background service may write.
  const roots = WORKER_CATALOG_CACHE_ROOTS.flatMap((root) => {
    const configured = options.roots[root];
    if (configured === undefined || configured === '') return [];
    const spelling = pathApi.resolve(configured);
    const digest = pluginCacheRootDigest(spelling, pathApi);
    const located = real(spelling);
    return [
      { root, spelling, digest, alias: false },
      ...(located !== null && located !== spelling
        ? [{ root, spelling: located, digest, alias: true }]
        : []),
    ];
  }).sort((left, right) => right.spelling.length - left.spelling.length);
  const used: PluginCacheRootDigests = {};
  const visit = (node: unknown, key: string | null, at: string): unknown => {
    if (typeof node === 'string') {
      if (!isPathKey(key)) return node;
      // A local `file:` source names a host path too; it keeps its exact
      // spelling, which the plugin service compares as source identity.
      const url = /^file:/i.test(node);
      const source = url ? fileSourcePath(node, pathApi) : null;
      if (url && source === null)
        throw new PluginCachePathOutsideRootsError(at);
      if (!url && !isAbsoluteAnywhere(node)) return node;
      const hostPath = source?.hostPath ?? node;
      if (!pathApi.isAbsolute(hostPath))
        throw new PluginCachePathOutsideRootsError(at);
      const candidate = pathApi.resolve(hostPath);
      const reference = (
        target: string,
        text: string,
      ): Record<string, unknown> | null => {
        for (const { root, spelling, digest, alias } of roots) {
          const relative = relativeInside(spelling, target, pathApi);
          if (
            relative === null ||
            (source !== null && !decodedInside(spelling, hostPath, pathApi))
          )
            continue;
          used[root] = digest;
          // The literal text after the root, as this host spells it or where
          // it really is (`located`), so the host restores the same spelling:
          // install status matches a facet to its listing by exact path.
          const tail =
            source === null
              ? literalTail(text, spelling, pathApi)
              : literalTail(
                  text.slice(`file://${source.authority}`.length),
                  rootSourceText(spelling, pathApi),
                  pathApi,
                );
          return {
            $hostPath: {
              root,
              path: relative,
              ...(source !== null && { url: true }),
              ...(tail !== null && {
                spelling: {
                  authority: source?.authority ?? '',
                  tail,
                  ...(alias && { located: true }),
                },
              }),
            },
          };
        }
        return null;
      };
      const projected = reference(candidate, node);
      if (projected !== null) return projected;
      // A plain path spelled through a symlink outside every root is matched,
      // and restored, where it really is. A `file:` source keeps the
      // spelling it was given.
      const located = source === null ? real(candidate) : null;
      const relocated =
        located !== null && located !== candidate
          ? reference(located, located)
          : null;
      if (relocated !== null) return relocated;
      throw new PluginCachePathOutsideRootsError(at);
    }
    if (Array.isArray(node))
      return node.map((entry, index) => visit(entry, key, `${at}[${index}]`));
    if (!isRecord(node)) return node;
    const next: Record<string, unknown> = {};
    for (const [child, entry] of Object.entries(node)) {
      if (entry === undefined) continue;
      next[child] = visit(entry, child, `${at}.${child}`);
    }
    return next;
  };
  return { document: visit(document, null, 'document'), used };
}

function readReference(value: Record<string, unknown>): {
  root: WorkerCatalogCacheRoot;
  path: string;
  url: boolean;
  spelling: { authority: string; tail: string; located: boolean } | null;
} | null {
  const reference = value.$hostPath;
  if (!isRecord(reference)) return null;
  const root = WORKER_CATALOG_CACHE_ROOTS.find(
    (candidate) => candidate === reference.root,
  );
  const spelling = isRecord(reference.spelling) ? reference.spelling : null;
  return root !== undefined && typeof reference.path === 'string'
    ? {
        root,
        path: reference.path,
        url: reference.url === true,
        spelling:
          spelling !== null &&
          typeof spelling.authority === 'string' &&
          typeof spelling.tail === 'string'
            ? {
                authority: spelling.authority,
                tail: spelling.tail,
                located: spelling.located === true,
              }
            : null,
      }
    : null;
}

/** Resolve every `$hostPath` reference against this host's own roots. */
export function resolvePluginCacheHostPaths(
  document: unknown,
  options: PluginCacheProjectionOptions,
): unknown {
  const pathApi = options.pathApi ?? path;
  const visit = (node: unknown, at: string): unknown => {
    if (Array.isArray(node))
      return node.map((entry, index) => visit(entry, `${at}[${index}]`));
    if (!isRecord(node)) return node;
    if (Object.prototype.hasOwnProperty.call(node, '$hostPath')) {
      const reference = readReference(node);
      if (reference === null)
        throw new PluginCachePathReferenceError(
          `${at} is not a valid host path reference.`,
        );
      const root = options.roots[reference.root];
      if (root === undefined || root === '')
        throw new PluginCachePathReferenceError(
          `${at} names a folder this host can't resolve.`,
        );
      const segments = reference.path === '' ? [] : reference.path.split('/');
      if (
        segments.some(
          (segment) =>
            segment === '' ||
            segment === '.' ||
            segment === '..' ||
            segment.includes('\\') ||
            segment.includes('\0') ||
            (pathApi === path.win32 && segment.includes(':')),
        )
      )
        throw new PluginCachePathReferenceError(
          `${at} is not a confined relative path.`,
        );
      const base = pathApi.resolve(root);
      const resolved = pathApi.join(base, ...segments);
      if (relativeInside(base, resolved, pathApi) === null)
        throw new PluginCachePathReferenceError(`${at} escapes its folder.`);
      const { spelling } = reference;
      // A `located` spelling follows where this root really is: the same
      // folder, so it reaches nothing the root doesn't.
      const realpath = hostRealpath(pathApi);
      const spelled =
        spelling?.located === true && realpath !== null
          ? (realLocation(base, realpath, pathApi) ?? base)
          : base;
      // A literal spelling must name this same confined path, and a `file:`
      // source must stay confined however Git reads it.
      const literal =
        spelling === null ? resolved : `${spelled}${spelling.tail}`;
      if (
        pathApi.resolve(literal) !== pathApi.join(spelled, ...segments) ||
        (reference.url && !decodedInside(spelled, literal, pathApi)) ||
        (spelling !== null &&
          (spelling.tail.includes('\0') ||
            (!reference.url && spelling.authority !== '')))
      )
        throw new PluginCachePathReferenceError(
          `${at} does not name its confined path.`,
        );
      if (!reference.url) return literal;
      return spelling === null
        ? fileSourceText(resolved, pathApi)
        : `file://${spelling.authority}${rootSourceText(spelled, pathApi)}${spelling.tail}`;
    }
    const next: Record<string, unknown> = {};
    for (const [child, entry] of Object.entries(node))
      next[child] = visit(entry, `${at}.${child}`);
    return next;
  };
  return visit(document, 'document');
}

/**
 * The user's home folder, the one root a host derives from its own
 * environment. `homedir()` reads HOME, or USERPROFILE on Windows; the
 * daemon's child environment carries both, so both sides agree.
 */
export function environmentPluginCacheRoots(): PluginCacheRootPaths {
  return { home: homedir() };
}
