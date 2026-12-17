import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type * as TypeScript from 'typescript';

function findWriterImports(
  src: string,
  runtime: string,
  ts: typeof TypeScript,
  /**
   * CAN-9911 B' PR3a: the unrouted daemon binding, which may reach the
   * writer. Any other file importing it is reported, so nothing the daemon
   * composes (main.ts, daemon.ts) loads it.
   */
  inert: ReadonlySet<string> = new Set(),
  /**
   * The binding's own suite, by the one file that may register it. The
   * suite is not scanned, so it may import the binding; any other importer
   * of the suite is reported.
   */
  suites: ReadonlyMap<string, string> = new Map(),
): string[] {
  const imports: string[] = [];
  const visited = new Set<string>();
  const options = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: {
      '@canopy/core-runtime': [runtime],
      '@canopy/core-runtime/*': [join(runtime, '*')],
    },
  };
  const writer = join(runtime, 'node/catalog/skill-store');

  function visit(file: string, chain: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    // Follow literal imports, re-exports, dynamic imports and require. A barrel
    // can also import a binding and export it in a separate statement.
    for (const { fileName } of ts.preProcessFile(source, true, true)
      .importedFiles) {
      if (fileName.includes('/catalog/skill-store/')) {
        imports.push(`${chain} imports ${fileName}`);
        continue;
      }
      if (
        !fileName.startsWith('.') &&
        !fileName.startsWith('@canopy/core-runtime')
      )
        continue;
      const { resolvedModule } = ts.resolveModuleName(
        fileName,
        file,
        options,
        ts.sys,
      );
      if (!resolvedModule) continue;
      const target = resolve(resolvedModule.resolvedFileName);
      const registrar = suites.get(target);
      if (
        inert.has(target) ||
        (registrar !== undefined && registrar !== file)
      ) {
        imports.push(`${chain} imports ${fileName}`);
        continue;
      }
      if (!target.startsWith(runtime + sep)) continue;
      if (target.startsWith(writer + sep)) {
        imports.push(`${chain} imports ${fileName}`);
      } else {
        visit(target, `${chain} -> ${fileName}`);
      }
    }
  }

  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    const path = join(src, file);
    if (/\.[cm]?[jt]sx?$/.test(file) && !inert.has(path) && !suites.has(path))
      visit(path, file);
  }
  return imports;
}

/**
 * CAN-10017 B' PR2: the `<data>/skills` write core moved to core-runtime and
 * reaches Electron main only through its host ports. Main stays the only
 * writer; these cases pin the seam, and the moved behaviour stays pinned by
 * skill-lock.qualification.test.ts through main's re-export shims.
 */
export function registerSkillStoreHostSuite(): void {
  describe("skills write core host ports (CAN-10017 B' PR2)", () => {
    // CAN-9911 B' PR3a re-scopes this pin and makes it the chain's inert
    // proof: only the unrouted binding and its suite reach the writer, and no
    // other daemon file, composed or test, imports the binding.
    test('core-daemon reaches the skill writer only from its unrouted binding', async () => {
      const src = resolve(__dirname, '../../../../../core-daemon/src');
      const runtime = resolve(
        __dirname,
        '../../../../../../packages/core-runtime/src',
      );
      expect(
        findWriterImports(
          src,
          runtime,
          await import('typescript'),
          new Set([join(src, 'skill-store-host.ts')]),
          new Map([
            [
              join(src, '__tests__/catalog-skill-store-writes-suite.ts'),
              join(src, '__tests__/catalog-marketplace-suite.ts'),
            ],
          ]),
        ),
      ).toEqual([]);
    });

    test('a daemon file importing the unrouted binding is reported', async () => {
      const ts = await import('typescript');
      const root = mkdtempSync(join(tmpdir(), 'skill-store-inert-'));
      try {
        const src = join(root, 'daemon');
        const runtime = join(root, 'runtime');
        mkdirSync(join(runtime, 'node/catalog/skill-store'), {
          recursive: true,
        });
        mkdirSync(src);
        const binding = join(src, 'binding.ts');
        writeFileSync(
          binding,
          "import '@canopy/core-runtime/node/catalog/skill-store/host';",
        );
        writeFileSync(join(src, 'daemon.ts'), 'export const daemon = 1;');
        expect(findWriterImports(src, runtime, ts, new Set([binding]))).toEqual(
          [],
        );
        writeFileSync(
          join(src, 'daemon.ts'),
          "export const load = () => import('./binding');",
        );
        expect(findWriterImports(src, runtime, ts, new Set([binding]))).toEqual(
          ['daemon.ts imports ./binding'],
        );
        // Its suite may be registered by one file only.
        const suite = join(src, 'suite.ts');
        writeFileSync(suite, "import './binding';");
        writeFileSync(join(src, 'daemon.ts'), "import './suite';");
        writeFileSync(join(src, 'other.ts'), "export * from './suite';");
        expect(
          findWriterImports(
            src,
            runtime,
            ts,
            new Set([binding]),
            new Map([[suite, join(src, 'daemon.ts')]]),
          ),
        ).toEqual(['other.ts imports ./suite']);
        rmSync(suite);
        rmSync(join(src, 'other.ts'));
        writeFileSync(join(src, 'daemon.ts'), 'export const daemon = 1;');
        // Unexempted, the binding itself is the writer import.
        expect(findWriterImports(src, runtime, ts)).toEqual([
          'binding.ts imports @canopy/core-runtime/node/catalog/skill-store/host',
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('a core-runtime barrel can expose reads but cannot forward the writer', async () => {
      const ts = await import('typescript');
      const root = mkdtempSync(join(tmpdir(), 'skill-store-barrel-'));
      try {
        const src = join(root, 'daemon');
        const runtime = join(root, 'runtime');
        const catalog = join(runtime, 'node/catalog');
        mkdirSync(src);
        mkdirSync(join(catalog, 'skill-store'), { recursive: true });
        writeFileSync(
          join(src, 'entry.ts'),
          "import '@canopy/core-runtime/node/catalog';",
        );
        writeFileSync(
          join(catalog, 'index.ts'),
          "export * from './second.js';",
        );
        const second = join(catalog, 'second.ts');
        writeFileSync(second, "export * from './skill-store-reads';");
        writeFileSync(
          join(catalog, 'skill-store-reads.ts'),
          'export const read = 1;',
        );
        expect(findWriterImports(src, runtime, ts)).toEqual([]);

        writeFileSync(
          join(catalog, 'skill-store/host.ts'),
          'export const write = 1;',
        );
        writeFileSync(second, "export { write } from './skill-store/host';");
        expect(findWriterImports(src, runtime, ts)).toEqual([
          'entry.ts -> @canopy/core-runtime/node/catalog -> ./second.js imports ./skill-store/host',
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('a duplicate port rejects the whole batch and keeps the original binding', async () => {
      await jest.isolateModulesAsync(async () => {
        const host =
          await import('@canopy/core-runtime/node/catalog/skill-store/host');
        host.configureSkillStoreHost({ dataDir: undefined });
        expect(() => host.getDataDir()).toThrow('has not bound dataDir');
        const dataDir = (): string => 'original';
        host.configureSkillStoreHost({ dataDir });
        expect(() =>
          host.configureSkillStoreHost({ dataDir: undefined }),
        ).toThrow('already bound dataDir');
        expect(() => host.configureSkillStoreHost({ dataDir })).toThrow(
          'already bound dataDir',
        );
        expect(() =>
          host.configureSkillStoreHost({
            platform: () => 'linux',
            dataDir: () => 'replacement',
          }),
        ).toThrow('already bound dataDir');
        expect(host.getDataDir()).toBe('original');
        expect(() => host.hostPlatform()).toThrow('has not bound platform');
      });
    });

    test('only an explicit test reset lets a new host bind', async () => {
      await jest.isolateModulesAsync(async () => {
        const host =
          await import('@canopy/core-runtime/node/catalog/skill-store/host');
        host.configureSkillStoreHost({ dataDir: () => 'original' });
        host.configureSkillStoreHost({
          skillResourceContextEnabled: () => true,
        });
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
          NODE_ENV: 'production',
        });
        try {
          expect(() => host.resetSkillStoreHostForTests()).toThrow(
            'Only tests can reset',
          );
          expect(host.getDataDir()).toBe('original');
          expect(host.skillResourceContextEnabled()).toBe(true);
        } finally {
          env.restore();
        }
        host.resetSkillStoreHostForTests();
        expect(() => host.getDataDir()).toThrow('has not bound dataDir');
        expect(() => host.skillResourceContextEnabled()).toThrow(
          'has not bound skillResourceContextEnabled',
        );
        host.configureSkillStoreHost({ dataDir: () => 'replacement' });
        expect(host.getDataDir()).toBe('replacement');
      });
    });

    test('an unbound host refuses before any read or write', async () => {
      await jest.isolateModulesAsync(async () => {
        const paths =
          await import('@canopy/core-runtime/node/catalog/skill-store/paths');
        expect(() => paths.getSkillsLockFilePath()).toThrow(
          'The skill store host has not bound dataDir, so nothing was read or written.',
        );
      });
    });

    test('source folders follow the host platform, read on every call', async () => {
      const root = mkdtempSync(join(tmpdir(), 'skill-store-host-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          const paths =
            await import('@canopy/core-runtime/node/catalog/skill-store/paths');
          let platform: NodeJS.Platform | null = 'win32';
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => platform,
          });
          expect(paths.getSourceDir('github:o:r')).toBe(
            join(root, 'skills', 'github%3Ao%3Ar'),
          );
          platform = 'linux';
          expect(paths.getSourceDir('github:o:r')).toBe(
            join(root, 'skills', 'github:o:r'),
          );
          platform = null;
          expect(paths.getSkillDir('github:o:r', 'x')).toBe(
            join(root, 'skills', 'github:o:r', 'x'),
          );
          // An explicit platform still wins, as it did in main.
          expect(paths.getSourceDirectoryName('a:b', 'win32')).toBe('a%3Ab');
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("Electron main's shims bind the ports before the core is used", async () => {
      await jest.isolateModulesAsync(async () => {
        const lock = await import('../lock-file');
        const mainPaths = await import('../../lib/paths');
        const host =
          await import('@canopy/core-runtime/node/catalog/skill-store/host');
        expect(host.getDataDir()).toBe(mainPaths.getDataDir());
        expect(lock.getLockKey('github:o:r', 'x')).toBe('github:o:r/x');
        // The service ports bind with the skill service's own shim.
        expect(() => host.skillResourceContextEnabled()).toThrow(
          'has not bound skillResourceContextEnabled',
        );
        await import('../skill-service');
        expect(typeof host.skillResourceContextEnabled()).toBe('boolean');
        expect(host.isInstalledSkillSourceId('github:o:r')).toBe(true);
        expect(host.isInstalledSkillSourceId('builtin:app')).toBe(false);
      });
    });

    test('the service reports a failed read from the core lock module', async () => {
      await jest.isolateModulesAsync(async () => {
        const service = await import('../skill-service');
        const lock =
          await import('@canopy/core-runtime/node/catalog/skill-store/lock-file');
        const read = jest.spyOn(lock, 'readLockFile').mockImplementation(() => {
          throw new Error('injected skill lock read failure');
        });
        try {
          expect(service.loadSkills()).toEqual({
            success: false,
            error: 'Error: injected skill lock read failure',
          });
          expect(read).toHaveBeenCalled();
        } finally {
          read.mockRestore();
        }
      });
    });

    test('a mock of a main module reaches the core through its port', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../skill-discovery', () => ({
          getGitHubToken: (): Promise<string> => Promise.resolve('token'),
          fetchGitHubTree: (): Promise<unknown> =>
            Promise.resolve({
              tree: [{ path: 'skills/x', type: 'tree', sha: 'sha-x' }],
              resolvedBranch: 'main',
              treeSha: 'root',
            }),
        }));
        try {
          const lock = await import('../lock-file');
          await expect(
            lock.fetchSkillFolderHash('o', 'r', 'skills/x'),
          ).resolves.toBe('sha-x');
          await expect(lock.fetchSkillFolderHash('o', 'r', '.')).resolves.toBe(
            'root',
          );
        } finally {
          jest.dontMock('../skill-discovery');
        }
      });
    });
  });
}
