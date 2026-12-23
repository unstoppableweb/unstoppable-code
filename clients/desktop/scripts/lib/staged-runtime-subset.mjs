/**
 * Which files of each `node_modules/` package staged beside a standalone
 * executable ship (CAN-10638). Every staging copy, release completeness
 * check and freshness input uses this one rule.
 *
 * Every package ships without source maps. The Copilot SDK ships only
 * `package.json` and its CommonJS build: the ESM build holds a zero-byte
 * file that the Linux release and installer empty-file checks refuse, and
 * `docs/` is not runtime. `exports.import` then names missing files, so the
 * daemon must load the SDK with `require`, never `import()`.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { copilotSdkPayloadProblems } from '../../packages/core-platform/src/execution-host/daemon-payload.ts';

/** Whether `path` names a source map file (case-insensitive). */
export function isSourceMapFile(path) {
  return /\.map$/i.test(basename(path));
}

const SUBSETS = new Map([
  [
    '@github/copilot-sdk',
    {
      directories: ['', 'dist', 'dist/cjs'],
      files: ['package.json'],
      trees: ['dist/cjs'],
    },
  ],
]);

/**
 * Whether the staged copy of package `name` keeps `relativePath`, a
 * `/`-separated path below the package root (`''` is the root itself).
 */
export function isStagedRuntimeMember(name, relativePath, isDirectory) {
  if (relativePath !== '' && isSourceMapFile(relativePath)) return false;
  const subset = SUBSETS.get(name);
  if (!subset) return true;
  if (subset.trees.some((tree) => relativePath.startsWith(`${tree}/`)))
    return true;
  return isDirectory
    ? subset.directories.includes(relativePath)
    : subset.files.includes(relativePath);
}

/**
 * A copy filter for package `name` whose source root is `packageDir`, for
 * `cpSync` and directory walks that pass absolute paths below it.
 */
export function stagedRuntimeFilter(name, packageDir) {
  return (path) =>
    isStagedRuntimeMember(
      name,
      relative(packageDir, path).split(sep).join('/'),
      lstatSync(path).isDirectory(),
    );
}

/** `copilotSdkPayloadProblems` for the Copilot SDK staged in `directory`. */
export function stagedCopilotSdkProblems(directory) {
  return copilotSdkPayloadProblems((relativePath) => {
    const path = join(directory, ...relativePath.split('/'));
    return lstatSync(path, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(path, 'utf8')
      : null;
  });
}

/** Throws `${prefix}: <problems>` unless `stagedCopilotSdkProblems` is empty. */
export function assertStagedCopilotSdk(directory, prefix) {
  const problems = stagedCopilotSdkProblems(directory);
  if (problems.length > 0) throw new Error(`${prefix}: ${problems.join('; ')}`);
}
