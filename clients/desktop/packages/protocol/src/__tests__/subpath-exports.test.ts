import { build } from 'esbuild';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { TextDecoder, TextEncoder } from 'node:util';
import { z } from 'zod';
import {
  getCustomSkillNameValidationError,
  getSkillFilePathValidationError,
} from '../skills';

const ROOT = resolve(__dirname, '../../../..');
const SKIPPED = /^(?:\..*|node_modules|dist|out|out-e2e|generated|coverage)$/;
const IMPORT =
  /(?:from|import|require|mock|requireActual)\s*\(?\s*['"]@canopy\/protocol\/([\w.-]+(?:\/[\w.-]+)*)['"]/g;

function* sources(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (SKIPPED.test(entry.name) || path === __filename) continue;
    if (entry.isDirectory()) yield* sources(path);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) yield path;
  }
}

async function bundle(
  contents: string,
  platform: 'browser' | 'node',
): Promise<{ inputs: string[]; text: string }> {
  const result = await build({
    absWorkingDir: ROOT,
    stdin: { resolveDir: ROOT, contents },
    tsconfigRaw: { compilerOptions: {} },
    bundle: true,
    platform,
    format: platform === 'node' ? 'cjs' : 'esm',
    write: false,
    metafile: true,
  });
  return {
    inputs: Object.keys(result.metafile.inputs).filter(
      (input) => input !== '<stdin>',
    ),
    text: result.outputFiles.map((file) => file.text).join('\n'),
  };
}

it('publishes a real file for every part of the package that the repository imports', () => {
  const manifest = z
    .object({ exports: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(
        readFileSync(join(ROOT, 'packages/protocol/package.json'), 'utf8'),
      ),
    );
  const imported = new Map<string, string>();
  for (const root of ['apps', 'packages'])
    for (const file of sources(join(ROOT, root)))
      for (const [, subpath] of readFileSync(file, 'utf8').matchAll(IMPORT))
        imported.set(`./${subpath}`, file);
  expect(imported.size).toBeGreaterThan(0);
  expect(
    [...imported].filter(([subpath]) => !(subpath in manifest.exports)),
  ).toEqual([]);
  expect(
    Object.values(manifest.exports).filter(
      (target) => !existsSync(join(ROOT, 'packages/protocol', target)),
    ),
  ).toEqual([]);
});

const shim = (file: string): string => `packages/desktop-shared/src/${file}`;
it.each<[string, string[]]>([
  ['@canopy/protocol/app-errors', []],
  ['@canopy/protocol/feedback-report', []],
  ['@canopy/protocol/remote-control', []],
  ['@canopy/protocol/remote-control/channels', []],
  ['@canopy/protocol/device-relay', []],
  ['@canopy/protocol/pipeline-relay', []],
  ['@canopy/remote-session', ['packages/remote-session/src/']],
  ['@canopy/desktop-shared/file-indexing', [shim('file-indexing.ts')]],
  [
    '@canopy/desktop-shared/lib/git-executable.ts',
    [shim('lib/git-executable.ts')],
  ],
  ['@canopy/desktop-shared/skill-name.ts', [shim('skill-name.ts')]],
])(
  '%s runs in a browser on protocol code and Zod alone',
  async (entry, own) => {
    const { inputs, text } = await bundle(
      `export * from '${entry}';`,
      'browser',
    );
    expect(inputs.length).toBeGreaterThan(0);
    expect(
      inputs.filter(
        (input) =>
          ![...own, 'packages/protocol/src/'].some((path) =>
            input.startsWith(path),
          ) &&
          !/^node_modules\/(?:\.pnpm\/zod@[^/]+\/node_modules\/)?zod\//.test(
            input,
          ),
      ),
    ).toEqual([]);
    if (entry !== '@canopy/remote-session') return;
    expect(text).not.toMatch(/\bfrom\s+["']node:|require\(["']node:/);
    expect(text).not.toMatch(/\b(?:window|document|localStorage|indexedDB)\./);
  },
);

it('excludes the same files from search in every published Node package', async () => {
  const { text } = await bundle(
    `
      import { normalizeFileIndexingPreferences, buildFileGlobMatcher,
        buildFileExplorerGlobMatcher } from '@canopy/core-runtime/node';
      import { createFileIndexingMatchPolicy } from '@canopy/core-platform';
      const preferences = normalizeFileIndexingPreferences({
        customGlobs: [{ pattern: ' café/** ' }],
      });
      export const answer = JSON.stringify({
        globs: preferences.customGlobs,
        excluded: ['linux', 'darwin', 'win32'].map((os) => {
          const policy = createFileIndexingMatchPolicy(os);
          const index = buildFileGlobMatcher(preferences, policy);
          const explorer = buildFileExplorerGlobMatcher(policy);
          return [
            index.isIndexExcluded('café/x', 'file'),
            index.isIndexExcluded('CAFÉ/x', 'file'),
            explorer.isIndexExcluded('café/x', 'file'),
            explorer.isTraversalDeferred('node_modules'),
          ];
        }),
      });
    `,
    'node',
  );
  const module = { exports: { answer: '' } };
  runInNewContext(text, {
    module,
    require,
    process,
    Buffer,
    TextDecoder,
    TextEncoder,
  });
  expect(JSON.parse(module.exports.answer)).toEqual({
    globs: [{ id: 'custom-cadf99727580', pattern: 'café/**', enabled: true }],
    excluded: [
      [true, false, false, true],
      [true, true, false, true],
      [true, true, false, true],
    ],
  });
});

const CHARACTERS =
  'Skill name can only contain lowercase letters, numbers, and hyphens.';
const DEVICE = 'Skill name cannot use a Windows reserved device name.';
it.each<[string, string | null]>([
  ['my-skill-1', null],
  ['a', null],
  ['con-1', null],
  ['a'.repeat(255), null],
  ['a'.repeat(256), 'Skill name must be at most 255 characters.'],
  ['', 'Skill name is required.'],
  ['MySkill', CHARACTERS],
  ['my_skill', CHARACTERS],
  ['-leading', 'Skill name must start with a lowercase letter or number.'],
  ['trailing-', 'Skill name must end with a lowercase letter or number.'],
  ...['con', 'prn', 'aux', 'nul', 'com1', 'lpt9'].map(
    (name): [string, string] => [name, DEVICE],
  ),
])('checks the skill name %j', (name, problem) => {
  expect(getCustomSkillNameValidationError(name)).toBe(problem);
});

const SLASH = 'File path cannot start or end with a slash.';
const NAMES =
  'File names can only contain letters, numbers, dots, hyphens, and underscores, and must start with a letter or number.';
const RESERVED = 'File names cannot use Windows reserved device names.';
const MAIN = 'SKILL.md is reserved for the main skill file.';
it.each<[string, string | null]>([
  ['references/api.md', null],
  ['nested/SKILL.md', null],
  ['con-1/file.md', null],
  ['d/'.repeat(7) + 'd', null],
  ['d/'.repeat(8) + 'd', 'File path can be at most 8 levels deep.'],
  ['a'.repeat(513), 'File path must be at most 512 characters.'],
  [`d/${'a'.repeat(256)}`, 'File names must be at most 255 characters.'],
  ['', 'File path is required.'],
  ['references\\api.md', 'File path must use forward slashes.'],
  ['/references/api.md', SLASH],
  ['references/api.md/', SLASH],
  ['references//api.md', 'File path cannot contain empty segments.'],
  ['.hidden', NAMES],
  ['dir/../escape.md', NAMES],
  ['dir/trailing.', 'File names cannot end with a dot.'],
  ...['CON', 'aux.md', 'dir/LPT9.txt'].map((path): [string, string] => [
    path,
    RESERVED,
  ]),
  ...['SKILL.md', 'skill.md', 'Skill.MD'].map((path): [string, string] => [
    path,
    MAIN,
  ]),
])('checks the skill file path %j', (path, problem) => {
  expect(getSkillFilePathValidationError(path)).toBe(problem);
});
