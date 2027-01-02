import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { copilotSdkPayloadProblems } from '../../packages/core-platform/src/execution-host/daemon-payload.ts';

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
  [
    '@moonshine-ai/moonshine-wasm',
    {
      directories: ['', 'dist'],
      files: ['package.json'],
      trees: ['dist'],
      extensions: ['.js', '.mjs', '.wasm'],
    },
  ],
]);

export function isStagedRuntimeMember(name, relativePath, isDirectory) {
  if (relativePath !== '' && isSourceMapFile(relativePath)) return false;
  const subset = SUBSETS.get(name);
  if (!subset) return true;
  if (subset.trees.some((tree) => relativePath.startsWith(`${tree}/`)))
    return (
      isDirectory ||
      !subset.extensions ||
      subset.extensions.some((extension) => relativePath.endsWith(extension))
    );
  return isDirectory
    ? subset.directories.includes(relativePath)
    : subset.files.includes(relativePath);
}

export function stagedRuntimeFilter(name, packageDir) {
  return (path) =>
    isStagedRuntimeMember(
      name,
      relative(packageDir, path).split(sep).join('/'),
      lstatSync(path).isDirectory(),
    );
}

export function stagedCopilotSdkProblems(directory) {
  return copilotSdkPayloadProblems((relativePath) => {
    const path = join(directory, ...relativePath.split('/'));
    return lstatSync(path, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(path, 'utf8')
      : null;
  });
}

export function assertStagedCopilotSdk(directory, prefix) {
  const problems = stagedCopilotSdkProblems(directory);
  if (problems.length > 0) throw new Error(`${prefix}: ${problems.join('; ')}`);
}
