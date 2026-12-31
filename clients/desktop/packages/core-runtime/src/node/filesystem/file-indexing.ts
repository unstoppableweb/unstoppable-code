import { createHash } from 'node:crypto';
import picomatch from 'picomatch';
import {
  BUILTIN_INDEX_GLOBS,
  BUILTIN_INDEX_GLOB_IDS,
  createDefaultFileIndexingPreferences,
  type FileIndexingCustomGlob,
  type FileIndexingPreferences,
} from '@canopy/protocol/file-indexing';
import { hasGitPathSegment } from './directory-reader';

export interface FileIndexingMatchPolicy {
  readonly caseSensitive: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeFileIndexingCustomGlob(
  value: unknown,
): FileIndexingCustomGlob | null {
  if (!isRecord(value)) {
    return null;
  }
  const pattern =
    typeof value.pattern === 'string' ? value.pattern.trim() : null;
  if (!pattern) {
    return null;
  }
  const id =
    typeof value.id === 'string' && value.id.trim()
      ? value.id.trim()
      : `custom-${createHash('sha256').update(pattern).digest('hex').slice(0, 12)}`;
  return {
    id,
    pattern,
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
  };
}

export function normalizeFileIndexingPreferences(
  value: unknown,
): FileIndexingPreferences {
  if (!isRecord(value)) {
    return createDefaultFileIndexingPreferences();
  }

  const rawDisabled = Array.isArray(value.disabledBuiltinGlobIds)
    ? value.disabledBuiltinGlobIds
    : [];
  const seenDisabled = new Set<string>();
  const disabledBuiltinGlobIds: string[] = [];
  for (const entry of rawDisabled) {
    if (
      typeof entry === 'string' &&
      BUILTIN_INDEX_GLOB_IDS.has(entry) &&
      !seenDisabled.has(entry)
    ) {
      seenDisabled.add(entry);
      disabledBuiltinGlobIds.push(entry);
    }
  }

  const rawCustom = Array.isArray(value.customGlobs) ? value.customGlobs : [];
  const seenCustom = new Set<string>();
  const customGlobs: FileIndexingCustomGlob[] = [];
  for (const entry of rawCustom) {
    const normalized = normalizeFileIndexingCustomGlob(entry);
    if (normalized && !seenCustom.has(normalized.pattern)) {
      seenCustom.add(normalized.pattern);
      customGlobs.push(normalized);
    }
  }

  return { disabledBuiltinGlobIds, customGlobs };
}

export interface FileGlobMatcher {
  isIndexExcluded(relativePath: string, kind: 'file' | 'directory'): boolean;
  isTraversalDeferred?(relativePath: string): boolean;
  patterns: string[];
}

function normalizeRelativePath(relativePath: string): string {
  if (!relativePath.includes('\\') && !relativePath.startsWith('/'))
    return relativePath;
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** A plain name picomatch matches only by itself: no glob syntax, no dots-only. */
const LITERAL_SEGMENT = /^(?!\.+$)[A-Za-z0-9._-]+$/;

/**
 * A pattern made of `**`, one or more plain names or `{a,b}` sets of them,
 * then `**`, joined by slashes (the built-in `node_modules` form), as its
 * consecutive segment alternatives; `null` for any other pattern.
 */
function parseSegmentRunGlob(pattern: string): string[][] | null {
  if (!pattern.startsWith('**/') || !pattern.endsWith('/**')) return null;
  const middle = pattern.slice(3, -3);
  if (!middle) return null;
  const run: string[][] = [];
  for (const segment of middle.split('/')) {
    const names =
      segment.startsWith('{') && segment.endsWith('}')
        ? segment.slice(1, -1).split(',')
        : [segment];
    // `{a}` without a comma is a literal brace, not a set.
    if (segment.startsWith('{') && names.length < 2) return null;
    // `..` inside a set is a range (`{1..3}`), not part of a name.
    if (
      !names.every((name) => LITERAL_SEGMENT.test(name) && !name.includes('..'))
    )
      return null;
    run.push(names);
  }
  return run;
}

/**
 * The segments of a normalized relative path when picomatch answers a
 * segment-run glob over it by segment equality alone: no empty segment but a
 * trailing one, no `.` or `..` segment (which picomatch's `**` refuses to
 * cross), and no line terminator anywhere (its `**` is a `.` that never
 * matches one). `null` sends the path to picomatch.
 */
function simplePathSegments(relativePath: string): string[] | null {
  if (/[\r\n\u2028\u2029]/.test(relativePath)) return null;
  const segments = relativePath.split('/');
  if (segments[segments.length - 1] === '') segments.pop();
  for (const segment of segments)
    if (segment === '' || segment === '.' || segment === '..') return null;
  return segments.length > 0 ? segments : null;
}

/**
 * Without `u`, a case-insensitive RegExp never folds a non-ASCII character
 * to an ASCII one (the Kelvin sign is not `k`), so only ASCII letters fold.
 */
function foldAsciiCase(value: string): string {
  for (let index = 0; index < value.length; index += 1)
    if (value.charCodeAt(index) > 0x7f)
      return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return value.toLowerCase();
}

/**
 * A matcher identical to `picomatch(patterns, { dot: true, nocase })` that
 * answers segment-run patterns by comparing path segments, and runs
 * picomatch only for the other patterns or an unusual path.
 */
function createExclusionMatcher(
  patterns: readonly string[],
  nocase: boolean,
): (relativePath: string) => boolean {
  const options = { dot: true, nocase };
  const everyPattern = picomatch([...patterns], options);
  const fold = nocase ? foldAsciiCase : (value: string): string => value;
  const runsByFirstName = new Map<
    string,
    Array<ReadonlyArray<ReadonlySet<string>>>
  >();
  const otherPatterns: string[] = [];
  for (const pattern of patterns) {
    const run = parseSegmentRunGlob(pattern);
    if (!run) {
      otherPatterns.push(pattern);
      continue;
    }
    const sets = run.map((names) => new Set(names.map(fold)));
    for (const name of sets[0] ?? []) {
      const runs = runsByFirstName.get(name) ?? [];
      runs.push(sets);
      runsByFirstName.set(name, runs);
    }
  }
  const others =
    otherPatterns.length > 0 ? picomatch(otherPatterns, options) : null;
  return (relativePath) => {
    // Folding never changes a separator or a dot, so the segments line up.
    const folded = simplePathSegments(fold(relativePath));
    if (!folded) return everyPattern(relativePath);
    if (runsByFirstName.size > 0) {
      for (let start = 0; start < folded.length; start += 1) {
        const runs = runsByFirstName.get(folded[start] ?? '');
        if (
          runs?.some(
            (run) =>
              start + run.length <= folded.length &&
              run.every((names, offset) =>
                names.has(folded[start + offset] ?? ''),
              ),
          )
        )
          return true;
      }
    }
    return others !== null && others(relativePath);
  };
}

export function buildFileGlobMatcher(
  preferences: FileIndexingPreferences,
  policy: FileIndexingMatchPolicy,
): FileGlobMatcher {
  const disabledBuiltinIds = new Set(preferences.disabledBuiltinGlobIds);
  const builtinPatterns = BUILTIN_INDEX_GLOBS.filter(
    (glob) => !disabledBuiltinIds.has(glob.id),
  ).map((glob) => glob.pattern);
  const customPatterns = preferences.customGlobs
    .filter((glob) => glob.enabled)
    .map((glob) => glob.pattern.trim())
    .filter(Boolean);
  const patterns = [...builtinPatterns, ...customPatterns];
  const matcher = createExclusionMatcher(patterns, !policy.caseSensitive);

  return {
    patterns,
    isIndexExcluded(relativePath, kind): boolean {
      const normalized = normalizeRelativePath(relativePath);
      if (!normalized) {
        return false;
      }
      if (hasGitPathSegment(normalized)) {
        return true;
      }
      if (matcher(normalized)) {
        return true;
      }
      if (kind === 'directory') {
        return matcher(`${normalized}/`) || matcher(`${normalized}/child`);
      }
      return false;
    },
  };
}

/**
 * Explorer search walks every path the lazy tree can display. User indexing
 * preferences intentionally do not apply here because Settings promises they
 * affect Cmd+P and `@` mentions only; `.git` remains hidden everywhere.
 */
export function buildFileExplorerGlobMatcher(
  policy: FileIndexingMatchPolicy,
): FileGlobMatcher {
  const deferredMatcher = createExclusionMatcher(
    BUILTIN_INDEX_GLOBS.map((glob) => glob.pattern),
    !policy.caseSensitive,
  );
  return {
    patterns: [],
    isIndexExcluded(relativePath): boolean {
      return hasGitPathSegment(relativePath);
    },
    isTraversalDeferred(relativePath): boolean {
      const normalized = normalizeRelativePath(relativePath);
      return deferredMatcher(`${normalized}/child`);
    },
  };
}
