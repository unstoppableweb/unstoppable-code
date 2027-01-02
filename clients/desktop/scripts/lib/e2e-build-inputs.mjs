import path from 'node:path';

export const E2E_BUILD_UNITS = Object.freeze(['main', 'preload', 'renderer']);

const NON_DESKTOP_TREES = Object.freeze([
  '.github/',
  'apps/desktop-app/tests/',
  'apps/email-worker/',
  'apps/mobile/',
  'apps/web/',
  'docs/',
  'helm/',
  'ui-mocks/',
]);

const TEST_ONLY_PATH =
  /(?:^|\/)(?:__tests__|__mocks__|test-utils|tests)\/|\.(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;

const BUILD_TOOLING_TREE = 'apps/desktop-app/src/main/build/';

const MAIN_TREE = 'apps/desktop-app/src/main/';
const PRELOAD_TREE = 'apps/desktop-app/src/preload/';
const RENDERER_TREE = 'apps/desktop-app/src/renderer/';

const UNIT_EXCLUDED_TREES = Object.freeze({
  main: Object.freeze([...NON_DESKTOP_TREES, PRELOAD_TREE, RENDERER_TREE]),
  preload: Object.freeze([...NON_DESKTOP_TREES, MAIN_TREE, RENDERER_TREE]),
  renderer: Object.freeze([...NON_DESKTOP_TREES, MAIN_TREE, PRELOAD_TREE]),
});

const TAILWIND_SOURCE_TREES = Object.freeze([RENDERER_TREE, 'packages/']);

function assertUnit(unit) {
  if (!E2E_BUILD_UNITS.includes(unit)) {
    throw new Error(`Unknown E2E build unit: ${unit}`);
  }
}

function isUnderTree(relativePath, tree) {
  return relativePath.startsWith(tree) || `${relativePath}/` === tree;
}

function isTestOnlyInput(unit, relativePath) {
  return (
    unit === 'renderer' &&
    TAILWIND_SOURCE_TREES.some((tree) => isUnderTree(relativePath, tree))
  );
}

export function isE2eBuildInput(unit, relativePath) {
  assertUnit(unit);
  if (
    TEST_ONLY_PATH.test(relativePath) &&
    !isTestOnlyInput(unit, relativePath)
  ) {
    return false;
  }
  if (isUnderTree(relativePath, BUILD_TOOLING_TREE)) {
    return true;
  }
  return !UNIT_EXCLUDED_TREES[unit].some((tree) =>
    isUnderTree(relativePath, tree),
  );
}

export function toRepoRelativeInputPath(repoRoot, id) {
  if (typeof id !== 'string') {
    return null;
  }
  let filePath = id.replace(/^\0+/, '');
  const queryStart = filePath.search(/[?#]/);
  if (queryStart >= 0) {
    filePath = filePath.slice(0, queryStart);
  }
  if (filePath.length === 0 || !path.isAbsolute(filePath)) {
    return null;
  }
  const relativePath = path.relative(repoRoot, filePath);
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('..') ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  return relativePath.split(path.sep).join('/');
}

export function findE2eBuildInputViolations(unit, repoRoot, ids) {
  assertUnit(unit);
  const violations = new Set();
  for (const id of ids) {
    const relativePath = toRepoRelativeInputPath(repoRoot, id);
    if (relativePath !== null && !isE2eBuildInput(unit, relativePath)) {
      violations.add(relativePath);
    }
  }
  return [...violations].sort();
}

export function formatE2eBuildInputViolations(unit, violations) {
  const shown = violations.slice(0, 10);
  const remainder = violations.length - shown.length;
  return [
    `The E2E ${unit} build read ${violations.length} file(s) outside its declared input scope:`,
    ...shown.map((violation) => `  ${violation}`),
    ...(remainder > 0 ? [`  ...and ${remainder} more`] : []),
    'Its cached output could be reused after these files change. Remove the matching exclusion in scripts/lib/e2e-build-inputs.mjs.',
  ].join('\n');
}
