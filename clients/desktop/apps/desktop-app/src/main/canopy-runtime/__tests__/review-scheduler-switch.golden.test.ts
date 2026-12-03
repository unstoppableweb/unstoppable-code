import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

// After the switch, code review runs on the core scheduler alone: nothing in
// production reaches Electron's scheduler, so no review is scheduled twice
// and the two schedulers never both write the review file. Its module stays
// until the ratchet deletes it.
const ROOT = resolve(__dirname, '../../../../../..');
const SCANNED = ['apps', 'packages'];
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
]);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_PATH =
  /(?:^|\/)__tests__\/|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$/;
// The specifier of a static import, a side-effect import, import() or
// require(), in a quote or template literal.
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"\x60]([^'"\x60]*)['"\x60]/g;
const EXTENSION = /(?:\/index)?(?:\.[cm]?[jt]sx?)?$/;
const ELECTRON_SCHEDULER =
  'apps/desktop-app/src/main/lib/code-review-scheduler';
const CORE_TRIGGERS =
  'apps/desktop-app/src/main/canopy-runtime/core-review-scheduler';

// Whether `spec`, imported from the repository file `importer`, names
// `target`. A relative specifier is resolved against the importer. One the
// golden can't resolve (an interpolated template, a bare specifier) counts
// when its literal end names the target, so no import form slips through.
function names(importer: string, spec: string, target: string): boolean {
  const bare = spec.replace(EXTENSION, '');
  if (spec.includes('${') || !spec.startsWith('.')) {
    return bare.endsWith(target.slice(target.lastIndexOf('/') + 1));
  }
  return relative(ROOT, resolve(ROOT, dirname(importer), bare)) === target;
}

function sources(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name) || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, found);
    else if (SOURCE.test(name)) found.push(path);
  }
  return found;
}

function productionImporters(target: string): string[] {
  return SCANNED.flatMap((top) => sources(join(ROOT, top)))
    .map((path) => relative(ROOT, path))
    .filter((path) => !TEST_PATH.test(path))
    .filter((path) =>
      Array.from(
        readFileSync(join(ROOT, path), 'utf8').matchAll(SPECIFIER),
        (match) => match[1] ?? '',
      ).some((spec) => names(path, spec, target)),
    )
    .sort();
}

describe('code review runs on the core scheduler alone', () => {
  it("leaves Electron's scheduler with no production caller", () => {
    expect(productionImporters(ELECTRON_SCHEDULER)).toEqual([]);
  });

  it('takes every trigger from the core scheduler', () => {
    expect(productionImporters(CORE_TRIGGERS)).toEqual([
      'apps/desktop-app/src/main/canopy-runtime/review-operations.ts',
      'apps/desktop-app/src/main/ipc/code-review.ts',
      'apps/desktop-app/src/main/lib/worktree-chat-turn.ts',
      'apps/desktop-app/src/main/lib/worktree-data-cleanup.ts',
    ]);
  });
});
