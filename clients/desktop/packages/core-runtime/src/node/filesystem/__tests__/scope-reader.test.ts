import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
  readdir,
  lstat,
  rename,
  realpath,
  open,
  appendFile,
  truncate,
} from 'node:fs/promises';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as paths from 'node:path';
import type * as filesystem from 'node:fs/promises';
import picomatch from 'picomatch';
import {
  matchSearchGlob,
  parseSearchGlob,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceFileRead } from '../../workspace/read-formats';
import {
  readFilesystemScope,
  type FilesystemScopeDependencies,
} from '../scope-reader';

import {
  listFilesystemScopeRoots,
  listFilesystemScopeDirectory,
  readFilesystemScopeFile,
  searchFilesystemScope,
  requireFilesystemCatalogRevision,
  withVerifiedFilesystemCatalog,
} from '../scope-queries';
import { readNativeRootIdentity } from '../catalog-revision';
import type { FilesystemFileReadIo } from '../file-reader';
import { createFilesystemSearchEngine } from '../file-search';

let dataRoot: string;
let dependencies: FilesystemScopeDependencies;
// The worktree's ID is its UUID; `task` is its name and checkout directory.
const TASK_UUID = '7a5c0b3e-1d2f-4e6a-8b9c-0d1e2f3a4b5c';
const scope = { workspaceId: 'project', worktreeId: TASK_UUID };
const entry = {
  id: 'project',
  name: 'Project',
  type: 'single-repo',
  color: '#fff',
};
const row = {
  id: 'task',
  uuid: TASK_UUID,
  branchName: 'topic',
  createdAt: 'now',
};
async function json(relative: string, document: unknown): Promise<void> {
  const target = paths.join(dataRoot, relative);
  await mkdir(paths.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(document));
}
async function seed(
  type = 'single-repo',
  fields: Record<string, unknown> = {},
): Promise<void> {
  await json('workspaces/index.json', {
    version: 1,
    workspaces: [{ ...entry, type }],
  });
  await json('workspaces/project/workspace.json', {
    version: 1,
    type,
    repos: [],
    ...fields,
  });
  await json('workspaces/project/worktrees.json', {
    version: 1,
    worktrees: [row],
  });
  await mkdir(paths.join(dataRoot, 'workspaces/project/worktrees/task'), {
    recursive: true,
  });
}
beforeEach(async () => {
  dataRoot = await mkdtemp(paths.join(tmpdir(), 'can4215-'));
  dependencies = {
    dataRoot,
    authorityId: 'local',
    targetId: 'worker',
    paths,
    coworkManagedDirName: '.canopy',
    rootIdentity: readNativeRootIdentity,
  };
  await seed();
});
afterEach(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});
const invalid = { payload: { code: 'worker.filesystem.roots.invalidState' } };
const missing = { payload: { code: 'worker.filesystem.roots.notFound' } };

it('reads canonical single-repo paths without using repoPath as a checkout', async () => {
  await seed('single-repo', {
    repoPath: '/untrusted-other-checkout',
    future: { keep: true },
  });
  const catalog = await readFilesystemScope(scope, dependencies);
  expect(catalog.roots).toMatchObject([
    {
      id: 'project',
      absolutePath: paths.join(dataRoot, 'workspaces/project/worktrees/task'),
    },
  ]);
});
it('preserves ordered repo duplicates and last-root lookup, with visible attachments collision allocation', async () => {
  await seed('multi-repo', {
    sourceRepoPath: '/source',
    repos: [
      { id: 'attachments', name: 'First', repoPath: '/a' },
      { id: 'attachments', name: 'Last', repoPath: '/b' },
    ],
  });
  const attachmentPath = paths.join(
    dataRoot,
    'workspaces/project/attachments/task',
  );
  await mkdir(attachmentPath, { recursive: true });
  await writeFile(paths.join(attachmentPath, 'image.png'), 'data');
  const catalog = await readFilesystemScope(scope, dependencies);
  expect(catalog.roots.map((root) => root.id)).toEqual([
    '__workspace_root__',
    'attachments',
    'attachments',
    'canopy-attachments',
  ]);
  expect(catalog.byId.get('attachments')?.name).toBe('Last');
  expect(catalog.roots[0]?.excludedDescendantRoots[0]).toBe(
    paths.join(dataRoot, 'workspaces/project/worktrees/task/repos'),
  );
});
it.each([undefined, 'external'])(
  'reads Cowork %s with managed subroots and registered entry',
  async (external) => {
    const home = paths.join(dataRoot, external ?? 'workspaces/project/home');
    await seed('cowork', external ? { externalPath: home } : {});
    await json('workspaces/project/work-entries.json', {
      version: 1,
      entries: [{ id: TASK_UUID, createdAt: 'now', status: 'future' }],
    });
    const catalog = await readFilesystemScope(scope, dependencies);
    expect(catalog.roots[0]?.name).toBe('Project');
    expect(catalog.roots.map((root) => root.absolutePath)).toEqual([
      home,
      paths.join(home, '.canopy/notes'),
      paths.join(home, '.canopy/prompts'),
    ]);
  },
);
it.each([undefined, '', '   ', '  Vendor Spend Q3 / 支出 🌳  '])(
  'resolves Cowork index name %j with a folder fallback',
  async (name) => {
    await seed('cowork', {
      externalPath: paths.join(dataRoot, 'attached-folder'),
    });
    await json('workspaces/index.json', {
      version: 1,
      workspaces: [
        { ...entry, id: 'other', type: 'cowork', name: 'Wrong workspace' },
        { ...entry, type: 'cowork', name },
      ],
    });
    const catalog = await readFilesystemScope(
      { workspaceId: 'project', worktreeId: 'home' },
      dependencies,
    );
    expect(catalog.roots[0]).toMatchObject({
      id: 'workspace',
      name: name?.trim() || 'attached-folder',
      kind: 'standalone',
      absolutePath: paths.join(dataRoot, 'attached-folder'),
    });
  },
);
it('uses the host root path when its basename is empty', async () => {
  const home = paths.parse(dataRoot).root;
  await seed('cowork', { externalPath: home });
  await json('workspaces/index.json', {
    version: 1,
    workspaces: [{ ...entry, type: 'cowork', name: '' }],
  });
  const catalog = await readFilesystemScope(
    { workspaceId: 'project' },
    { ...dependencies, rootVisibility: () => Promise.resolve(false) },
  );
  expect(catalog.roots[0]?.name).toBe(home);
});

it('rejects absent selected records and distinguishes unreadable selected authority', async () => {
  await expect(
    readFilesystemScope({ ...scope, workspaceId: 'gone' }, dependencies),
  ).rejects.toMatchObject(missing);
  await expect(
    readFilesystemScope({ ...scope, worktreeId: 'gone' }, dependencies),
  ).rejects.toMatchObject(missing);
  await writeFile(
    paths.join(dataRoot, 'workspaces/project/workspace.json'),
    '{',
  );
  await expect(readFilesystemScope(scope, dependencies)).rejects.toMatchObject(
    invalid,
  );
});
it.each([{ id: 'other' }, { id: 'task', uuid: TASK_UUID }, {}])(
  'handles partial worktree authority %j',
  async (bad) => {
    await json('workspaces/project/worktrees.json', {
      version: 1,
      worktrees: [row, bad],
    });
    if (bad.id === 'task')
      await expect(
        readFilesystemScope(scope, dependencies),
      ).rejects.toMatchObject(invalid);
    else
      expect(
        (await readFilesystemScope(scope, dependencies)).roots,
      ).toHaveLength(1);
    await expect(
      readFilesystemScope({ ...scope, worktreeId: 'gone' }, dependencies),
    ).rejects.toMatchObject(invalid);
  },
);
it('ignores provably unrelated malformed index rows, but rejects ambiguous selected ids', async () => {
  await json('workspaces/index.json', {
    version: 1,
    workspaces: [entry, { id: 'other' }],
  });
  expect((await readFilesystemScope(scope, dependencies)).roots).toHaveLength(
    1,
  );
  for (const bad of [{ id: 'project' }, {}, entry]) {
    await json('workspaces/index.json', {
      version: 1,
      workspaces: [entry, bad],
    });
    await expect(
      readFilesystemScope(scope, dependencies),
    ).rejects.toMatchObject(invalid);
  }
});
it.each([
  { authorityId: 'foreign' },
  { targetId: 'foreign' },
  { organizationId: 'foreign' },
  { workspaceId: '../project' },
  { worktreeId: 'C:drive' },
  { worktreeId: '..\\task' },
])('rejects foreign or unsafe scope %j', async (fields) => {
  await expect(
    readFilesystemScope({ ...scope, ...fields }, dependencies),
  ).rejects.toMatchObject(invalid);
});
it('rejects cross-workspace rows and unknown repository references', async () => {
  await expect(
    readFilesystemScope({ ...scope, repoId: 'other' }, dependencies),
  ).rejects.toMatchObject(missing);
  await json('workspaces/project/worktrees.json', {
    version: 1,
    worktrees: [{ ...row, workspaceId: 'other' }],
  });
  await expect(readFilesystemScope(scope, dependencies)).rejects.toMatchObject(
    invalid,
  );
});
it.each([2, null])(
  'rejects unsupported manifest version %s',
  async (version) => {
    await json('workspaces/project/workspace.json', { version });
    await expect(
      readFilesystemScope(scope, dependencies),
    ).rejects.toMatchObject(invalid);
  },
);
it('rejects duplicate worktree selection', async () => {
  await json('workspaces/project/worktrees.json', {
    version: 1,
    worktrees: [row, row],
  });
  await expect(readFilesystemScope(scope, dependencies)).rejects.toMatchObject(
    invalid,
  );
});

const options = { matchingRules: { isIndexExcluded: (): boolean => false } };
const directoryParams = { scope, fileRootId: 'project', relativePath: '' };
const conflict = {
  payload: { code: 'worker.filesystem.directory.revisionConflict' },
};
const caseProbe = mkdtempSync(paths.join(tmpdir(), 'scope-reader-case-'));
let caseSensitive: boolean;
try {
  writeFileSync(paths.join(caseProbe, 'A.ts'), 'upper');
  caseSensitive = !existsSync(paths.join(caseProbe, 'a.ts'));
} finally {
  rmSync(caseProbe, { recursive: true, force: true });
}

(caseSensitive ? it : it.skip)(
  'retains case neighbors through revisioned tree, paginated search and reads',
  async () => {
    const home = paths.join(dataRoot, 'workspaces/project/worktrees/task');
    await writeFile(paths.join(home, 'A.ts'), 'upper');
    await writeFile(paths.join(home, 'a.ts'), 'lower');
    const roots = await listFilesystemScopeRoots({ scope }, dependencies);
    const catalogRevision = requireFilesystemCatalogRevision(roots, 'roots');
    const listing = await listFilesystemScopeDirectory(
      { ...directoryParams, catalogRevision },
      dependencies,
      options,
    );
    expect(listing.entries.map((entry) => entry.relativePath).sort()).toEqual([
      'A.ts',
      'a.ts',
    ]);
    const engine = createFilesystemSearchEngine();
    let cursor: string | undefined;
    const found: string[] = [];
    do {
      const page = await searchFilesystemScope(
        {
          scope,
          fileRootId: 'project',
          mode: 'name',
          query: 'a.ts',
          limit: 1,
          catalogRevision,
          ...(cursor ? { cursor } : {}),
        },
        dependencies,
        {
          engine,
          inputs: () =>
            Promise.resolve({
              matcher: options.matchingRules,
              policy: { caseSensitive },
            }),
        },
      );
      found.push(...page.matches.map((match) => match.path));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found.sort()).toEqual(['A.ts', 'a.ts']);
    for (const [name, content] of [
      ['A.ts', 'upper'],
      ['a.ts', 'lower'],
    ] as const) {
      expect(
        await readFilesystemScopeFile(
          {
            scope,
            fileRootId: 'project',
            relativePath: name,
            maxBytes: 4096,
            catalogRevision,
          },
          dependencies,
        ),
      ).toMatchObject({ relativePath: name, name, content });
    }
  },
);

describe('search include and exclude patterns (CAN-8946)', () => {
  const home = (): string =>
    paths.join(dataRoot, 'workspaces/project/worktrees/task');

  async function files(relativePaths: readonly string[]): Promise<void> {
    for (const relativePath of relativePaths) {
      await mkdir(paths.dirname(paths.join(home(), relativePath)), {
        recursive: true,
      });
      await writeFile(paths.join(home(), relativePath), relativePath);
    }
  }

  async function searchPaths(
    globs: { include?: string[]; exclude?: string[] },
    policyCaseSensitive = true,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const roots = await listFilesystemScopeRoots({ scope }, dependencies);
    const catalogRevision = requireFilesystemCatalogRevision(roots, 'roots');
    const engine = createFilesystemSearchEngine();
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchFilesystemScope(
        {
          scope,
          fileRootId: 'project',
          mode: 'name',
          query: '',
          ...globs,
          catalogRevision,
          ...(cursor ? { cursor } : {}),
        },
        dependencies,
        {
          engine,
          inputs: () =>
            Promise.resolve({
              matcher: options.matchingRules,
              policy: { caseSensitive: policyCaseSensitive },
            }),
          ...(signal ? { signal } : {}),
        },
      );
      for (const match of page.matches)
        if (match.kind === 'file') found.push(match.path);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found.sort();
  }

  it('matches the patterns local callers already send as before', async () => {
    await files([
      'src/a.ts',
      'src/b.tsx',
      'src/b1.ts',
      'src/bz.ts',
      'src/.env.ts',
      'src/lib/c.ts',
      'node_modules/x/d.ts',
      'logs/e.log',
      'Docs/Guide.MD',
      'app/[id]/page.tsx',
      'tmp/.eslintcache',
      'out/report.',
      'notes/README.md',
      'C+ guide.md',
      'x$$y',
    ]);
    const typescript = [
      'src/.env.ts',
      'src/a.ts',
      'src/b1.ts',
      'src/bz.ts',
      'src/lib/c.ts',
    ];
    // `*` and `**` match dot files, as picomatch's `dot: true` did.
    expect(await searchPaths({ include: ['src/**/*.ts'] })).toEqual(typescript);
    expect(
      await searchPaths({
        include: ['**/*.ts'],
        exclude: ['**/node_modules/**'],
      }),
    ).toEqual(typescript);
    expect(await searchPaths({ include: ['!**/*.log'] })).not.toContain(
      'logs/e.log',
    );
    expect(await searchPaths({ exclude: ['!**/*.log'] })).toEqual([
      'logs/e.log',
    ]);
    expect(await searchPaths({ include: ['src/b?.ts'] })).toEqual([
      'src/b1.ts',
      'src/bz.ts',
    ]);
    expect(await searchPaths({ include: ['src/b[0-9].ts'] })).toEqual([
      'src/b1.ts',
    ]);
    expect(await searchPaths({ include: ['src/b[^0-9].ts'] })).toEqual([
      'src/bz.ts',
    ]);
    expect(await searchPaths({ include: ['**'] })).toHaveLength(15);
    // A class range that spans `/`, a doubled `+` and a doubled `$` keep
    // picomatch here (and are refused to a browser): its class matches the
    // separator, and it escapes only the first of a doubled `+`, `$` or `^`.
    expect(await searchPaths({ include: ['notes[ -~]README.md'] })).toEqual([
      'notes/README.md',
    ]);
    expect(
      await searchPaths({ include: ['*.md'], exclude: ['C++*.md'] }),
    ).toEqual([]);
    expect(await searchPaths({ include: ['x$$*'] })).toEqual([]);
    // picomatch's `**/*.*` fast path needs a character after the dot; the
    // pattern keeps picomatch here (and is refused to a browser).
    const dotted = await searchPaths({ include: ['**/*.*'] });
    expect(dotted).toContain('src/a.ts');
    expect(dotted).not.toContain('out/report.');
    // A last `**` after a segment that doesn't end in `*` also matches zero
    // segments, as in picomatch, so the cache file is found and excluded.
    expect(await searchPaths({ include: ['**/*cache/**'] })).toEqual([
      'tmp/.eslintcache',
    ]);
    expect(
      await searchPaths({ include: ['tmp/**'], exclude: ['**/*cache/**'] }),
    ).toEqual([]);
    // picomatch also reads `[id]` as its literal text, so such a class keeps
    // picomatch here (and is refused to a browser).
    expect(await searchPaths({ include: ['app/[id]/page.tsx'] })).toEqual([
      'app/[id]/page.tsx',
    ]);
    expect(
      await searchPaths({ include: ['app/**'], exclude: ['app/[id]/**'] }),
    ).toEqual([]);
    expect(await searchPaths({ include: ['docs/*.md'] }, true)).toEqual([]);
    expect(await searchPaths({ include: ['docs/*.md'] }, false)).toEqual([
      'Docs/Guide.MD',
    ]);
  });

  // The guard that local callers see no change: in-grammar patterns match
  // exactly as picomatch with `dot: true` matched them, under both case rules.
  it('matches every bounded pattern as picomatch does', () => {
    const patterns = [
      '*',
      '**',
      '*.ts',
      '**/*.ts',
      'src/**',
      'src/**/*.ts',
      '**/node_modules/**',
      '!**/*.log',
      'a?c',
      '[a-c]*',
      '[^a-c]*',
      '*[0-9].ts',
      '**/.*',
      'a/**/b',
      'A*.TS',
      '[-a]x',
      '[a-]x',
      '[^.]*',
      'é*',
      // picomatch's quirks: a path equal to its pattern matches, and a last
      // `**` right after a `*` needs one more segment (`**/**` reads as `**`).
      '[a-c]',
      'x/[a-c]',
      '![a-c]',
      '*/**',
      'src/*/**',
      '**/*/**',
      '?/**',
      '[._]x',
      '*.ts/**',
      'src/*.ts/**',
      '**/*cache/**',
      '*a/**',
      '*?/**',
      'src/*/**/**',
      '*/**/**',
      'src/**/**',
      // A case-insensitive class: `İ` lowercases to two units, never `i`.
      '**/[a-z]*.md',
      // Only the whole patterns `*.*` and `**/*.*` take picomatch's fast path.
      'x/*.*',
      // A single `$` or `^`, or a mixed pair, is literal in picomatch too, and
      // so is a class range that stays on one side of `/`.
      'Foo$Bar.class',
      '*$Bar.class',
      'a$^b?',
      '[ -.]x',
      '[0-~]x',
    ];
    const relativePaths = [
      'a.ts',
      'src/a.ts',
      'src/lib/c.ts',
      '.env',
      'src/.hidden/x.ts',
      'x/node_modules/y',
      'logs/e.log',
      'abc',
      'Abc',
      'dc',
      'a/b',
      'a/x/y/b',
      'b1.ts',
      'A.TS',
      '-x',
      'ax',
      'src',
      'É.TS',
      '[a-c]',
      'x/[a-c]',
      '![a-c]',
      'src/b',
      'abc/d',
      '_x',
      'a.ts/x',
      'src/app.ts',
      '.eslintcache',
      'xa',
      'docs/İstanbul.md',
      'docs/istanbul.md',
      'x/a.',
      'x/a.b',
      'Foo$Bar.class',
      'a$^bc',
      ' x',
      '~x',
    ];
    for (const pattern of patterns) {
      const glob = parseSearchGlob(pattern);
      expect([pattern, glob === null]).toEqual([pattern, false]);
      if (!glob) continue;
      for (const policyCaseSensitive of [true, false]) {
        const reference = picomatch(pattern, {
          dot: true,
          nocase: !policyCaseSensitive,
        });
        for (const relativePath of relativePaths)
          expect([
            pattern,
            relativePath,
            policyCaseSensitive,
            matchSearchGlob(glob, relativePath, policyCaseSensitive),
          ]).toEqual([
            pattern,
            relativePath,
            policyCaseSensitive,
            reference(relativePath),
          ]);
      }
    }
    // Classes picomatch also reads as their literal text, and `[!`, which it
    // reads as `[`, stay outside the grammar.
    // So do quoted text, which picomatch unquotes, and picomatch's
    // whole-pattern fast paths `*.*` and `**/*.*`. So do `+`, a doubled `$` or
    // `^`, which picomatch escapes only once, and a class range spanning `/`,
    // which there matches the separator.
    for (const pattern of [
      '[id]',
      '[ab]*',
      'pages/[id].tsx',
      '[!a-c]',
      'src/"my file.ts"',
      '*.*',
      '**/*.*',
      '!*.*',
      '!**/*.*',
      'docs[ -~]README.md',
      '[^.-0]x',
      'C++*.md',
      'a+b',
      '[+]',
      'a$$b?',
      '^^*',
    ])
      expect([pattern, parseSearchGlob(pattern)]).toEqual([pattern, null]);

    // Seeded sweep, mulberry32 seed 8946: printable-ASCII patterns of at most 8 characters and 2 `*` a segment, walk-shaped paths of at most 12.
    let seed = 8946;
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
    const characters = Array.from({ length: 95 }, (_, at) =>
      String.fromCharCode(0x20 + at),
    ).filter((character) => character !== '/');
    const pick = (from: readonly string[]): string => from[random(from.length)];
    const atom = (): string => {
      const kind = random(8);
      if (kind < 2) return '*';
      if (kind < 3) return '?';
      if (kind < 4)
        return `[${random(3) === 0 ? '^' : ''}${pick(characters)}${random(2) === 0 ? '' : '-'}${pick(characters)}]`;
      if (kind < 5) return pick(['+', '$', '^', '.', '!', '++', '$$', '^^']);
      return pick(characters);
    };
    const sweepPattern = (): string =>
      (random(8) === 0 ? '!' : '') +
      Array.from({ length: 1 + random(3) }, () =>
        random(6) === 0
          ? '**'
          : Array.from({ length: 1 + random(3) }, atom).join(''),
      ).join('/');
    const walkShaped = (path: string): boolean =>
      path.length <= 12 &&
      path
        .split('/')
        .every((name) => name !== '' && name !== '.' && name !== '..');
    // Half the paths fill the pattern's wildcards (a class with one of its
    // characters or `/`), so they often match; the rest are random.
    const sweepPath = (pattern: string): string => {
      const filled = pattern
        .replace(/^!/, '')
        .replace(/\*\*|\[[^\]]*\]|[*?]/g, (wildcard) =>
          wildcard === '**'
            ? pick(['a', 'a/b'])
            : wildcard === '*'
              ? Array.from({ length: random(3) }, () => pick(characters)).join(
                  '',
                )
              : wildcard === '?'
                ? pick(characters)
                : random(3) === 0
                  ? '/'
                  : pick([...wildcard.slice(1, -1).replace(/^\^/, '')]),
        );
      if (random(2) === 0 && walkShaped(filled)) return filled;
      const other = Array.from({ length: 1 + random(2) }, () =>
        Array.from({ length: 1 + random(4) }, () => pick(characters)).join(''),
      ).join('/');
      return walkShaped(other) ? other : 'a';
    };
    const mismatches: string[] = [];
    let pairs = 0;
    let matched = 0;
    while (pairs < 4_000) {
      const pattern = sweepPattern();
      const glob = parseSearchGlob(pattern);
      if (
        pattern.length > 8 ||
        pattern
          .split('/')
          .some((part) => part !== '**' && part.split('*').length > 3) ||
        !glob
      )
        continue;
      for (const policyCaseSensitive of [true, false]) {
        const reference = picomatch(pattern, {
          dot: true,
          nocase: !policyCaseSensitive,
          // Walked paths are '/'-joined; picomatch reads `\` as a separator on Windows.
          windows: false,
        });
        for (let at = 0; at < 4; at += 1) {
          const relativePath = sweepPath(pattern);
          const ours = matchSearchGlob(glob, relativePath, policyCaseSensitive);
          pairs += 1;
          if (ours) matched += 1;
          if (ours !== reference(relativePath))
            mismatches.push(
              `${JSON.stringify(pattern)} on ${JSON.stringify(relativePath)}, case-sensitive ${policyCaseSensitive}`,
            );
        }
      }
    }
    expect(mismatches).toEqual([]);
    // The sweep only shows something when its paths often match.
    expect(matched).toBeGreaterThan(pairs / 10);
  });

  // Patterns from the CAN-8398 1c review that backtracked in picomatch for
  // seconds on ordinary names (about 16 s each here). Bounded, each search
  // fills a few thousand cells; 5 s leaves room for a slow runner.
  it('finishes the patterns that froze earlier rounds within the bound', async () => {
    const name = 'a'.repeat(100);
    await files([[name, name, name, name, 'b'].join('/')]);
    for (const pattern of [
      '*a*a/*a*a/*a*a/*a*a/z',
      '**/*a*/**/*a*/**/*a*/**/*a*/z',
    ]) {
      const started = Date.now();
      expect(await searchPaths({ include: [pattern] }, false)).toEqual([]);
      expect([pattern, Date.now() - started < 5_000]).toEqual([pattern, true]);
    }
  }, 30_000);

  // Each file matches synchronously, about a million cells here, so this
  // directory takes over a second to match. The walk gives the event loop a
  // turn every 25 ms of work, so timers run and an abort lands mid-directory.
  it('gives the event loop a turn while it matches a large directory', async () => {
    await files(
      Array.from(
        { length: 800 },
        (_, at) => `big/${'a'.repeat(246)}${String(at).padStart(4, '0')}`,
      ),
    );
    // `?` runs keep picomatch linear too, so no mutation can hang this row.
    const include = Array.from({ length: 16 }, () => `big/${'?'.repeat(250)}x`);
    let last = Date.now();
    let longest = 0;
    const ticks = setInterval(() => {
      longest = Math.max(longest, Date.now() - last);
      last = Date.now();
    }, 10);
    try {
      expect(await searchPaths({ include })).toEqual([]);
      longest = Math.max(longest, Date.now() - last);
    } finally {
      clearInterval(ticks);
    }
    expect(longest).toBeLessThan(500);
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    try {
      await expect(
        searchPaths({ include }, true, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      clearTimeout(abort);
    }
    expect(Date.now() - started).toBeLessThan(1_000);
  }, 30_000);
});

(process.platform === 'win32' ? it.skip : it)(
  'worker.filesystem.directory.list and worker.filesystem.file.read round-trip literal POSIX filenames with catalog revisions',
  async () => {
    const home = paths.join(dataRoot, 'workspaces/project/worktrees/task');
    const names = [
      '日本語 🌲.ts',
      "space and apostrophe's.ts",
      'literal\\name.ts',
      'report:12.ts',
    ];
    await mkdir(paths.join(home, 'literal'));
    await writeFile(paths.join(home, 'literal/name.ts'), 'decoy');
    await mkdir(paths.join(home, 'literal\\directory'));
    await writeFile(paths.join(home, 'literal\\directory/child.ts'), 'nested');
    for (const name of names) await writeFile(paths.join(home, name), name);
    const roots = await listFilesystemScopeRoots({ scope }, dependencies);
    const catalogRevision = requireFilesystemCatalogRevision(roots, 'roots');
    const listing = await listFilesystemScopeDirectory(
      { ...directoryParams, catalogRevision },
      dependencies,
      options,
    );
    for (const name of names) {
      expect(listing.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name, relativePath: name }),
        ]),
      );
      const result = await readFilesystemScopeFile(
        {
          scope,
          fileRootId: 'project',
          relativePath: name,
          maxBytes: 4096,
          catalogRevision,
        },
        dependencies,
      );
      expect(result).toMatchObject({ relativePath: name, name, content: name });
      expect(await readFile(paths.join(home, name), 'utf8')).toBe(name);
    }
    const nested = await listFilesystemScopeDirectory(
      {
        ...directoryParams,
        relativePath: 'literal\\directory',
        catalogRevision,
      },
      dependencies,
      options,
    );
    expect(nested.entries).toMatchObject([
      { name: 'child.ts', relativePath: 'literal\\directory/child.ts' },
    ]);
  },
);

it('returns safe revisioned results and lists the selected directory exactly once', async () => {
  const home = paths.join(dataRoot, 'workspaces/project/worktrees/task');
  await writeFile(paths.join(home, 'file.txt'), 'data');
  const readDirectory = jest.fn(async (_root: string, target: string) =>
    readdir(target, { withFileTypes: true }),
  );
  const roots = await listFilesystemScopeRoots({ scope }, dependencies);
  const result = await listFilesystemScopeDirectory(
    {
      ...directoryParams,
      catalogRevision: requireFilesystemCatalogRevision(roots, 'roots'),
    },
    dependencies,
    {
      ...options,
      readBoundary: {
        assertDirectory: async () => {},
        readDirectory,
        lstatEntry: async (_root, target) => lstat(target),
      },
    },
  );
  expect(result.entries).toMatchObject([
    { name: 'file.txt', relativePath: 'file.txt' },
  ]);
  expect(JSON.stringify(result)).not.toContain(dataRoot);
  expect(readDirectory).toHaveBeenCalledTimes(1);
  expect(
    (await listFilesystemScopeRoots({ scope }, { ...dependencies }))
      .catalogRevision,
  ).toBe(roots.catalogRevision);

  // CAN-10849: `truncated` comes from the bytes read, not the earlier stat.
  const target = paths.join(home, 'file.txt');
  const readText = async (
    changeAfterStat?: () => Promise<void>,
  ): Promise<WorkerFilesystemFileReadResult> => {
    const io: FilesystemFileReadIo = {
      realpath: (path) => realpath(path),
      lstat: (path) => lstat(path),
      open: async (path, flags) => {
        const handle = await open(path, flags);
        if (!changeAfterStat) return handle;
        const stat = handle.stat.bind(handle);
        return Object.assign(handle, {
          stat: async () => {
            const before = await stat();
            await changeAfterStat();
            return before;
          },
        });
      },
    };
    return readFilesystemScopeFile(
      { scope, fileRootId: 'project', relativePath: 'file.txt', maxBytes: 8 },
      dependencies,
      { io },
    );
  };
  // Grown past the cap after its stat: a cut-off read.
  await writeFile(target, 'data');
  expect(await readText(() => appendFile(target, 'appended'))).toMatchObject({
    content: 'dataappe',
    returnedBytes: 8,
    truncated: true,
  });
  // Exactly the cap: whole.
  await writeFile(target, '12345678');
  expect(await readText()).toMatchObject({
    content: '12345678',
    returnedBytes: 8,
    truncated: false,
  });
  // Shrunk after its stat: bytes may be missing, as web core also reports.
  await writeFile(target, 'longer than eight');
  expect(await readText(() => truncate(target, 4))).toMatchObject({
    content: 'long',
    returnedBytes: 4,
    truncated: true,
  });
});
it.each([
  '../outside',
  'C:/outside',
  'C:outside',
  '..\\outside',
  '/outside',
  'a\0b',
])('rejects unsafe relative path %s', async (relativePath) => {
  await expect(
    listFilesystemScopeDirectory(
      { ...directoryParams, relativePath },
      dependencies,
      options,
    ),
  ).rejects.toMatchObject({
    payload: { code: 'worker.filesystem.directory.invalidState' },
  });
});
it('keeps symlink and sibling-prefix containment independent of revision', async () => {
  const home = paths.join(dataRoot, 'workspaces/project/worktrees/task');
  await mkdir(`${home}-outside`);
  await writeFile(paths.join(`${home}-outside`, 'secret'), 'private');
  await symlink(`${home}-outside`, paths.join(home, 'escape'));
  await expect(
    listFilesystemScopeDirectory(
      { ...directoryParams, relativePath: 'escape' },
      dependencies,
      options,
    ),
  ).rejects.toMatchObject({
    payload: { code: 'worker.filesystem.directory.invalidState' },
  });
  expect(
    (await listFilesystemScopeDirectory(directoryParams, dependencies, options))
      .entries,
  ).toEqual([]);
});
it('rejects revision changes before listing without opening the directory', async () => {
  let identityReads = 0;
  const rootIdentity = jest.fn(() =>
    Promise.resolve(++identityReads > 1 ? 'new' : 'old'),
  );
  const readDirectory = jest.fn(() => Promise.resolve([]));
  await expect(
    listFilesystemScopeDirectory(
      directoryParams,
      { ...dependencies, rootIdentity },
      {
        ...options,
        readBoundary: {
          assertDirectory: async () => {},
          readDirectory,
          lstatEntry: async (_root, target) => lstat(target),
        },
      },
    ),
  ).rejects.toMatchObject(conflict);
  expect(readDirectory).not.toHaveBeenCalled();
});
it('rejects deletion during listing before returning entries', async () => {
  const readDirectory = jest.fn(async () => {
    await rm(paths.join(dataRoot, 'workspaces/project/workspace.json'));
    return [];
  });
  await expect(
    listFilesystemScopeDirectory(directoryParams, dependencies, {
      ...options,
      readBoundary: {
        assertDirectory: async () => {},
        readDirectory,
        lstatEntry: async (_root, target) => lstat(target),
      },
    }),
  ).rejects.toMatchObject(conflict);
  expect(readDirectory).toHaveBeenCalledTimes(1);
});
it('rejects same-path replacement before projection and changes inside projection', async () => {
  const before = await listFilesystemScopeRoots({ scope }, dependencies);
  const revision = requireFilesystemCatalogRevision(before, 'roots');
  const home = paths.join(dataRoot, 'workspaces/project/worktrees/task');
  await rename(home, `${home}-old`);
  await mkdir(home);
  const project = jest.fn(() => Promise.resolve('projected'));
  await expect(
    withVerifiedFilesystemCatalog(
      scope,
      revision,
      dependencies,
      'directory',
      project,
    ),
  ).rejects.toMatchObject(conflict);
  expect(project).not.toHaveBeenCalled();
  const current = requireFilesystemCatalogRevision(
    await listFilesystemScopeRoots({ scope }, dependencies),
    'roots',
  );
  await expect(
    withVerifiedFilesystemCatalog(
      scope,
      current,
      dependencies,
      'directory',
      async () => {
        await seed('cowork');
        return 'stale';
      },
    ),
  ).rejects.toMatchObject(conflict);
});
it('requires an upgraded daemon for opted-in projection, without fallback', () => {
  expect(() => requireFilesystemCatalogRevision({}, 'roots')).toThrow(
    'Update the daemon',
  );
});

const TEAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const organizationOwner = (
  organizationId: string,
): Record<string, unknown> => ({
  type: 'organization',
  organizationId,
  projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  instanceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  bindingGeneration: 0,
});

it.each([
  [undefined, TEAM_A],
  [TEAM_A, undefined],
  [TEAM_A, TEAM_B],
])(
  'rejects persisted owner %s in context %s, including omitted selectors',
  async (ownerId, organizationId) => {
    await seed(
      'single-repo',
      ownerId ? { owner: organizationOwner(ownerId) } : {},
    );
    const trusted = { ...dependencies, organizationId };
    for (const selected of [scope, { ...scope, organizationId }]) {
      await expect(
        readFilesystemScope(selected, trusted),
      ).rejects.toMatchObject(invalid);
    }
  },
);

it('accepts matching persisted ownership and rejects malformed owner authority', async () => {
  await seed('single-repo', { owner: organizationOwner(TEAM_A) });
  expect(
    (
      await readFilesystemScope(scope, {
        ...dependencies,
        organizationId: TEAM_A,
      })
    ).roots,
  ).toHaveLength(1);
  for (const owner of [
    null,
    {},
    { type: 'organization' },
    { type: 'user', organizationId: TEAM_A },
    { ...organizationOwner(TEAM_A), projectId: undefined },
  ]) {
    await seed('single-repo', { owner });
    for (const organizationId of [undefined, TEAM_A])
      await expect(
        readFilesystemScope(scope, { ...dependencies, organizationId }),
      ).rejects.toMatchObject(invalid);
  }
});

it('never treats a slug organization owner as Personal or as that organization', async () => {
  await seed('single-repo', { owner: organizationOwner('team-a') });
  for (const organizationId of [undefined, 'team-a'])
    await expect(
      readFilesystemScope(scope, { ...dependencies, organizationId }),
    ).rejects.toMatchObject(invalid);
});

it('compares the normalized persisted owner and selector with the trusted organization', async () => {
  await seed('single-repo', {
    owner: organizationOwner(` ${TEAM_A.toUpperCase()} `),
  });
  const trusted = { ...dependencies, organizationId: TEAM_A };
  for (const organizationId of [undefined, TEAM_A, TEAM_A.toUpperCase()])
    expect(
      (await readFilesystemScope({ ...scope, organizationId }, trusted)).roots,
    ).toHaveLength(1);
  for (const organizationId of ['team-a', TEAM_B])
    await expect(
      readFilesystemScope({ ...scope, organizationId }, trusted),
    ).rejects.toMatchObject(invalid);
});

it('rejects ownership reassignment before projection', async () => {
  const roots = await listFilesystemScopeRoots({ scope }, dependencies);
  await seed('single-repo', { owner: organizationOwner(TEAM_A) });
  const project = jest.fn(() => Promise.resolve('stale'));
  await expect(
    withVerifiedFilesystemCatalog(
      scope,
      requireFilesystemCatalogRevision(roots, 'roots'),
      dependencies,
      'directory',
      project,
    ),
  ).rejects.toMatchObject(conflict);
  expect(project).not.toHaveBeenCalled();
});

it.each([undefined, 'home'])(
  'rejects registered Cowork home ambiguity for selector %s',
  async (worktreeId) => {
    await seed('cowork');
    await json('workspaces/project/work-entries.json', {
      version: 1,
      entries: [{ id: 'home', createdAt: 'first' }],
    });
    await expect(
      readFilesystemScope({ ...scope, worktreeId }, dependencies),
    ).rejects.toMatchObject(invalid);
  },
);

it.each([undefined, 'home'])(
  'preserves unregistered Cowork home for selector %s',
  async (worktreeId) => {
    await seed('cowork');
    const selected = { ...scope, worktreeId };
    expect(
      (await readFilesystemScope(selected, dependencies)).containerCreatedAt,
    ).toBeNull();
    await json('workspaces/project/work-entries.json', {
      version: 1,
      entries: [{ id: TASK_UUID, createdAt: 'now' }],
    });
    expect(
      (await readFilesystemScope(selected, dependencies)).containerCreatedAt,
    ).toBeNull();
    await json('workspaces/project/work-entries.json', {
      version: 2,
      entries: [],
    });
    await expect(
      readFilesystemScope(selected, dependencies),
    ).rejects.toMatchObject(invalid);
  },
);

it.each(['x', 'revision:v2/opaque', 'x'.repeat(128)])(
  'accepts bounded opaque revision %s',
  (catalogRevision) => {
    expect(requireFilesystemCatalogRevision({ catalogRevision }, 'roots')).toBe(
      catalogRevision,
    );
  },
);

it.each([undefined, null, 42, '', 'x'.repeat(129)])(
  'rejects missing or out-of-contract revision %s',
  (catalogRevision) => {
    expect(() =>
      requireFilesystemCatalogRevision({ catalogRevision }, 'directory'),
    ).toThrow('Update the daemon');
  },
);

it.each(['single-repo', 'cowork'])(
  'rejects same-ID %s reincarnation with unchanged native roots',
  async (type) => {
    await seed(type);
    const registry = type === 'cowork' ? 'work-entries.json' : 'worktrees.json';
    const document = (createdAt: string): unknown =>
      type === 'cowork'
        ? { version: 1, entries: [{ id: TASK_UUID, createdAt }] }
        : { version: 1, worktrees: [{ ...row, createdAt }] };
    await json(`workspaces/project/${registry}`, document('first'));
    const revision = requireFilesystemCatalogRevision(
      await listFilesystemScopeRoots({ scope }, dependencies),
      'roots',
    );
    await json(`workspaces/project/${registry}`, document('replacement'));
    const project = jest.fn(() => Promise.resolve('stale'));
    await expect(
      withVerifiedFilesystemCatalog(
        scope,
        revision,
        dependencies,
        'directory',
        project,
      ),
    ).rejects.toMatchObject(conflict);
    expect(project).not.toHaveBeenCalled();
  },
);

it('lists attachments once across query and local projection, including visibility reads', async () => {
  const attachments = paths.join(
    dataRoot,
    'workspaces/project/attachments/task',
  );
  await mkdir(attachments, { recursive: true });
  await writeFile(paths.join(attachments, 'file.txt'), 'data');
  const roots = await listFilesystemScopeRoots({ scope }, dependencies);
  const reads = jest.spyOn(
    jest.requireActual<typeof filesystem>('node:fs/promises'),
    'readdir',
  );
  try {
    const result = await listFilesystemScopeDirectory(
      {
        ...directoryParams,
        fileRootId: 'attachments',
        catalogRevision: requireFilesystemCatalogRevision(roots, 'roots'),
      },
      dependencies,
      options,
    );
    expect(result.entries).toMatchObject([{ name: 'file.txt' }]);
    expect(reads).toHaveBeenCalledTimes(1);
    await withVerifiedFilesystemCatalog(
      scope,
      requireFilesystemCatalogRevision(result, 'directory'),
      dependencies,
      'directory',
      () => Promise.resolve('projected'),
    );
    expect(reads).toHaveBeenCalledTimes(1);
  } finally {
    reads.mockRestore();
  }
});

it('keeps root mapping revisions independent of attachment visibility', async () => {
  const attachments = paths.join(
    dataRoot,
    'workspaces/project/attachments/task',
  );
  await mkdir(attachments, { recursive: true });
  const empty = await listFilesystemScopeRoots({ scope }, dependencies);
  expect(empty.roots.map((root) => root.fileRootId)).toEqual(['project']);
  await writeFile(paths.join(attachments, 'file.txt'), 'data');
  const visible = await listFilesystemScopeRoots({ scope }, dependencies);
  expect(visible.roots.map((root) => root.fileRootId)).toEqual([
    'project',
    'attachments',
  ]);
  expect(visible.catalogRevision).toBe(empty.catalogRevision);
});

it.each(['C:\\', '\\\\server\\share\\'])(
  'uses the injected Windows basename and root fallback for %s',
  async (home) => {
    const catalog = await readFilesystemScope(
      { workspaceId: 'project' },
      {
        ...dependencies,
        dataRoot: 'C:\\data',
        paths: paths.win32,
        rootVisibility: () => Promise.resolve(false),
        readFile: (path) =>
          Promise.resolve<WorkspaceFileRead>({
            state: 'present',
            raw: JSON.stringify(
              path.endsWith('index.json')
                ? {
                    version: 1,
                    workspaces: [{ ...entry, type: 'cowork', name: '' }],
                  }
                : path.endsWith('workspace.json')
                  ? { version: 1, type: 'cowork', externalPath: home }
                  : { version: 1, entries: [] },
            ),
          }),
      },
    );
    expect(catalog.roots[0]?.name).toBe(paths.win32.basename(home) || home);
    expect(catalog.roots[0]?.absolutePath).toBe(paths.win32.resolve(home));
  },
);

it('preserves typed failures for unavailable index reads on both read operations', async () => {
  for (const operation of ['roots', 'directory'] as const) {
    await expect(
      readFilesystemScope(
        scope,
        {
          ...dependencies,
          readFile: () =>
            Promise.resolve<WorkspaceFileRead>({ state: 'unreadable' }),
        },
        operation,
      ),
    ).rejects.toMatchObject({
      payload: { code: `worker.filesystem.${operation}.invalidState` },
    });
  }
});
