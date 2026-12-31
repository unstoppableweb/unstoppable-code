import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { buildSync } from 'esbuild';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  SkillHostReply,
} from '@canopy/protocol/canopy-core';
import type * as TypeScript from 'typescript';
import type { createSkillTextScreen } from '../skill-text-screen';

function findWriterImports(
  src: string,
  runtime: string,
  ts: typeof TypeScript,
  inert: ReadonlySet<string> = new Set(),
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
  const tests = join(src, '__tests__') + sep;

  function visit(file: string, chain: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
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
        (registrar !== undefined &&
          registrar !== file &&
          !file.startsWith(tests)) ||
        (target.startsWith(tests) && !file.startsWith(tests))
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

const SHARE_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const SCREENED_REQUESTS = [
  { method: 'getSharedSkill', params: { skillId: 'skill-1' } },
  { method: 'getPublicSkillShareSnapshot', params: { externalId: SHARE_ID } },
  {
    method: 'getPublicCollectionShareSnapshot',
    params: { externalId: SHARE_ID, skillId: MEMBER_ID },
  },
] as const;
const ORDINARY_SKILL =
  '---\nname: Notes\ndescription: Notes\n---\n# Notes\n\nRead [the guide](https://example.com/guide?page=2).\n';
const FIXTURE_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
if (workerData === 'throw') throw new Error('crashed');
else if (workerData === 'exit') process.exit(0);
else if (workerData === 'malformed') parentPort.postMessage({ ok: 'true' });
else if (workerData === 'hang') setInterval(() => {}, 1000);
else parentPort.postMessage({ ok: true });
`;

function buildSkillTextScreenWorker(outfile: string): string {
  buildSync({
    entryPoints: [join(__dirname, '../skill-text-screen-worker.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  return outfile;
}

async function askForSkillText(
  request: (typeof SCREENED_REQUESTS)[number],
  rawSkill: string,
  screen: Parameters<typeof createSkillTextScreen>[0],
): Promise<SkillHostReply> {
  const { createSkillHostResponder } = await import('../skill-host-responder');
  const { createSkillTextScreen } = await import('../skill-text-screen');
  const contentHash = 'a'.repeat(64);
  const responder = createSkillHostResponder({
    screenSkillText: createSkillTextScreen(screen),
    getSharedSkill: (id) =>
      Promise.resolve({
        id,
        name: 'Notes',
        description: 'Notes',
        rawSkill,
        contentHash,
        shareScope: 'team',
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        owner: { type: 'user' as const, id: 'u1', name: 'Alice' },
        createdBy: { id: 'u1', name: 'Alice', email: null },
        canUpdate: true,
        canDelete: true,
        publicShare: null,
      }),
    getPublicSkillShareSnapshot: () =>
      Promise.resolve({ name: 'Notes', contentHash, rawSkill }),
    getPublicCollectionShareSnapshot: () =>
      Promise.resolve({
        contentHash,
        customSkills: [{ id: MEMBER_ID, name: 'Notes', contentHash, rawSkill }],
      }),
  });
  const replies: SkillHostReply[] = [];
  try {
    await responder.handle(
      {
        parentId: 1,
        requestId: 1,
        deadlineAtMs: Date.now() + 600_000,
        ...request,
      },
      (reply) => {
        replies.push(reply);
        return Promise.resolve();
      },
    );
  } finally {
    responder.stop();
  }
  expect(replies).toHaveLength(1);
  const [reply] = replies;
  if (!reply) throw new Error('The responder sent no reply');
  return reply;
}

function registerSkillTextScreenSuite(): void {
  describe('shared skill text is checked off the main thread', () => {
    const workerThreads = jest.requireActual<typeof WorkerThreads>(
      'node:worker_threads',
    );
    const { Worker } = workerThreads;
    const signal = new AbortController().signal;
    const live = new Set<WorkerThreads.Worker>();
    let root: string;
    let screenWorker: string;
    let fixtureWorker: string;
    let mostLive = 0;
    let started = 0;

    const allGone = async (): Promise<void> => {
      const until = Date.now() + 10_000;
      while (live.size > 0 && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(live.size).toBe(0);
    };

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'skill-text-screen-'));
      screenWorker = buildSkillTextScreenWorker(join(root, 'screen.cjs'));
      fixtureWorker = join(root, 'fixture.cjs');
      writeFileSync(fixtureWorker, FIXTURE_WORKER);
    });
    beforeEach(() => {
      mostLive = 0;
      started = 0;
      jest
        .spyOn(workerThreads, 'Worker')
        .mockImplementation((filename, options) => {
          const worker = new Worker(filename, options);
          started += 1;
          live.add(worker);
          mostLive = Math.max(mostLive, live.size);
          worker.once('exit', () => live.delete(worker));
          return worker;
        });
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      await Promise.all([...live].map((worker) => worker.terminate()));
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    test.each(SCREENED_REQUESTS)(
      '$method serves an ordinary skill and refuses a signed link',
      async (request) => {
        const screen = { workerPath: screenWorker, deadlineMs: 60_000 };
        await expect(
          askForSkillText(request, ORDINARY_SKILL, screen),
        ).resolves.toMatchObject({ ok: true, method: request.method });
        await expect(
          askForSkillText(
            request,
            `${ORDINARY_SKILL}[Get](https://files.example.com/a?sig=demo)\n`,
            screen,
          ),
        ).resolves.toMatchObject({ ok: false, reason: 'denied' });
        expect(started).toBe(2);
        await allGone();
      },
      150_000,
    );

    test('a text that takes too long is refused at the deadline while main keeps running', async () => {
      const deadlineMs = 2000;
      const startedAt = performance.now();
      let lastTick = startedAt;
      let longestGapMs = 0;
      const tick = (): void => {
        const now = performance.now();
        longestGapMs = Math.max(longestGapMs, now - lastTick);
        lastTick = now;
      };
      const timer = setInterval(tick, 20);
      const reply = await askForSkillText(
        SCREENED_REQUESTS[0],
        '[a](<'.repeat(30_000),
        { workerPath: screenWorker, deadlineMs },
      );
      tick();
      clearInterval(timer);
      const elapsedMs = performance.now() - startedAt;
      expect({
        reply,
        mainKeptRunning: longestGapMs < deadlineMs / 2,
        endedAtDeadline:
          elapsedMs > deadlineMs - 50 && elapsedMs < deadlineMs * 2,
      }).toMatchObject({
        reply: { ok: false, reason: 'denied' },
        mainKeptRunning: true,
        endedAtDeadline: true,
      });
      await allGone();
    }, 300_000);

    test.each(['throw', 'exit', 'malformed'])(
      'a worker that ends with %s refuses the skill',
      async (ending) => {
        await expect(
          askForSkillText(SCREENED_REQUESTS[0], ending, {
            workerPath: fixtureWorker,
          }),
        ).resolves.toMatchObject({ ok: false, reason: 'denied' });
        await allGone();
      },
      30_000,
    );

    test('a worker file that is missing refuses the skill', async () => {
      await expect(
        askForSkillText(SCREENED_REQUESTS[0], ORDINARY_SKILL, {
          workerPath: join(root, 'missing.cjs'),
        }),
      ).resolves.toMatchObject({ ok: false, reason: 'denied' });
      await allGone();
    }, 30_000);

    test('time in the queue does not count against the next skill, and at most four run at once', async () => {
      const { createSkillTextScreen } = await import('../skill-text-screen');
      const screen = createSkillTextScreen({
        workerPath: fixtureWorker,
        deadlineMs: 5000,
      });
      const slow = Array.from({ length: 4 }, () =>
        screen('hang', signal).catch(String),
      );
      const ordinary = ['a', 'b', 'c'].map((text) => screen(text, signal));
      expect(started).toBe(4);
      await expect(Promise.all(slow)).resolves.toEqual(
        Array.from({ length: 4 }, () => 'ResponderRefusedError: denied'),
      );
      await expect(Promise.all(ordinary)).resolves.toHaveLength(3);
      expect(mostLive).toBe(4);
      await allGone();
    }, 60_000);

    test('an abort ends a running check and drops a waiting one', async () => {
      const { createSkillTextScreen } = await import('../skill-text-screen');
      const screen = createSkillTextScreen({
        workerPath: fixtureWorker,
        deadlineMs: 60_000,
      });
      const controller = new AbortController();
      const checks = Array.from({ length: 5 }, () =>
        screen('hang', controller.signal).catch(String),
      );
      controller.abort();
      await expect(Promise.all(checks)).resolves.toEqual(
        Array.from({ length: 5 }, () => 'ResponderRefusedError: expired'),
      );
      await allGone();
      expect(started).toBe(4);
      await expect(screen('next', signal)).resolves.toBeUndefined();
      await expect(screen('next', controller.signal)).rejects.toMatchObject({
        reason: 'expired',
      });
      expect(started).toBe(5);
      await allGone();
    }, 60_000);

    test('the desktop build ships the worker file the app starts', async () => {
      const { screenSkillText } = await import('../skill-text-screen');
      const spy = jest.mocked(workerThreads.Worker);
      await expect(screenSkillText('text', signal)).rejects.toMatchObject({
        reason: 'denied',
      });
      expect(spy.mock.calls[0]?.[0]).toBe(
        join(__dirname, '../skill-text-screen-worker.js'),
      );
      const config = readFileSync(
        resolve(__dirname, '../../../../electron.vite.config.ts'),
        'utf8',
      );
      expect(config).toContain(
        "'apps/desktop-app/src/main/skills/skill-text-screen-worker.ts'",
      );
      expect(config).toContain("outfile: 'skill-text-screen-worker.js'");
      await allGone();
    }, 30_000);
  });
}

export function registerSkillStoreHostSuite(): void {
  registerSkillTextScreenSuite();

  describe("skills write core host ports (CAN-10017 B' PR2)", () => {
    test('core-daemon reaches the skill writer only through skill-store-host and daemon composition', async () => {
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
          new Set(),
          new Map([[join(src, 'skill-store-host.ts'), join(src, 'daemon.ts')]]),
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
        expect(findWriterImports(src, runtime, ts)).toEqual([
          'binding.ts imports @canopy/core-runtime/node/catalog/skill-store/host',
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('daemon tests can load the skill host but shipped daemon files cannot reach it through them', async () => {
      const ts = await import('typescript');
      const root = mkdtempSync(join(tmpdir(), 'skill-store-tests-'));
      try {
        const src = join(root, 'daemon');
        const runtime = join(root, 'runtime');
        mkdirSync(join(src, '__tests__'), { recursive: true });
        mkdirSync(runtime);
        const host = join(src, 'skill-store-host.ts');
        const daemon = join(src, 'daemon.ts');
        const other = join(src, 'other.ts');
        const suite = join('__tests__', 'suite.ts');
        const find = (): string[] =>
          findWriterImports(
            src,
            runtime,
            ts,
            new Set(),
            new Map([[host, daemon]]),
          );
        writeFileSync(host, 'export const run = 1;');
        writeFileSync(daemon, "import './skill-store-host';");
        writeFileSync(join(src, suite), "export * from '../skill-store-host';");
        expect(find()).toEqual([]);

        writeFileSync(other, "import './skill-store-host';");
        expect(find()).toEqual(['other.ts imports ./skill-store-host']);
        writeFileSync(other, "export * from './__tests__/suite';");
        expect(find()).toEqual(['other.ts imports ./__tests__/suite']);

        rmSync(other);
        writeFileSync(
          join(src, suite),
          "import '@canopy/core-runtime/node/catalog/skill-store/host';",
        );
        expect(find()).toEqual([
          `${suite} imports @canopy/core-runtime/node/catalog/skill-store/host`,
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

    test('skill host responder screens presigned links, refuses scoped public shares, coerces socketAlerts, rejects prototype keys, and expires late replies', async () => {
      const { createSkillHostResponder } =
        await import('../skill-host-responder');
      const { createSkillTextScreen } = await import('../skill-text-screen');
      const root = mkdtempSync(join(tmpdir(), 'skill-text-screen-'));
      const replies: unknown[] = [];
      let clock = 1000;
      const hash = 'a'.repeat(64);
      const responder = createSkillHostResponder({
        now: () => clock,
        screenSkillText: createSkillTextScreen({
          workerPath: buildSkillTextScreenWorker(join(root, 'screen.cjs')),
        }),
        getSharedSkill: (skillId) =>
          Promise.resolve({
            id: skillId,
            name: 'Leaky',
            description: 'Leaky',
            rawSkill:
              '---\nname: Leaky\ndescription: Leaky\n---\n[Get](<https://f.invalid/release)v2?sig=demo>)\n',
            contentHash: hash,
            shareScope: 'team',
            createdAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
            owner: { type: 'user' as const, id: 'u1', name: 'Alice' },
            createdBy: { id: 'u1', name: 'Alice', email: null },
            canUpdate: true,
            canDelete: true,
            publicShare: null,
          }),
        getPublicSkillShareSnapshot: () =>
          Promise.resolve({
            name: 'Scoped',
            contentHash: hash,
            rawSkill: '---\nname: Scoped\ndescription: Scoped\n---\nSafe\n',
            scopedShare: true,
          }),
      });
      try {
        await responder.handle(
          {
            parentId: 1,
            requestId: 1,
            deadlineAtMs: 31_000,
            method: 'getSharedSkill',
            params: { skillId: 'skill-1' },
          },
          (reply) => {
            replies.push(reply);
            return Promise.resolve();
          },
        );
        expect(replies.pop()).toMatchObject({
          parentId: 1,
          requestId: 1,
          method: 'getSharedSkill',
          ok: false,
          reason: 'denied',
        });

        await responder.handle(
          {
            parentId: 1,
            requestId: 2,
            deadlineAtMs: 5000,
            method: 'getPublicSkillShareSnapshot',
            params: { externalId: '11111111-1111-4111-8111-111111111111' },
          },
          (reply) => {
            replies.push(reply);
            return Promise.resolve();
          },
        );
        expect(replies.pop()).toMatchObject({
          parentId: 1,
          requestId: 2,
          method: 'getPublicSkillShareSnapshot',
          ok: false,
          reason: 'denied',
        });

        clock = 6000;
        await responder.handle(
          {
            parentId: 1,
            requestId: 3,
            deadlineAtMs: 5000,
            method: 'skillResourceContextEnabled',
            params: {},
          },
          (reply) => {
            replies.push(reply);
            return Promise.resolve();
          },
        );
        expect(replies.pop()).toMatchObject({
          parentId: 1,
          requestId: 3,
          method: 'skillResourceContextEnabled',
          ok: false,
          reason: 'expired',
        });
      } finally {
        responder.stop();
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('daemon skill write route fails closed with zero disk writes when daemon health is latched', async () => {
      const root = mkdtempSync(join(tmpdir(), 'skill-write-outage-'));
      try {
        await jest.isolateModulesAsync(async () => {
          jest.dontMock('../../lib/daemon-skill-write-route');
          jest.doMock('../../lib/paths', () => ({
            ...jest.requireActual<object>('../../lib/paths'),
            getDataDir: (): string => root,
          }));
          jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
            getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
              isLatched: (): boolean => true,
            }),
          }));
          try {
            const route = await import('../../lib/daemon-skill-write-route');
            expect(route.DAEMON_SKILL_WRITE_PLATFORMS).toEqual({
              darwin: true,
              linux: true,
              win32: true,
            });
            await expect(
              route.writeRawSkillInDaemon({
                skillName: 'outage-skill',
                rawSkill: '---\nname: outage-skill\ndescription: No\n---\n',
              }),
            ).rejects.toMatchObject({
              payload: {
                kind: 'unavailable',
                code: 'core.catalog.skillsUnavailable',
              },
            });
            const saveResult = await route.saveCustomSkillInDaemon({
              name: 'outage-custom',
              description: 'No',
              body: 'Body',
            });
            expect(saveResult.success).toBe(false);
            expect(readdirSync(root)).toEqual([]);
          } finally {
            jest.dontMock('../../lib/paths');
            jest.dontMock('../../canopy-runtime/electron-daemon-health');
          }
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    test('every daemon remove runs inside a FIFO admission the uninstall callback binds to, and partial install outcomes survive', async () => {
      await jest.isolateModulesAsync(async () => {
        jest.dontMock('../../lib/daemon-skill-write-route');
        try {
          const route = await import('../../lib/daemon-skill-write-route');
          const { handleSkillHostContextRequest } =
            await import('../skill-host-responder-context');
          const localId = 'github:o/r/x';
          const prepare = (): Promise<unknown> =>
            handleSkillHostContextRequest(
              {
                parentId: 11,
                requestId: 1,
                deadlineAtMs: 9e15,
                method: 'prepareSkillUninstall',
                params: { localId },
              },
              new AbortController().signal,
              () => false,
              {
                installContext: {
                  prepareSkillUninstall: () => Promise.resolve(null),
                },
              },
            ).then(
              (reply) => (reply?.ok === true ? 'ok' : 'refused'),
              (error: unknown) =>
                error instanceof Error ? error.name : String(error),
            );
          expect(await prepare()).toBe('SkillRemoveAdmissionChangedError');
          expect(
            await route.runAdmittedSkillRemove('github:o/r', 'x', {}, prepare),
          ).toBe('ok');
          const outcomes = [{ name: 'a', outcome: 'installed' }];
          const parsed = route.partialInstallOutcomes({
            reason: 'partial',
            outcomes,
          });
          expect(parsed.success && parsed.data.outcomes).toEqual(outcomes);
          expect(route.partialInstallOutcomes(null).success).toBe(false);
        } finally {
          jest.dontMock('../../lib/daemon-skill-write-route');
        }
      });
    });
    test('skill mutation holder does not see pending conflicts while a follower queues (S7/M3)', async () => {
      const root = mkdtempSync(join(tmpdir(), 'skill-mutation-holder-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          const mutations =
            await import('@canopy/core-runtime/node/catalog/skill-store/skill-mutations');
          const service =
            await import('@canopy/core-runtime/node/catalog/skill-store/skill-service');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
            writeFileAtomicallySync: (target, data) => {
              writeFileSync(target, data, 'utf8');
            },
          });

          const firstEntered = Promise.withResolvers<void>();
          const firstRelease = Promise.withResolvers<void>();
          const followerStarted = Promise.withResolvers<void>();
          const followerRelease = Promise.withResolvers<void>();
          const state = (): [boolean, boolean] => [
            mutations.skillMutationHeld(),
            mutations.skillMutationPending(),
          ];
          let leakedCheck!: Promise<[boolean, boolean]>;
          const rawSkill =
            '---\nname: direct-local\ndescription: Held turn write\n---\nBody\n';

          expect(state()).toEqual([false, false]);

          let firstTurn: Promise<void> | undefined;
          let followerTurn: Promise<void> | undefined;
          try {
            firstTurn = mutations.runSkillMutation(async () => {
              expect(state()).toEqual([true, false]);
              firstEntered.resolve();
              await firstRelease.promise;
              expect(state()).toEqual([true, false]);
              expect(
                service.writeRawSkill({ skillName: 'direct-local', rawSkill })
                  .skillName,
              ).toBe('direct-local');
              leakedCheck = followerStarted.promise.then(state);
            });

            await Promise.race([firstEntered.promise, firstTurn]);
            expect(state()).toEqual([false, true]);
            expect(() =>
              service.writeRawSkill({ skillName: 'outside', rawSkill }),
            ).toThrow('Another skill change is in progress');

            followerTurn = mutations.runSkillMutation(async () => {
              expect(state()).toEqual([true, false]);
              followerStarted.resolve();
              await followerRelease.promise;
            });

            firstRelease.resolve();
            await firstTurn;
            await expect(leakedCheck).resolves.toEqual([false, true]);
            followerRelease.resolve();
            await followerTurn;
          } finally {
            firstRelease.resolve();
            followerRelease.resolve();
            await Promise.allSettled(
              [firstTurn, followerTurn].filter(
                (p): p is Promise<void> => p !== undefined,
              ),
            );
          }
          expect(state()).toEqual([false, false]);

          await expect(
            mutations.runSkillMutation(() => Promise.reject(new Error('boom'))),
          ).rejects.toThrow('boom');
          expect(state()).toEqual([false, false]);
          await expect(
            mutations.runSkillMutation(() => Promise.resolve(state())),
          ).resolves.toEqual([true, false]);
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('isProvenSkillHostPeer admits owner and proven leased desktop peers across host channel and org copy writes', async () => {
      const root = mkdtempSync(join(tmpdir(), 'skill-host-peer-'));
      try {
        const { createCanopyDispatcher, DESKTOP_DISPATCH_TAG_PRINCIPAL } =
          await import('@canopy/core-runtime');
        const {
          CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
          CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
          CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
          CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
        } = await import('@canopy/protocol/canopy-core');
        const {
          createSkillHostChannel,
          isProvenSkillHostPeer,
          SKILL_HOST_PEER_GRANT,
        } = await import('../../../../../core-daemon/src/skill-host-channel');
        const { createSkillOrgCopyHandlers } =
          await import('../../../../../core-daemon/src/skill-org-copy-writes');
        const { getSourceDirectoryName } =
          await import('@canopy/core-runtime/node/catalog/skill-store/paths');

        const makeContext = (
          overrides: Partial<CanopyCallerDescriptor> = {},
        ): CanopyHandlerContext => ({
          requestId: 'req-1',
          caller: {
            principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
            clientInstanceId: 'electron-main',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: [SKILL_HOST_PEER_GRANT],
            ...overrides,
          },
          metadata: { idempotencyKey: 'k-1' },
          signal: new AbortController().signal,
        });

        const leasedPeerCtx = makeContext({
          principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
        });
        expect(isProvenSkillHostPeer(makeContext())).toBe(true);
        expect(isProvenSkillHostPeer(leasedPeerCtx)).toBe(true);
        const deniedOverrides: Partial<CanopyCallerDescriptor>[] = [
          { principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID },
          {
            principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
            dispatchTagPrincipal: 'cli',
          },
          {
            principalId: 'desktop-window:w1',
            dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          },
          { ...leasedPeerCtx.caller, interfaceKind: 'cli' },
          { ...leasedPeerCtx.caller, grants: [] },
        ];
        for (const denied of deniedOverrides)
          expect(isProvenSkillHostPeer(makeContext(denied))).toBe(false);

        const channel = createSkillHostChannel();
        let stream: { close(): void } | undefined;
        try {
          const dispatcher = createCanopyDispatcher({
            profile: 'core',
            definitions: {
              queries: {},
              instructions: CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
              streams: CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
            },
            handlers: { queries: {}, ...channel.handlers },
          });
          const unleased: { kind: string; outcome?: string }[] = [];
          await dispatcher.openStream(
            'core.catalog.skillHost.requests',
            {},
            { caller: leasedPeerCtx.caller, onFrame: (f) => unleased.push(f) },
          );
          await new Promise((done) => setImmediate(done));
          expect(unleased).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ kind: 'end', outcome: 'error' }),
            ]),
          );

          const leasedFrames: unknown[] = [];
          const lease = { leaseId: 'lease-desktop-1' };
          stream = await dispatcher.openStream(
            'core.catalog.skillHost.requests',
            {},
            {
              caller: leasedPeerCtx.caller,
              lease,
              onFrame: (f) => leasedFrames.push(f),
            },
          );
          const pendingReply = channel.send(
            'hasSkillInstallReceipt',
            { localId: 'custom:app/hello' },
            { parentId: 7 },
          );
          await new Promise((done) => setImmediate(done));
          expect(leasedFrames).toHaveLength(1);
          const reply: SkillHostReply = {
            parentId: 7,
            requestId: 1,
            method: 'hasSkillInstallReceipt',
            ok: true,
            result: true,
          };
          await expect(
            dispatcher.instruction(
              'core.catalog.skillHost.respond',
              { reply },
              { caller: leasedPeerCtx.caller, lease },
            ),
          ).resolves.toEqual({});
          await expect(pendingReply).resolves.toMatchObject({
            ok: true,
            result: true,
          });
        } finally {
          stream?.close();
          channel.close();
        }

        const skillsRoot = join(root, 'skills');
        const sourceDir = (sourceId: string): string =>
          join(skillsRoot, getSourceDirectoryName(sourceId, process.platform));
        const handlers = createSkillOrgCopyHandlers({
          getSkillsRootDir: () => skillsRoot,
          getSourceDir: sourceDir,
          runSkillMutation: (work) => work(),
          writeFileAtomically: (target, data) => {
            writeFileSync(target, data, 'utf8');
            return Promise.resolve();
          },
        });
        const orgParams = {
          organizationId: 'org_1',
          skillName: 'review-1a2b',
          rawSkill: '---\nname: review\ndescription: Org copy\n---\n',
          _meta: { idempotencyKey: 'k-org' },
        };
        const unproven = makeContext({
          principalId: CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
        });
        await expect(
          Promise.resolve().then(() =>
            handlers['core.catalog.skill.orgCopy.write'](orgParams, unproven),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          handlers['core.catalog.skill.orgCopy.write'](
            orgParams,
            leasedPeerCtx,
          ),
        ).resolves.toEqual({});
        expect(
          readFileSync(
            join(sourceDir('org:org_1'), 'review-1a2b', 'SKILL.md'),
            'utf8',
          ),
        ).toBe(orgParams.rawSkill);
        await expect(
          handlers['core.catalog.skill.orgCopy.remove'](
            {
              organizationId: 'org_1',
              skillName: 'review-1a2b',
              _meta: { idempotencyKey: 'k-org-rm' },
            },
            leasedPeerCtx,
          ),
        ).resolves.toEqual({});
        expect(readdirSync(sourceDir('org:org_1'))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('pipelinePackageCacheSegments matches package-cache layout and rejects invalid digests (S3/M2)', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pipeline-pkg-segments-'));
      try {
        const { computePipelinePackageDigest, pipelinePackageCacheSegments } =
          await import('@canopy/protocol/pipelines');
        const { installPipelinePackageAtomically } =
          await import('@canopy/execution-engine/node/pipelines/package-cache');

        for (const bad of [
          '',
          'pp:v1:',
          'pp:v1:../escape',
          'pp:v1:short',
          `sha256:${'a'.repeat(43)}`,
        ])
          expect(() => pipelinePackageCacheSegments(bad)).toThrow(RangeError);

        const manifest = {
          version: 1 as const,
          pipelineContentHash: 'a'.repeat(64),
          resources: [],
          bindings: [],
          environmentRequirements: [],
          totalFiles: 0,
          totalBytes: 0,
        };
        const digest = await computePipelinePackageDigest(manifest);
        const segments = pipelinePackageCacheSegments(digest);
        expect(segments).toEqual(['packages', digest.slice('pp:v1:'.length)]);
        expect(
          await installPipelinePackageAtomically({
            packagesRoot: root,
            digest,
            manifest,
            fetchBlob: () => Promise.reject(new Error('unexpected blob fetch')),
          }),
        ).toBe(resolve(root, ...segments));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('skill update check progress (CAN-9911)', () => {
    const RUNNING = {
      operation: 'check-updates',
      status: 'running',
      message: 'Checking installed skills for updates...',
    };
    const COMPLETE = {
      operation: 'check-updates',
      status: 'complete',
      message: 'Skill update check complete.',
      updateMap: { 'github:o:r/a': true, 'github:o:r/b': false },
    };

    async function runUpdateCheck(
      from: 'startup' | 'button',
      answer: (connection: AbortController) => Promise<object>,
    ): Promise<{ window: unknown[]; button: unknown[] }> {
      const root = mkdtempSync(join(tmpdir(), 'skill-update-progress-'));
      const window: unknown[] = [];
      const button: unknown[] = [];
      const finished = Promise.withResolvers<void>();
      const connection = new AbortController();
      const { signal } = connection;
      const session = {
        signal,
        client: {
          signal,
          manifest: { has: (): boolean => true },
          openStream: (): Promise<object> =>
            Promise.resolve({
              onFrame: (): (() => void) => () => undefined,
              close: (): void => undefined,
            }),
          instruction: (): Promise<object> => answer(connection),
        },
      };
      const runtime: { current?: object } = {};
      const routeMocks: Record<string, () => object> = {
        '../../lib/paths': () => ({
          ...jest.requireActual<object>('../../lib/paths'),
          getDataDir: (): string => root,
        }),
        '../../lib/window-send': () => ({
          sendToWindowDetailed: (
            _window: unknown,
            _channel: string,
            progress: unknown,
          ): object => {
            window.push(progress);
            return { delivered: true };
          },
        }),
        '../../canopy-runtime/desktop-runtime-access': () => ({
          getDesktopCanopyRuntime: (): unknown => runtime.current,
        }),
        '../../canopy-runtime/electron-daemon-health': () => ({
          getElectronDaemonHealth: (): object => ({
            isLatched: (): boolean => false,
            setConsumerEnabled: (): void => undefined,
          }),
        }),
        '../../canopy-runtime/electron-daemon-access': () => ({
          getElectronDaemonConnections: (): object => ({
            get: (): Promise<object> => Promise.resolve(session),
          }),
          getElectronDaemonFilesContext: (): Promise<object> =>
            Promise.resolve({
              authorityId: 'authority-1',
              canonicalDataRoot: root,
            }),
          onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
            undefined,
        }),
      };
      const startupMocks: Record<string, () => object> = {
        '../../local-only/policy': () => ({
          allowsAutomaticCall: (id: string): boolean =>
            id === 'skills.update-check',
          runsDeferredStartupTasksImmediately: (): boolean => true,
        }),
        '../../lib/realistic-startup-performance': () => ({
          isRealisticStartupPerformanceEnabled: (): boolean => false,
          recordRealisticStartupPerformanceEvent: (event: string): void => {
            if (event === 'startup:skill-plugin-refresh:completed')
              finished.resolve();
          },
        }),
        '../../observability': () => ({
          getObservabilityService: (): object => ({
            recordAppDiagnostic: (): void => undefined,
          }),
        }),
        '../../plugins/plugin-service': () => ({
          reconcileManagedMarketplaceReceiptsAtStartup: (): object => ({
            status: 'settled',
          }),
        }),
        '../../plugins/codex-staging-janitor': () => ({
          sweepCodexMarketplaceStaging: (): Promise<void> => Promise.resolve(),
        }),
        '../../memory/local/import/import-job': () => ({
          enqueueStartupLocalMemoryImportBatch: (): Promise<void> =>
            Promise.resolve(),
        }),
        '../../ledger/lifecycle': () => ({
          reconcileLedgerScopesAtStartup: (): Promise<string> =>
            Promise.resolve('incomplete'),
        }),
        '../../ledger/summary-reconciliation': () => ({}),
        '../../feedback/turn-feedback-client': () => ({}),
        '../../canopy-cloud/shared-item-subscriptions': () => ({}),
        '../../lib/daemon-blueprint-catalog-route': () => ({}),
      };
      try {
        await jest.isolateModulesAsync(async () => {
          jest.dontMock('../../lib/daemon-skill-write-route');
          for (const [path, factory] of Object.entries(routeMocks))
            jest.doMock(path, factory);
          const route = await import('../../lib/daemon-skill-write-route');
          const dispatch =
            await import('../../canopy-runtime/skill-catalog-dispatch');
          const writes = route.createDaemonSkillCatalogWriteHandlers();
          runtime.current = {
            instruction: (
              name: 'core.catalog.skill.updates.check',
              params: Parameters<(typeof writes)[typeof name]>[0],
              options: Pick<CanopyHandlerContext, 'caller' | 'metadata'>,
            ): unknown =>
              writes[name](params, {
                requestId: 'req-1',
                signal: new AbortController().signal,
                ...options,
              }),
            query: (): Promise<object> =>
              Promise.resolve({
                skills: [
                  {
                    skillName: 'a',
                    origin: 'installed',
                    updateAvailable: true,
                  },
                  {
                    skillName: 'b',
                    origin: 'installed',
                    updateAvailable: false,
                  },
                  { skillName: 'c', origin: 'custom', updateAvailable: false },
                ].map((skill) => ({ sourceId: 'github:o:r', ...skill })),
              }),
          };
          try {
            if (from === 'button') {
              await dispatch.checkSkillUpdatesThroughCore((progress) => {
                button.push(progress);
              });
              return;
            }
            for (const [path, factory] of Object.entries(startupMocks))
              jest.doMock(path, factory);
            const { scheduleDeferredStartupBackgroundTasks } =
              await import('../../startup-background-tasks');
            const cancel = scheduleDeferredStartupBackgroundTasks(() => null);
            try {
              await finished.promise;
            } finally {
              cancel();
            }
          } finally {
            route.resetDaemonSkillWriteBridgeForTests();
          }
        });
        return { window, button };
      } finally {
        for (const path of Object.keys({ ...routeMocks, ...startupMocks }))
          jest.dontMock(path);
        rmSync(root, { recursive: true, force: true });
      }
    }

    const answered = (): Promise<object> =>
      Promise.resolve({
        updates: [
          {
            entryId: 'skill:github:o:r/a',
            sourceId: 'github:o:r',
            skillName: 'a',
            updateAvailable: true,
          },
        ],
        checkedCount: 2,
        updateCount: 1,
      });

    test('the startup check tells the window it runs, then the status of every installed skill', async () => {
      expect(await runUpdateCheck('startup', answered)).toEqual({
        window: [RUNNING, COMPLETE],
        button: [],
      });
    });

    test('a startup check that fails tells the window why', async () => {
      const failed = (): Promise<object> =>
        Promise.reject(new Error('The service stopped.'));
      expect(await runUpdateCheck('startup', failed)).toEqual({
        window: [
          RUNNING,
          {
            operation: 'check-updates',
            status: 'error',
            message: 'The service stopped.',
          },
        ],
        button: [],
      });
    });

    test('a startup check cut off with its connection does not stay on checking', async () => {
      const cutOff = (connection: AbortController): Promise<object> =>
        new Promise((_resolve, reject) => {
          const lost = new Error('The connection closed.');
          connection.signal.addEventListener('abort', () => reject(lost), {
            once: true,
          });
          connection.abort(lost);
        });
      expect(await runUpdateCheck('startup', cutOff)).toEqual({
        window: [
          RUNNING,
          {
            operation: 'check-updates',
            status: 'error',
            message: 'The connection closed.',
          },
        ],
        button: [],
      });
    });

    test('the Check for updates button gets one set of events and the window gets none', async () => {
      expect(await runUpdateCheck('button', answered)).toEqual({
        window: [],
        button: [RUNNING, COMPLETE],
      });
    });
  });

  describe('skill remove admissions (S2a)', () => {
    const orgA = {
      kind: 'organization' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
    };
    const orgB = {
      kind: 'organization' as const,
      organizationId: '22222222-2222-4111-8111-111111111111',
    };
    const noop = (): Promise<void> => Promise.resolve();
    const gate = (): { p: Promise<void>; ok: () => void } => {
      const { promise: p, resolve: ok } = Promise.withResolvers<void>();
      return { p, ok };
    };
    const settle = (
      ...ps: (Promise<unknown> | undefined)[]
    ): Promise<unknown> =>
      Promise.race([
        Promise.allSettled(ps.filter((p): p is Promise<unknown> => Boolean(p))),
        new Promise<void>((r) => setTimeout(r, 2e3).unref()),
      ]);
    const waitStep = async (
      ready: Promise<void>,
      ...guards: Promise<unknown>[]
    ): Promise<void> => {
      let t: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          new Promise<never>(
            (_r, rej) => (t = setTimeout(() => rej(new Error('timeout')), 2e3)),
          ),
          ...guards.map((p) =>
            p.then(() => Promise.reject(new Error('settled early'))),
          ),
        ]);
      } finally {
        if (t) clearTimeout(t);
      }
    };

    test('serializes FIFO, prevents re-entry/deadlock, isolates callers, and binds parentId', async () => {
      const { AsyncLocalStorage } = await import('node:async_hooks');
      const m = await import('../skill-remove-admissions');
      const { runWithSkillRemoveAdmission: admit } = m;
      const { snapshotSkillRemoveAdmission: snap } = m;
      const { bindSkillRemoveAdmissionParent: bind } = m;
      const Changed = m.SkillRemoveAdmissionChangedError;
      const reErr = 'Skill remove admission is not re-entrant.';
      const occErr =
        'Nested skill remove admission cannot wait on an occupied key.';
      const [id, idUp] = ['custom:app/d', 'custom:app/D'];
      const log: string[] = [];
      const [g, started] = [gate(), gate()];
      let [a, b, c]: (Promise<void> | undefined)[] = [];
      let detachedRun: (() => Promise<void>) | undefined;
      try {
        a = admit(
          id,
          {
            context: orgA,
            validateCurrent: () => Promise.resolve(void log.push('vA')),
          },
          async () => {
            log.push('A');
            await expect(admit(idUp, {}, noop)).rejects.toThrow(reErr);
            await admit('custom:app/n', {}, async () => {
              log.push('n');
              await expect(admit(id, {}, noop)).rejects.toThrow(reErr);
            });
            detachedRun = AsyncLocalStorage.bind(() =>
              admit(id, {}, () => Promise.resolve(void log.push('det'))),
            );
            started.ok();
            await g.p;
            expect(snap(idUp)).toBeUndefined();
            expect(await snap(id)?.revalidate()).toEqual(orgA);
            throw new Error('failA');
          },
        );
        await waitStep(started.p, a);
        expect(snap(id)).toBeUndefined();
        b = admit(idUp, { context: orgB }, () => {
          log.push('B');
          expect(snap(idUp)?.context).toEqual(orgB);
          throw new Error('syncB');
        });
        c = admit(id, { context: { kind: 'personal' } }, async () => {
          log.push('C');
          expect(await snap(id)?.revalidate()).toEqual({ kind: 'personal' });
        });
        await admit('custom:app/o', {}, async () => {
          log.push('o');
          expect(() => bind(id, 77)).toThrow(Changed);
          await expect(admit(idUp, {}, noop)).rejects.toThrow(occErr);
        });
        expect(log).toEqual(['A', 'n', 'o']);
        g.ok();
        const out = await Promise.allSettled([a, b, c]);
        const msg = (r: PromiseSettledResult<void>): string =>
          r.status === 'rejected' && r.reason instanceof Error
            ? r.reason.message
            : r.status;
        expect(out.map(msg)).toEqual(['failA', 'syncB', 'fulfilled']);
        expect(log).toEqual(['A', 'n', 'o', 'vA', 'B', 'C']);
        expect(snap(id)).toBeUndefined();
        if (!detachedRun) throw new Error('missing detachedRun');
        await detachedRun();
        expect(log.at(-1)).toBe('det');
      } finally {
        g.ok();
        await settle(a, b, c);
      }

      const [hA, hB] = [gate(), gate()];
      let [x, y]: (Promise<void> | undefined)[] = [];
      try {
        x = admit('custom:app/x', {}, async () => {
          hA.ok();
          await waitStep(hB.p);
          await expect(admit('custom:app/y', {}, noop)).rejects.toThrow(occErr);
        });
        y = admit('custom:app/y', {}, async () => {
          hB.ok();
          await waitStep(hA.p);
          await expect(admit('custom:app/X', {}, noop)).rejects.toThrow(occErr);
        });
        await Promise.all([x, y]);
      } finally {
        hA.ok();
        hB.ok();
        await settle(x, y);
      }
      expect(await admit('custom:app/x', {}, () => Promise.resolve(1))).toBe(1);

      const bid = 'custom:app/b';
      const bad = [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
      await expect(admit(' ', {}, noop)).rejects.toThrow(RangeError);
      for (const n of bad)
        await expect(admit(bid, { parentId: n }, noop)).rejects.toThrow(
          RangeError,
        );
      expect(() => bind(bid, 10)).toThrow(Changed);

      const mutableCtx = { ...orgA };
      const [entered, done] = [gate(), gate()];
      let [staleBind, staleSnap]: ((() => unknown) | undefined)[] = [];
      let preBind: ReturnType<typeof snap>;
      const run1 = admit(bid, { context: mutableCtx }, async () => {
        mutableCtx.organizationId = orgB.organizationId;
        preBind = snap(bid);
        expect(preBind?.context).toEqual(orgA);
        staleBind = AsyncLocalStorage.bind(() => bind(bid, 99));
        staleSnap = AsyncLocalStorage.bind(() => snap(bid, 40));
        entered.ok();
        await done.p;
      });
      try {
        await waitStep(entered.p, run1);
        expect([snap(bid), snap(bid, 20)]).toEqual([undefined, undefined]);
        for (const n of bad) expect(() => bind(bid, n)).toThrow(Changed);
        expect(bind(bid, 10).context).toEqual(orgA);
        expect(bind(bid, 10).context).toEqual(orgA);
        expect(() => bind(bid, 20)).toThrow(Changed);
        expect(() => preBind?.assertActive()).toThrow(Changed);
        expect(snap(bid) ?? snap(bid, 20) ?? snap(bid, -1)).toBeUndefined();
        expect(await snap(bid, 10)?.revalidate()).toEqual(orgA);
      } finally {
        done.ok();
        await settle(run1);
      }

      const [vGate, vEntered] = [gate(), gate()];
      let leaked: ReturnType<typeof snap>;
      let revalP: Promise<unknown> | undefined;
      try {
        await admit(
          bid,
          {
            parentId: 40,
            context: orgA,
            validateCurrent: async () => {
              vEntered.ok();
              await vGate.p;
            },
          },
          async () => {
            expect(() => staleBind?.()).toThrow(Changed);
            expect(staleSnap?.()).toBeUndefined();
            expect(() => bind(bid, 41)).toThrow(Changed);
            leaked = snap(bid, 40);
            if (!leaked) throw new Error('missing active snapshot');
            revalP = leaked.revalidate();
            await waitStep(vEntered.p, revalP);
          },
        );
      } finally {
        vGate.ok();
      }
      await expect(revalP).rejects.toThrow(Changed);
      await admit(
        bid,
        {
          parentId: 40,
          context: orgB,
          validateCurrent: () => Promise.reject(new Error('stale')),
        },
        async () => {
          expect(() => leaked?.assertActive()).toThrow(Changed);
          await expect(snap(bid, 40)?.revalidate()).rejects.toThrow('stale');
        },
      );
    });
  });

  describe('skill host responder protocol (S2b)', () => {
    const orgId = '11111111-1111-4111-8111-abcdef111111';
    const orgCtx = { kind: 'organization' as const, organizationId: orgId };
    const localId = 'custom:app/demo';
    const [hashA, hashB] = ['a'.repeat(64), 'b'.repeat(64)];

    test('narrows/projects uninstall receipts and validates wire replies (R1-Imp-3, R1-Min-1)', async () => {
      const { SkillHostReplySchema } =
        await import('@canopy/protocol/canopy-core');
      const {
        ResponderRefusedError,
        narrowSkillReceipt,
        parseWireReply,
        projectUninstallReceipt,
      } = await import('../skill-host-responder-protocol');
      const refuse = (fn: () => unknown): unknown => {
        try {
          fn();
          return undefined;
        } catch (error) {
          return error instanceof ResponderRefusedError ? error.reason : error;
        }
      };

      const base = {
        family: 'skills' as const,
        remoteId: 'remote-1',
        ownerContext: { ...orgCtx },
        shareScope: 'organization' as const,
        hash: hashA,
        authorizedAt: '2026-12-19T00:00:00.000Z',
      };
      const stored = {
        ...base,
        localResourceIds: [localId, 'custom:app/other'],
        uninstalledLocalResourceIds: ['custom:app/other'],
        localContentHashes: { [localId]: hashB, 'custom:app/other': hashA },
        localResourceRoles: {
          [localId]: 'primary' as const,
          'custom:app/other': 'dependency' as const,
        },
        sharedByName: 'D\u2019Arcy',
        ownerName: 'https://bad.example/owner',
        teamName: 'O\u2019Brien Team',
      };
      class InheritedReceipt {
        get family(): string {
          return 'skills';
        }
      }
      expect(narrowSkillReceipt(stored).family).toBe('skills');
      expect([
        refuse(() => narrowSkillReceipt({ ...stored, family: 'plugins' })),
        refuse(() => narrowSkillReceipt(new InheritedReceipt())),
      ]).toEqual(['denied', 'denied']);

      type PrepReply = Extract<
        SkillHostReply,
        { ok: true; method: 'prepareSkillUninstall' }
      >;
      const wrapPrep = (
        receipt: NonNullable<PrepReply['result']>['receipt'],
      ): PrepReply => ({
        parentId: 1,
        requestId: 2,
        method: 'prepareSkillUninstall',
        ok: true,
        result: { accountId: 'acct-1', receipt },
      });
      expect(refuse(() => parseWireReply(wrapPrep(stored)))).toBe('invalid');

      const projected = projectUninstallReceipt(stored, localId);
      expect(projected).toEqual({
        ...base,
        localResourceIds: [localId],
        localContentHashes: { [localId]: hashB },
        localResourceRoles: { [localId]: 'primary' },
      });
      expect(SkillHostReplySchema.safeParse(wrapPrep(projected)).success).toBe(
        true,
      );

      const personalCtx = { kind: 'personal' as const };
      const personal = projectUninstallReceipt(
        { ...base, ownerContext: personalCtx, shareScope: 'private' },
        localId,
      );
      expect(personal.ownerContext).not.toBe(personalCtx);
      expect([
        personal.localContentHashes,
        personal.localResourceRoles,
      ]).toEqual([undefined, undefined]);

      const upperOrg = {
        kind: 'organization' as const,
        organizationId: orgId.toUpperCase(),
      };
      const badInputs = [
        [{ ...stored, family: 'plugins' }, localId],
        [{ ...stored, ownerContext: upperOrg }, localId],
        [stored, '../escape'],
        [stored, 'C:/evil'],
        [stored, 'toString'],
        [{ ...stored, hash: 'short' }, localId],
        [{ ...stored, shareScope: 'private' as const }, localId],
      ] as const;
      expect(
        badInputs.map(([rec, id]) =>
          refuse(() => projectUninstallReceipt(rec, id)),
        ),
      ).toEqual(['denied', ...Array<string>(6).fill('invalid')]);

      const okSnap: SkillHostReply = {
        parentId: 1,
        requestId: 2,
        method: 'skillContextSnapshot',
        ok: true,
        result: [1, 2, orgCtx],
      };
      expect(parseWireReply(okSnap)).toEqual(okSnap);
      expect(
        ['NOT-UUID', orgId.toUpperCase()].map((badOrgId) =>
          refuse(() =>
            parseWireReply({
              ...okSnap,
              result: [
                1,
                2,
                { kind: 'organization', organizationId: badOrgId },
              ],
            }),
          ),
        ),
      ).toEqual(['invalid', 'invalid']);
    });

    test('validates snapshot tuples with own-property checks and classifies refusals', async () => {
      const { classifyError } =
        await import('@canopy/protocol/app-errors/classification');
      const { SkillRemoveAdmissionChangedError } =
        await import('../skill-remove-admissions');
      const {
        ResponderRefusedError,
        classifySkillHostErrorReason,
        isSnapshotTuple,
      } = await import('../skill-host-responder-protocol');

      const p = { kind: 'personal' };
      expect([
        isSnapshotTuple([0, 0, p]),
        isSnapshotTuple([1, 2, Object.freeze({ ...orgCtx })]),
        isSnapshotTuple([1, 2, Object.assign(Object.create(null), p)]),
      ]).toEqual([true, true, true]);

      const hidden = Object.defineProperty({ ...p }, 'x', {
        value: 1,
        enumerable: false,
      });
      const getter = Object.defineProperty({}, 'kind', {
        enumerable: true,
        get: (): string => 'personal',
      });
      const sparse: unknown[] = [1, 2];
      sparse.length = 3;
      const gArr = [1, 2, p];
      Object.defineProperty(gArr, '0', { enumerable: true, get: () => 1 });
      class SubArr extends Array {}
      const badCtxs: readonly unknown[] = [
        null,
        [],
        Object.create(p),
        Object.assign(Object.create({ a: 1 }), p),
        hidden,
        getter,
        { ...p, extra: true },
        { kind: 'organization' },
        { kind: 'organization', organizationId: 42 },
        { ...orgCtx, extra: 1 },
      ];
      const badTuples: unknown[] = [
        null,
        'tuple',
        [1, 2],
        [1, 2, p, 3],
        sparse,
        gArr,
        SubArr.from([1, 2, p]),
        Object.assign([1, 2, p], { x: 1 }),
        [0, 1.5, p],
        ...[-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
          (n) => [n, 0, p],
        ),
        ...badCtxs.map((c): readonly unknown[] => [1, 2, c]),
      ];
      expect(badTuples.every((t) => !isSnapshotTuple(t))).toBe(true);

      const abortErr = Object.assign(new Error('aborted'), {
        name: 'AbortError',
      });
      const stateChanged = classifyError(
        new Error('rev'),
        'external.state_changed',
      );
      const byReason: Record<
        string,
        ReadonlyArray<readonly [unknown, boolean]>
      > = {
        denied: [
          [new ResponderRefusedError('denied'), true],
          [new Error('Skill unavailable (access-removed)'), false],
        ],
        invalid: [[new ResponderRefusedError('invalid'), false]],
        changed: [
          [new SkillRemoveAdmissionChangedError(), true],
          [stateChanged, true],
          [new Error('outer', { cause: stateChanged }), false],
          [new Error('Skill unavailable (context-mismatch)'), false],
        ],
        expired: [
          [new Error('any'), true],
          ['raw', true],
          [abortErr, false],
          [new Error("Couldn't check the skill in time. Try again."), false],
        ],
        failed: [
          [classifyError(new Error('net'), 'external.offline'), false],
          [new Error('boom'), false],
          [null, false],
        ],
      };
      for (const [expected, pairs] of Object.entries(byReason)) {
        expect(
          pairs.map(([err, exp]) => classifySkillHostErrorReason(err, exp)),
        ).toEqual(pairs.map(() => expected));
      }
    });
  });

  describe('skill host context responder (S2c)', () => {
    test(
      'binds parentId, closes TOCTOU, serves 10 methods',
      verifyS2cResponder,
    );
  });

  describe('skill host protocol projection and proxy refusal (S3a-1a)', () => {
    test(
      'projects wire-safe skill receipts and refuses hostile descriptors or proxies',
      verifyS3a1aProtocol,
    );
  });

  describe('package-materializer-fs confinement and identity rollback (S4b)', () => {
    test('enforces ancestor symlink confinement, identity rollback, and store folder removal (S4/M4, S-minor)', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-mat-fs-'));
      const out = mkdtempSync(join(tmpdir(), 'pkg-mat-out-'));
      const stash = mkdtempSync(join(tmpdir(), 'pkg-mat-stash-'));
      try {
        const fsp = await import('node:fs/promises');
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
          });
          const [fsMod, paths] = await Promise.all([
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs'),
            import('@canopy/core-runtime/node/catalog/skill-store/paths'),
          ]);

          const body = 'a'.repeat(43);
          const got = fsMod.resolvePackageCachePath(`pp:v1:${body}`);
          const pkgs = join(root, 'pipeline-packages', 'v1', 'packages', body);
          expect(got).toBe(resolve(pkgs));
          expect(() => fsMod.resolvePackageCachePath('pp:v1:../bad')).toThrow();
          expect(() => fsMod.assertSafeSkillFolderName('../x', 'n')).toThrow();
          const esc = fsMod.assertNoSymlinkBetween(root, out);
          await expect(esc).rejects.toThrow('escapes');

          const src = paths.getSourceDirectoryName(
            paths.CUSTOM_SOURCE_ID,
            process.platform,
          );
          const skills = paths.getSkillsRootDir();
          const custom = join(skills, src);
          const skillB = Buffer.from('# Dep\n');
          const helpB = Buffer.from('helper-v1\n');
          const mk = fsMod.mkdirConfined;
          const wr = fsMod.writeRegularFileWithIdentity;
          const rmS = fsMod.removeMaterializedSkillFolderInStore;
          type Undo = Parameters<typeof fsMod.rollBackInstall>[0];
          const rb = (u: Partial<Undo>): Promise<boolean> =>
            fsMod.rollBackInstall({
              createdFolders: [],
              createdSubfolders: [],
              writtenFiles: [],
              ...u,
            });

          let lt: 'dir' | 'junction' | null = null;
          for (const k of process.platform === 'win32'
            ? (['dir', 'junction'] as const)
            : (['dir'] as const)) {
            try {
              await fsp.symlink(out, join(root, 'p'), k);
              await fsp.unlink(join(root, 'p'));
              lt = k;
              break;
            } catch (err) {
              if (process.platform !== 'win32') throw err;
            }
          }
          if (lt !== null) {
            await fsp.symlink(out, skills, lt);
            await expect(mk(root, custom)).rejects.toThrow('symbolic link');
            await expect(mk(root, join(custom, 'dep'), true)).rejects.toThrow(
              'symbolic link',
            );
            expect(readdirSync(out)).toEqual([]);
            await fsp.unlink(skills);
            await mk(root, custom);
            const dep = join(custom, 'dep');
            const [made] = await mk(root, dep, true);
            const w = await wr(join(dep, 'SKILL.md'), skillB, 0o600, true);
            const rec = {
              ...made,
              files: new Map([['SKILL.md', w]]),
              subfolders: new Map(),
            };
            const outDep = join(out, src, 'dep');
            mkdirSync(join(out, src), { recursive: true });
            await fsp.rename(dep, outDep);
            rmSync(skills, { recursive: true, force: true });
            await fsp.symlink(out, skills, lt);
            const sf = [{ path: 'SKILL.md', sha256: w.sha256 }];
            await expect(rmS('dep', sf)).rejects.toThrow('symbolic link');
            expect(await rb({ createdFolders: [rec] })).toBe(false);
            expect(readFileSync(join(outDep, 'SKILL.md'), 'utf8')).toBe(
              '# Dep\n',
            );
            await fsp.unlink(skills);
            await mk(root, custom);
            await fsp.symlink(outDep, join(custom, 'linked'), lt);
            expect(await rmS('linked', sf)).toBe('kept');
            rmSync(join(custom, 'linked'));
            if (lt === 'dir') {
              const fl = join(custom, 'f.md');
              await fsp.symlink(join(outDep, 'SKILL.md'), fl);
              expect(await fsMod.readRegularFileWithIdentity(fl)).toBeNull();
              rmSync(fl);
            }
          } else await mk(root, custom);

          const makeDep = async (
            name: string,
          ): Promise<{ dir: string; rec: Undo['createdFolders'][number] }> => {
            const dir = join(custom, name);
            const [made] = await mk(root, dir, true);
            const [sub] = await mk(root, join(dir, 'sub'));
            const f1 = await wr(join(dir, 'SKILL.md'), skillB, 0o600, false);
            const f2 = await wr(join(dir, 'sub', 'h.txt'), helpB, 0o700, false);
            const files = new Map([
              ['SKILL.md', f1],
              ['sub/h.txt', f2],
            ]);
            return {
              dir,
              rec: { ...made, files, subfolders: new Map([['sub', sub]]) },
            };
          };
          const { rec: fA } = await makeDep('dep-clean');
          const prim = join(custom, 'primary');
          mkdirSync(prim, { recursive: true });
          const pSubs = await mk(root, join(prim, 'sub'));
          const pF = await wr(join(prim, 'sub', 'h.txt'), helpB, 0o700, true);
          expect(
            await rb({
              createdFolders: [fA],
              createdSubfolders: pSubs,
              writtenFiles: [pF],
            }),
          ).toBe(true);
          expect(readdirSync(custom)).toEqual(['primary']);
          expect(readdirSync(prim)).toEqual([]);

          const { dir: depB, rec: fB } = await makeDep('dep-replaced');
          await fsp.rename(depB, join(stash, 'dep-old'));
          mkdirSync(join(depB, 'sub'), { recursive: true });
          writeFileSync(join(depB, 'SKILL.md'), skillB);
          writeFileSync(join(depB, 'sub', 'h.txt'), helpB);
          expect(await rb({ createdFolders: [fB] })).toBe(false);

          const { dir: depC, rec: fC } = await makeDep('dep-recycled');
          const h = fC.files.get('sub/h.txt');
          expect(h).toBeDefined();
          if (h) {
            const stale = {
              ...h,
              birthtimeNs: h.birthtimeNs - 1n,
              ctimeNs: (h.ctimeNs ?? 1n) - 1n,
            };
            expect(await rb({ writtenFiles: [stale] })).toBe(false);
            const sm = new Map([...fC.files, ['sub/h.txt', stale]]);
            const rC = { ...fC, files: sm };
            expect(await rb({ createdFolders: [rC] })).toBe(false);
          }
          expect(readFileSync(join(depC, 'sub', 'h.txt'), 'utf8')).toBe(
            'helper-v1\n',
          );
          const fls = [...fB.files.entries()].map(([p, w]) => ({
            path: p,
            sha256: w.sha256,
          }));
          let commits = 0;
          const bc = (): void => {
            commits += 1;
          };
          expect(await rmS('missing', fls)).toBe('missing');
          await expect(rmS('../bad', fls)).rejects.toThrow('Invalid skillName');
          const ac = new AbortController();
          ac.abort();
          await expect(
            rmS('dep-replaced', fls, { signal: ac.signal, beforeCommit: bc }),
          ).rejects.toThrow();
          mkdirSync(join(depB, 'user-empty'));
          const opt = { beforeCommit: bc };
          expect(await rmS('dep-replaced', fls, opt)).toBe('kept');
          expect(commits).toBe(0);
          rmSync(join(depB, 'user-empty'), { recursive: true });
          expect(await rmS('dep-replaced', fls, opt)).toBe('removed');
          expect(commits).toBe(1);
        });
      } finally {
        for (const d of [root, out, stash])
          rmSync(d, { recursive: true, force: true });
      }
    });
  });

  describe('package materializer identity rollback and bounded kept files (S4b, NEW-SEC-1)', () => {
    test('flags trimmed kept files and never rolls back an identical-bytes replacement', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-mat-int-'));
      const stash = mkdtempSync(join(tmpdir(), 'pkg-mat-int-stash-'));
      try {
        const fsp = await import('node:fs/promises');
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
          });
          const [mat, fsMod, paths] = await Promise.all([
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer'),
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs'),
            import('@canopy/core-runtime/node/catalog/skill-store/paths'),
          ]);
          const { createHash } = await import('node:crypto');
          const sha = (b: Buffer): string =>
            createHash('sha256').update(b).digest('hex');
          const digest = `pp:v1:${'b'.repeat(43)}`;
          const cache = fsMod.resolvePackageCachePath(digest);
          const skillB = Buffer.from('# Dep\n');
          const seed = (
            rid: string,
            name: string,
            files: ReadonlyArray<readonly [string, Buffer]>,
          ): {
            id: string;
            kind: 'standalone_skill';
            displayName: string;
            tree: {
              provider: 'claude';
              rootName: string;
              entries: Array<{
                path: string;
                sha256: string;
                mode: 'regular';
              }>;
            };
          } => {
            const tr = join(cache, 'materialized', rid, 'claude', name);
            mkdirSync(tr, { recursive: true });
            for (const [p, b] of files) writeFileSync(join(tr, p), b);
            return {
              id: rid,
              kind: 'standalone_skill',
              displayName: name,
              tree: {
                provider: 'claude',
                rootName: name,
                entries: files.map(([p, b]) => ({
                  path: p,
                  sha256: sha(b),
                  mode: 'regular',
                })),
              },
            };
          };
          const base = {
            packageDigest: digest,
            pipelineContentHash: 'c'.repeat(64),
            primarySkill: null,
            requireNoPendingUninstall: false,
            verifyStoredContext: false,
          };

          const many: Array<readonly [string, Buffer]> = [['SKILL.md', skillB]];
          for (let i = 0; i < 501; i += 1)
            many.push([`f${i}.txt`, Buffer.from(`pkg ${i}\n`)]);
          const reusedRes = seed('res-kept', 'kept', many);
          const keptDir = paths.getSkillDir(paths.CUSTOM_SOURCE_ID, 'kept');
          mkdirSync(keptDir, { recursive: true });
          writeFileSync(join(keptDir, 'SKILL.md'), skillB);
          for (let i = 0; i < 501; i += 1)
            writeFileSync(join(keptDir, `f${i}.txt`), `local ${i}\n`);
          const kept = await mat.materializeSkillPackageUnlocked({
            ...base,
            resources: [reusedRes],
            reusableIds: [`${paths.CUSTOM_SOURCE_ID}/kept`],
          });
          expect(kept.keptLocalFiles.length).toBeLessThan(501);
          expect(kept.keptLocalFilesTruncated).toBe(true);
          expect(readFileSync(join(keptDir, 'f0.txt'), 'utf8')).toBe(
            'local 0\n',
          );

          const fresh = seed('res-fresh', 'fresh', [
            ['SKILL.md', skillB],
            ['h.txt', Buffer.from('helper\n')],
          ]);
          const made = await mat.materializeSkillPackageUnlocked({
            ...base,
            resources: [fresh],
            reusableIds: null,
          });
          expect(made.keptLocalFilesTruncated).toBe(false);
          expect(made.rollbackToken).not.toBeNull();
          const dir = paths.getSkillDir(paths.CUSTOM_SOURCE_ID, 'fresh');
          await fsp.rename(dir, join(stash, 'fresh-old'));
          mkdirSync(dir);
          writeFileSync(join(dir, 'SKILL.md'), skillB);
          writeFileSync(join(dir, 'h.txt'), 'helper\n');
          const rolled = await mat.rollbackMaterializedSkillPackageUnlocked(
            made.rollbackToken ?? '',
          );
          expect(rolled.rolledBack).toBe(false);
          expect(readFileSync(join(dir, 'h.txt'), 'utf8')).toBe('helper\n');

          rmSync(dir, { recursive: true, force: true });
          const again = await mat.materializeSkillPackageUnlocked({
            ...base,
            resources: [fresh],
            reusableIds: null,
          });
          expect(
            (
              await mat.rollbackMaterializedSkillPackageUnlocked(
                again.rollbackToken ?? '',
              )
            ).rolledBack,
          ).toBe(true);
          expect(readdirSync(dirname(dir)).includes('fresh')).toBe(false);
        });
      } finally {
        for (const d of [root, stash])
          rmSync(d, { recursive: true, force: true });
      }
    });
  });

  describe('fix round 6 (CAN-9911)', () => {
    test("(a) a late uninstall callback keyed to another remove never binds this remove's admission", async () => {
      const adm = await import('../skill-remove-admissions');
      const { handleSkillHostContextRequest } =
        await import('../skill-host-responder-context');
      const localId = 'github:o/r/twice';
      const prepare = (
        parentId: number,
        admission: string | undefined,
      ): Promise<string> =>
        handleSkillHostContextRequest(
          {
            parentId,
            requestId: 1,
            deadlineAtMs: 9e15,
            method: 'prepareSkillUninstall',
            params: { localId, ...(admission !== undefined && { admission }) },
          },
          new AbortController().signal,
          () => false,
          {
            installContext: {
              prepareSkillUninstall: () => Promise.resolve(null),
            },
          },
        ).then(
          (reply) => (reply?.ok === true ? 'ok' : 'refused'),
          (error: unknown) => (error instanceof Error ? error.name : 'other'),
        );
      const outcomes = await adm.runWithSkillRemoveAdmission(
        localId,
        { requestKey: 'remove-2' },
        async () => [
          await prepare(7, 'remove-1'),
          await prepare(7, undefined),
          await prepare(8, 'remove-2'),
        ],
      );
      expect(outcomes).toEqual([
        'SkillRemoveAdmissionChangedError',
        'SkillRemoveAdmissionChangedError',
        'ok',
      ]);
    });

    test('(b) a publish gate keeps a share conflict and a hosted outage as distinct refusals', async () => {
      const gates = await import('../skill-package-publish-gates');
      const { createSkillHostResponder } =
        await import('../skill-host-responder');
      const responder = createSkillHostResponder();
      const reasons: unknown[] = [];
      for (const reason of ['changed', 'unavailable'] as const) {
        const gate = gates.openPackagePublishGate(() =>
          Promise.reject(
            new gates.PackagePublishRefusedError(reason, new Error(reason)),
          ),
        );
        await responder.handle(
          {
            parentId: 4,
            requestId: reasons.length + 1,
            deadlineAtMs: Date.now() + 60_000,
            method: 'approvePackagePublish',
            params: { gateId: gate.gateId, folders: [] },
          },
          (reply) => {
            reasons.push(reply.ok ? 'ok' : reply.reason);
            return Promise.resolve();
          },
        );
        gate.close();
      }
      responder.stop();
      expect(reasons).toEqual(['changed', 'unavailable']);
    });

    test('(c) two resources with one root and the same planned SKILL.md share one name, and a pinned collection update maps cleanly', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-same-root-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
          });
          const [mat, fsMod] = await Promise.all([
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer'),
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs'),
          ]);
          const { createHash } = await import('node:crypto');
          const sha = (b: Buffer): string =>
            createHash('sha256').update(b).digest('hex');
          const digest = `pp:v1:${'s'.repeat(43)}`;
          const cache = fsMod.resolvePackageCachePath(digest);
          const md = Buffer.from('# Same\n');
          const resources = ['same-a', 'same-b'].map((rid) => {
            const tr = join(cache, 'materialized', rid, 'claude', 'same');
            mkdirSync(tr, { recursive: true });
            writeFileSync(join(tr, 'SKILL.md'), md);
            return {
              id: rid,
              kind: 'standalone_skill' as const,
              displayName: 'same',
              tree: {
                provider: 'claude' as const,
                rootName: 'same',
                entries: [
                  {
                    path: 'SKILL.md',
                    sha256: sha(md),
                    mode: 'regular' as const,
                  },
                ],
              },
            };
          });
          const made = await mat.materializeSkillPackageUnlocked({
            packageDigest: digest,
            pipelineContentHash: 'c'.repeat(64),
            resources,
            primarySkill: null,
            reusableIds: null,
            requireNoPendingUninstall: false,
            verifyStoredContext: false,
            beforePublish: () => Promise.resolve(),
          });
          const pinned = new Set(
            resources
              .filter((r) =>
                r.tree.entries.some(
                  (e) => e.path === 'SKILL.md' && e.sha256 === sha(md),
                ),
              )
              .map((r) => r.id),
          );
          const names = new Set(
            made.installedSkills
              .filter((skill) => pinned.has(skill.resourceId))
              .map((skill) => skill.localName),
          );
          expect([...names]).toEqual(['same']);
          expect(made.reservedFolders.map((f) => f.created)).toEqual([
            true,
            false,
          ]);
          expect(
            (
              await mat.rollbackMaterializedSkillPackageUnlocked(
                made.rollbackToken ?? '',
              )
            ).rolledBack,
          ).toBe(true);
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('package publish gate (CAN-9911 fix round 5)', () => {
    test('#1-#3: receipts and the share recheck run before any file is copied; a refusal or passed deadline rolls the reservation back', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-gate-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
          });
          const [mat, fsMod, paths] = await Promise.all([
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer'),
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs'),
            import('@canopy/core-runtime/node/catalog/skill-store/paths'),
          ]);
          const { createHash } = await import('node:crypto');
          const digest = `pp:v1:${'g'.repeat(43)}`;
          const cache = fsMod.resolvePackageCachePath(digest);
          const body = Buffer.from('---\nname: gated\n---\n# Gated\n');
          const tree = join(cache, 'materialized', 'res-g', 'claude', 'gated');
          mkdirSync(tree, { recursive: true });
          writeFileSync(join(tree, 'SKILL.md'), body);
          const resource = {
            id: 'res-g',
            kind: 'standalone_skill' as const,
            displayName: 'gated',
            tree: {
              provider: 'claude' as const,
              rootName: 'gated',
              entries: [
                {
                  path: 'SKILL.md',
                  sha256: createHash('sha256').update(body).digest('hex'),
                  mode: 'regular' as const,
                },
              ],
            },
          };
          const input = {
            packageDigest: digest,
            pipelineContentHash: 'c'.repeat(64),
            resources: [resource],
            primarySkill: null,
            reusableIds: null,
            requireNoPendingUninstall: false,
            verifyStoredContext: false,
          };
          const dir = paths.getSkillDir(paths.CUSTOM_SOURCE_ID, 'gated');
          const seen: string[][] = [];
          const ok = await mat.materializeSkillPackageUnlocked({
            ...input,
            beforePublish: (folders) => {
              seen.push(readdirSync(dir));
              expect(folders).toEqual([
                { resourceId: 'res-g', localName: 'gated', created: true },
              ]);
              return Promise.resolve();
            },
          });
          expect(seen).toEqual([[]]);
          expect(readFileSync(join(dir, 'SKILL.md'))).toEqual(body);
          await mat.rollbackMaterializedSkillPackageUnlocked(
            ok.rollbackToken ?? '',
          );
          expect(readdirSync(dirname(dir)).includes('gated')).toBe(false);

          await expect(
            mat.materializeSkillPackageUnlocked({
              ...input,
              beforePublish: () => Promise.reject(new Error('share revoked')),
            }),
          ).rejects.toThrow('share revoked');
          expect(readdirSync(dirname(dir)).includes('gated')).toBe(false);

          await expect(
            mat.materializeSkillPackageUnlocked({
              ...input,
              beforePublish: () => Promise.resolve(),
              checkLive: () => {
                throw new Error('deadline passed');
              },
            }),
          ).rejects.toThrow('deadline passed');
          expect(readdirSync(dirname(dir)).includes('gated')).toBe(false);

          const extra = Buffer.from('more\n');
          writeFileSync(join(tree, 'z.txt'), extra);
          let checks = 0;
          await expect(
            mat.materializeSkillPackageUnlocked({
              ...input,
              resources: [
                {
                  ...resource,
                  tree: {
                    ...resource.tree,
                    entries: [
                      ...resource.tree.entries,
                      {
                        path: 'z.txt',
                        sha256: createHash('sha256')
                          .update(extra)
                          .digest('hex'),
                        mode: 'regular' as const,
                      },
                    ],
                  },
                },
              ],
              beforePublish: () => Promise.resolve(),
              checkLive: () => {
                checks += 1;
                if (checks === 4) throw new Error('deadline passed mid-tree');
              },
            }),
          ).rejects.toThrow('deadline passed mid-tree');
          expect(readdirSync(dirname(dir)).includes('gated')).toBe(false);
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('#4: two resources with one root name, the second adding a subfolder, roll back completely', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-twin-'));
      try {
        await jest.isolateModulesAsync(async () => {
          const host =
            await import('@canopy/core-runtime/node/catalog/skill-store/host');
          host.configureSkillStoreHost({
            dataDir: () => root,
            platform: () => process.platform,
          });
          const [mat, fsMod, paths] = await Promise.all([
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer'),
            import('@canopy/core-runtime/node/catalog/skill-store/package-materializer-fs'),
            import('@canopy/core-runtime/node/catalog/skill-store/paths'),
          ]);
          const { createHash } = await import('node:crypto');
          const sha = (b: Buffer): string =>
            createHash('sha256').update(b).digest('hex');
          const digest = `pp:v1:${'t'.repeat(43)}`;
          const cache = fsMod.resolvePackageCachePath(digest);
          const md = Buffer.from('# Twin\n');
          const extra = Buffer.from('extra\n');
          const seed = (
            rid: string,
            files: ReadonlyArray<readonly [string, Buffer]>,
          ): {
            id: string;
            kind: 'standalone_skill';
            displayName: string;
            tree: {
              provider: 'claude';
              rootName: string;
              entries: Array<{ path: string; sha256: string; mode: 'regular' }>;
            };
          } => {
            const tr = join(cache, 'materialized', rid, 'claude', 'twin');
            for (const [p, b] of files) {
              mkdirSync(dirname(join(tr, p)), { recursive: true });
              writeFileSync(join(tr, p), b);
            }
            return {
              id: rid,
              kind: 'standalone_skill',
              displayName: 'twin',
              tree: {
                provider: 'claude',
                rootName: 'twin',
                entries: files.map(([p, b]) => ({
                  path: p,
                  sha256: sha(b),
                  mode: 'regular',
                })),
              },
            };
          };
          const made = await mat.materializeSkillPackageUnlocked({
            packageDigest: digest,
            pipelineContentHash: 'c'.repeat(64),
            resources: [
              seed('twin-a', [['SKILL.md', md]]),
              seed('twin-b', [
                ['SKILL.md', md],
                ['sub/x.txt', extra],
              ]),
            ],
            primarySkill: null,
            reusableIds: null,
            requireNoPendingUninstall: false,
            verifyStoredContext: false,
          });
          const rolled = await mat.rollbackMaterializedSkillPackageUnlocked(
            made.rollbackToken ?? '',
          );
          expect(rolled.rolledBack).toBe(true);
          const custom = dirname(
            paths.getSkillDir(paths.CUSTOM_SOURCE_ID, 'twin'),
          );
          expect(
            readdirSync(custom).filter((n) => n.startsWith('twin')),
          ).toEqual([]);
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('#5: a receipt whose reply ack was lost is reconciled with the store, and undone at most once', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pkg-ack-'));
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../lib/paths', () => ({
            ...jest.requireActual<object>('../../lib/paths'),
            getDataDir: (): string => root,
          }));
          const undo = jest.fn(() => Promise.resolve());
          jest.doMock('../skill-install-context', () => ({
            ...jest.requireActual<object>('../skill-install-context'),
            recordSharedSkillInstall: (): Promise<() => Promise<void>> =>
              Promise.resolve(undo),
          }));
          try {
            const { createSkillHostResponder } =
              await import('../skill-host-responder');
            const { getSkillDir } = await import('../paths');
            const mutations = await import('../skill-mutations');
            const raw = '---\nname: Acked\ndescription: A\n---\nBody\n';
            const responder = createSkillHostResponder({
              screenSkillText: () => Promise.resolve(),
              getSharedSkill: (skillId) =>
                Promise.resolve({
                  id: skillId,
                  name: 'Acked',
                  description: 'A',
                  rawSkill: raw,
                  contentHash: 'a'.repeat(64),
                  shareScope: 'team',
                  createdAt: '2026-12-19T00:00:00.000Z',
                } as never),
            });
            const deadlineAtMs = Date.now() + 60_000;
            const read = { parentId: 3, requestId: 1, deadlineAtMs };
            await responder.handle(
              {
                ...read,
                method: 'getSharedSkill',
                params: { skillId: 'remote-1' },
              } as never,
              () => Promise.resolve(),
            );
            const record = (
              requestId: number,
              localId: string,
            ): Promise<void> =>
              responder.handle(
                {
                  parentId: 3,
                  requestId,
                  deadlineAtMs,
                  method: 'recordSharedSkillInstall',
                  params: { readId: 1, remoteId: 'remote-1', localId },
                } as never,
                () => Promise.reject(new Error('ack lost')),
              );
            const dir = getSkillDir('custom:app', 'acked');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'SKILL.md'), raw);
            await record(2, 'custom:app/acked');
            await mutations.runSkillMutation(() => Promise.resolve());
            expect(undo).not.toHaveBeenCalled();
            await record(3, 'custom:app/missing');
            await mutations.runSkillMutation(() => Promise.resolve());
            expect(undo).toHaveBeenCalledTimes(1);
            await responder.handle(
              {
                parentId: 3,
                requestId: 4,
                deadlineAtMs,
                method: 'undoSharedSkillInstall',
                params: { recordId: 3 },
              } as never,
              () => Promise.resolve(),
            );
            expect(undo).toHaveBeenCalledTimes(1);
            responder.stop();
          } finally {
            jest.dontMock('../../lib/paths');
            jest.dontMock('../skill-install-context');
          }
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('skill host origin-copy responder (S3a)', () => {
    test(
      'guards prototypes/maps and serves the 5 origin-copy methods',
      verifyS3a1Origin,
    );
    test(
      'I1: sign-out, account change, or unreadable credentials never produce a null plan',
      verifyS3aOriginSignOutRace,
    );
    test(
      'I2: rechecks expiry and abort after plan validation, right before durable write',
      verifyS3aOriginWriteDeadline,
    );
    test(
      'I3: store-backed undo restores removed-alias metadata and preserves host attribution',
      verifyS3aOriginUndoAttribution,
    );
    test(
      'I4: serializes apply and undo per receipt binding without blocking other bindings',
      verifyS3aOriginSerialize,
    );
    test(
      'S3a-2: serves fetchRiskAssessment and reportInstallFailure with wire-safe projection',
      verifyS3aRiskAndFailure,
    );
    test(
      'CAN-9908: answers an older daemon only with failure codes it can read',
      verifyOlderDaemonFailureReply,
    );
  });
}

async function verifyS2cResponder(): Promise<void> {
  const cls = await import('@canopy/protocol/app-errors/classification');
  const core = await import('@canopy/protocol/canopy-core');
  const adm = await import('../skill-remove-admissions');
  const proto = await import('../skill-host-responder-protocol');
  const ctx = await import('../skill-host-responder-context');
  const admit = adm.runWithSkillRemoveAdmission;
  type H = typeof ctx.handleSkillHostContextRequest;
  type Req = Parameters<H>[0];
  type Deps = NonNullable<Parameters<H>[3]>;
  type Gate = { p: Promise<void>; ok: () => void };
  const res = <T>(v: T): Promise<T> => Promise.resolve(v);
  const gate = (): Gate => {
    let ok!: () => void;
    return { p: new Promise<void>((r) => (ok = r)), ok };
  };
  const hold = (s: Gate, g: Gate) => async (): Promise<void> => {
    s.ok();
    await g.p;
  };
  const wait = (ready: Promise<void>, op: Promise<unknown>): Promise<void> =>
    Promise.race([ready, op.then(() => undefined)]);
  type Org = { kind: 'organization'; organizationId: string };
  type H0 = { parentId: number; requestId: number; deadlineAtMs: number };
  const org = (n: string): Org => ({
    kind: 'organization',
    organizationId: `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`,
  });
  const [orgA, orgB, id] = [org('1'), org('2'), 'custom:app/t'];
  const [hashA, pId] = ['a'.repeat(64), { localId: id }];
  const h = (p: number): H0 => ({
    parentId: p,
    requestId: 1,
    deadlineAtMs: 9e15,
  });
  const ic = (d: Deps['installContext']): Deps => ({ installContext: d });
  const ask = (
    r: Req,
    d: Deps = {},
    exp: () => boolean = (): boolean => false,
    sig = new AbortController().signal,
  ): Promise<SkillHostReply | undefined> =>
    ctx.handleSkillHostContextRequest(r, sig, exp, d);
  const why = (p: Promise<unknown>): Promise<unknown> =>
    p.catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  const rCtx = (p: number, c?: typeof orgA): Req => ({
    ...h(p),
    method: 'assertStoredSkillContext',
    params: c ? { localId: id, context: c } : pId,
  });
  const rPrep = (p: number, c?: typeof orgA): Req => ({
    ...h(p),
    method: 'prepareSkillUninstall',
    params: c ? { localId: id, context: c } : pId,
  });
  const rec = {
    family: 'skills' as const,
    remoteId: 'r1',
    ownerContext: orgA,
    shareScope: 'organization' as const,
    hash: hashA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [id, 'custom:app/other'],
    localContentHashes: { [id]: hashA, 'custom:app/other': 'b'.repeat(64) },
    sharedByName: 'D\u2019Arcy',
  };
  expect(await why(ask(rPrep(9)))).toBe('changed');
  const log: string[] = [];
  const [g, s] = [gate(), gate()];
  let [rev, p]: [number, Promise<unknown>] = [1, res(0)];
  const val = (): Promise<void> => {
    log.push(`v@${rev}`);
    const err = cls.classifyError(new Error('ch'), 'external.state_changed');
    return rev > 1 ? Promise.reject(err) : res(undefined);
  };
  try {
    await admit(id, { context: orgA, validateCurrent: val }, async () => {
      const seen: string[] = [];
      const upd = ic({
        assertStoredSkillContext: (_i, _p, _e, c) =>
          res(void seen.push(c?.kind ?? 'live')),
      });
      expect(await ask(rCtx(20), upd)).toMatchObject({ ok: true });
      const prepDeps = ic({
        prepareSkillUninstall: (_i, c) => {
          log.push(`prep:${c?.kind ?? 'none'}`);
          return res({ accountId: 'a1', receipt: rec });
        },
      });
      const prep = await ask(rPrep(10), prepDeps);
      expect(core.SkillHostReplySchema.safeParse(prep).success).toBe(true);
      expect(prep).toMatchObject({
        ok: true,
        result: { accountId: 'a1', receipt: { localResourceIds: [id] } },
      });
      expect(JSON.stringify(prep)).not.toContain('Arcy');
      const blk = [rPrep(20), rCtx(10, orgB), rPrep(10, orgB)];
      const bOut = await Promise.all(blk.map((r) => why(ask(r))));
      expect(bOut.join()).toBe('changed,changed,changed');
      expect(await ask(rCtx(20), upd)).toMatchObject({ ok: true });
      expect(seen).toEqual(['live', 'live']);
      const holdCtx = ic({
        assertStoredSkillContext: async (_i, _p, _e, c) => {
          log.push(`s:${c?.kind ?? 'none'}`);
          await hold(s, g)();
        },
      });
      p = why(ask(rCtx(10), holdCtx));
      await wait(s.p, p);
      rev = 2;
      g.ok();
      expect(await p).toBe('changed');
      expect(log.join()).toBe('prep:organization,v@1,s:organization,v@2');
    });
  } finally {
    g.ok();
    await p;
  }
  await admit(id, { parentId: 25 }, async () => {
    const lr = [rPrep(25, orgA), rCtx(25, orgA)].map((r) => why(ask(r)));
    expect(await Promise.all(lr)).toEqual(['changed', 'changed']);
  });
  const ac = new AbortController();
  ac.abort();
  expect(await why(ask(rCtx(10), {}, () => false, ac.signal))).toBe('expired');
  let exp = false;
  const okIc = ic({ assertStoredSkillContext: () => res(undefined) });
  const onExp = (): Promise<void> => res(void (exp = true));
  await admit(id, { parentId: 30, context: orgA, validateCurrent: onExp }, () =>
    why(ask(rCtx(30), okIc, () => exp)).then((r) => expect(r).toBe('expired')),
  );
  const [g1, s1, g2, s2, vG, vS] = Array.from({ length: 6 }, gate);
  let [p1, p2, p3] = [res<unknown>(0), res<unknown>(0), res<unknown>(0)];
  try {
    await admit(id, { parentId: 40, context: orgA }, async () => {
      p1 = why(ask(rCtx(40), ic({ assertStoredSkillContext: hold(s1, g1) })));
      const h2 = (): Promise<null> => hold(s2, g2)().then(() => null);
      p2 = why(ask(rPrep(40), ic({ prepareSkillUninstall: h2 })));
      await Promise.all([wait(s1.p, p1), wait(s2.p, p2)]);
    });
    const vAdm = { parentId: 45, context: orgA, validateCurrent: hold(vS, vG) };
    await admit(id, vAdm, async () => {
      p3 = why(ask(rCtx(45), okIc));
      await wait(vS.p, p3);
      vG.ok();
      await res(undefined);
    });
  } finally {
    for (const k of [g1, g2, vG]) k.ok();
    await Promise.all([p1, p2, p3]);
  }
  const ch = await Promise.all([p1, p2, p3]);
  expect(ch.join()).toBe('changed,changed,changed');
  const calls: unknown[] = [];
  const h50 = h(50);
  const push = (v: unknown): Promise<void> => res(void calls.push(v));
  const snap: [number, number, typeof orgA] = [1, 2, orgA];
  const snapStr = JSON.stringify(snap);
  const rSnap: Req = { ...h50, method: 'skillContextSnapshot', params: {} };
  const all: Deps = {
    lanes: {
      skillResourceContextEnabled: () => true,
      skillContextSnapshot: () => res(snapStr),
      assertSkillContextSnapshot: push,
    },
    installContext: {
      getSharedSkillInstallIds: () => res(new Set([id])),
      recordSkillRemoval: (_b, lid) => push(lid),
      hasSkillInstallReceipt: () => res(true),
    },
    sharedItems: { recordSharedItemLocalUninstallDurably: push },
    cloudCopy: { isInstalledSkillSourceId: () => true },
  };
  const rmP = { binding: { accountId: 'a1', receipt: rec }, localId: id };
  const [snapP, srcP] = [{ snapshot: snap }, { sourceId: 'github:a:b' }];
  const reqs: readonly Req[] = [
    { ...h50, method: 'skillResourceContextEnabled', params: {} },
    rSnap,
    { ...h50, method: 'assertSkillContextSnapshot', params: snapP },
    { ...h50, method: 'getSharedSkillInstallIds', params: { remoteId: 'r1' } },
    { ...h50, method: 'recordSkillRemoval', params: rmP },
    { ...h50, method: 'hasSkillInstallReceipt', params: pId },
    { ...h50, method: 'recordSharedItemLocalUninstallDurably', params: pId },
    { ...h50, method: 'isInstalledSkillSourceId', params: srcP },
  ];
  const out = await Promise.all(reqs.map((r) => ask(r, all)));
  expect(JSON.stringify(out.map((r) => (r?.ok ? r.result : r)))).toBe(
    JSON.stringify([true, snap, {}, { localIds: [id] }, {}, true, {}, true]),
  );
  const u = await ask({ ...h50, method: 'skillOriginSnapshot', params: pId });
  expect(u).toBeUndefined();
  expect(calls).toEqual([snapStr, id, { kind: 'skill', localId: id }]);
  const badOrg = '[1,2,{"kind":"organization","organizationId":"BAD"}]';
  const snapWhy = (fn: () => Promise<string>): Promise<unknown> =>
    why(ask(rSnap, { lanes: { skillContextSnapshot: fn } }));
  const noIds = { ...rec, localResourceIds: [] };
  const badRmP = { binding: { accountId: 'a1', receipt: noIds }, localId: id };
  const plug = { ...rec, family: 'plugins' as const };
  const badRes = { accountId: 'a1', receipt: plug };
  const badPrep = ic({ prepareSkillUninstall: () => res(badRes) });
  const refusals = await Promise.all([
    snapWhy(() => res('{bad')),
    snapWhy(() => res(badOrg)),
    snapWhy(() => Promise.reject(new Error('boom'))),
    why(ask({ ...h50, method: 'recordSkillRemoval', params: badRmP })),
    admit(id, { parentId: 50, context: orgA }, () =>
      why(ask(rPrep(50), badPrep)),
    ),
  ]);
  expect(refusals.join()).toBe('invalid,invalid,failed,invalid,denied');
}

async function verifyS3a1aProtocol(): Promise<void> {
  const proto = await import('../skill-host-responder-protocol');
  const [src, dst, hA] = ['custom:app/a', 'custom:app/b', 'a'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  const orgCtx = { kind: 'organization' as const, organizationId: oId };
  let [gets, traps] = [0, 0];
  const gDesc = {
    enumerable: true,
    get: (): string => ((gets += 1), 'skills'),
  };
  const def = <T extends object>(o: T, k: string, v: unknown, e = true): T =>
    Object.defineProperty(o, k, { enumerable: e, value: v });
  const defGet = <T extends object>(o: T, k: string): T =>
    Object.defineProperty(o, k, gDesc);
  const nullObj = (x: object): object => {
    const o = { ...x };
    Object.setPrototypeOf(o, null);
    return o;
  };
  const trip = (): never => {
    traps += 1;
    throw new Error('proxy-trap');
  };
  const trapAll = <T extends object>(t: T): T =>
    new Proxy(t, {
      get: trip,
      getOwnPropertyDescriptor: trip,
      getPrototypeOf: trip,
      has: trip,
      ownKeys: trip,
    });
  const revocable = <T extends object>(t: T): T => {
    const { proxy, revoke } = Proxy.revocable(t, {});
    revoke();
    return proxy;
  };
  const why = (fn: () => unknown): unknown => {
    try {
      fn();
      return undefined;
    } catch (e) {
      return e instanceof proto.ResponderRefusedError ? e.reason : e;
    }
  };
  const nWhy = (r: unknown): unknown => why(() => proto.narrowSkillReceipt(r));
  const snap = {
    family: 'skills' as const,
    remoteId: 'r1',
    ownerContext: orgCtx,
    shareScope: 'organization' as const,
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [src, dst],
    uninstalledLocalResourceIds: [dst],
    localContentHashes: { [src]: hA },
    localResourceRoles: { [src]: 'primary' as const },
  };
  const mutOrg = { kind: 'organization' as const, organizationId: oId };
  const mutRoles: Record<string, 'primary' | 'dependency'> = {
    [src]: 'primary',
  };
  const full = {
    ...snap,
    ownerContext: mutOrg,
    localResourceIds: [src, dst],
    uninstalledLocalResourceIds: [dst],
    localContentHashes: { [src]: hA },
    localResourceRoles: mutRoles,
    sharedByName: 'D\u2019Arcy',
    ownerName: 'https://a.example/b',
    teamName: undefined,
    sourceKind: 'public-share' as const,
    extra: trapAll({ secret: 'untouched' }),
  };
  const proj = proto.narrowSkillReceipt(full);
  expect(proj).toEqual(snap);
  mutOrg.organizationId = '22222222-2222-4222-8222-abcdef222222';
  full.localResourceIds.push('custom:app/m');
  full.uninstalledLocalResourceIds.push('custom:app/m');
  full.localContentHashes[src] = 'b'.repeat(64);
  mutRoles[src] = 'dependency';
  expect(proj).toEqual(snap);
  const nullProj = proto.narrowSkillReceipt(
    nullObj({
      ...snap,
      ownerContext: nullObj({ kind: 'personal' }),
      shareScope: 'private',
      localResourceIds: Object.freeze([]),
      uninstalledLocalResourceIds: undefined,
      localContentHashes: undefined,
      localResourceRoles: Object.freeze(nullObj({ [src]: 'primary' })),
    }),
  );
  expect(nullProj).toEqual({
    family: 'skills',
    remoteId: 'r1',
    ownerContext: { kind: 'personal' },
    shareScope: 'private',
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [],
    localResourceRoles: { [src]: 'primary' },
  });
  expect('localContentHashes' in nullProj).toBe(false);
  expect('uninstalledLocalResourceIds' in nullProj).toBe(false);

  const sparse: unknown[] = [src];
  sparse.length = 2;
  const sparseExtra: unknown[] = [];
  sparseExtra[1] = src;
  Object.assign(sparseExtra, { x: 1 });
  class SubArr extends Array {}
  const badArrays: readonly unknown[] = [
    null,
    {},
    sparse,
    sparseExtra,
    SubArr.from([src]),
    defGet([src], '0'),
    def([src], '0', src, false),
    Object.assign([src], { x: 1 }),
    Object.assign([src], { [Symbol('s')]: 1 }),
    def([src], '__proto__', {}),
    [123],
    trapAll([src]),
    revocable([src]),
    [trapAll({})],
  ];
  const pk = ['__proto__', 'constructor', 'prototype'];
  expect([...proto.PROTOTYPE_KEYS].sort()).toEqual(pk);
  const pxSnap = trapAll({ ...snap });
  expect([
    proto.isPlainObject(pxSnap),
    proto.ownDataDesc(pxSnap, 'family'),
  ]).toEqual([false, undefined]);
  const sneakyCtx = new Proxy(
    { kind: 'personal' as const },
    {
      get(target, prop, receiver): unknown {
        traps += 1;
        return prop === 'kind'
          ? 'organization'
          : Reflect.get(target, prop, receiver);
      },
    },
  );
  const badDenied: readonly unknown[] = [
    null,
    undefined,
    'skills',
    [],
    Object.create({ family: 'skills' }),
    defGet({ ...snap }, 'family'),
    def({ ...snap }, 'family', 'skills', false),
    { ...snap, family: 'plugins' },
    pxSnap,
    revocable({ ...snap }),
  ];
  const ws = (x: object): object => ({ ...snap, ...x });
  const badInvalid: unknown[] = [
    ...pk.map((k) => def({ ...snap }, k, {})),
    ...pk.map((k) => ws({ ownerContext: def({ ...orgCtx }, k, 1) })),
    ...pk.map((k) => ws({ localContentHashes: def({ [src]: hA }, k, hA) })),
    ...pk.map((k) =>
      ws({ localResourceRoles: def({ [src]: 'primary' }, k, 'primary') }),
    ),
    defGet({ ...snap }, 'extra'),
    defGet({ ...snap }, 'sharedByName'),
    def({ ...snap }, 'hidden', 1, false),
    Object.assign({ ...snap }, { [Symbol('s')]: 1 }),
    ws({ ownerContext: defGet({ ...orgCtx }, 'kind') }),
    ws({ ownerContext: { ...orgCtx, extra: 1 } }),
    ws({ ownerContext: { kind: 'organization', organizationId: 42 } }),
    ws({ ownerContext: trapAll({ ...orgCtx }) }),
    ws({ ownerContext: revocable({ ...orgCtx }) }),
    ws({ ownerContext: sneakyCtx }),
    ...badArrays.map((localResourceIds) => ws({ localResourceIds })),
    ...badArrays.map((uninstalledLocalResourceIds) =>
      ws({ uninstalledLocalResourceIds }),
    ),
    ws({ localContentHashes: null }),
    ws({ localContentHashes: [] }),
    ws({ localContentHashes: defGet({}, src) }),
    ws({ localContentHashes: { [src]: 42 } }),
    ws({ localContentHashes: trapAll({ [src]: hA }) }),
    ws({ localContentHashes: { [src]: trapAll({}) } }),
    ws({ localResourceRoles: null }),
    ws({ localResourceRoles: defGet({}, src) }),
    ws({ localResourceRoles: { [src]: 'other' } }),
    ws({ localResourceRoles: trapAll({ [src]: 'primary' }) }),
    ws({ shareScope: 'public' }),
    ws({ remoteId: 42 }),
    ws({ hash: null }),
    ws({ authorizedAt: 0 }),
  ];
  expect(badDenied.map(nWhy)).toEqual(badDenied.map(() => 'denied'));
  expect(badInvalid.map(nWhy)).toEqual(badInvalid.map(() => 'invalid'));
  expect(
    why(() =>
      proto.projectUninstallReceipt({ ...snap, ownerContext: sneakyCtx }, src),
    ),
  ).toBe('invalid');
  expect([
    proto.isSnapshotTuple(trapAll([1, 2, { kind: 'personal' }])),
    proto.isSnapshotTuple(revocable([1, 2, { kind: 'personal' }])),
    proto.isSnapshotTuple([1, 2, trapAll({ kind: 'personal' })]),
    proto.isSnapshotTuple([1, 2, revocable({ kind: 'personal' })]),
    proto.isSnapshotTuple([1, 2, sneakyCtx]),
  ]).toEqual([false, false, false, false, false]);
  expect([gets, traps]).toEqual([0, 0]);
}

async function verifyS3a1Origin(): Promise<void> {
  const { createHash } = await import('node:crypto');
  const core = await import('@canopy/protocol/canopy-core');
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  type H = typeof orig.handleSkillHostOriginRequest;
  type Req = Parameters<H>[0];
  type Deps = NonNullable<Parameters<H>[3]>;
  const res = <T>(v: T): Promise<T> => Promise.resolve(v);
  const ic = (x: Deps['installContext']): Deps => ({ installContext: x });
  const f = (): boolean => false;
  let gets = 0;
  const g = { enumerable: true, get: (): string => ((gets += 1), 'skills') };
  const d = <T extends object>(o: T, k: string, v: unknown, e = true): T =>
    Object.defineProperty(o, k, { enumerable: e, value: v });
  const dg = <T extends object>(o: T, k: string): T =>
    Object.defineProperty(o, k, g);
  const nObj = (x: object): object => {
    const o = { ...x };
    Object.setPrototypeOf(o, null);
    return o;
  };
  const [src, dst, hA] = ['custom:app/a', 'custom:app/b', 'a'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  type Rec = ReturnType<typeof proto.narrowSkillReceipt>;
  const mkR = (id: string, un?: string[]): Rec => ({
    family: 'skills',
    remoteId: 'r1',
    ownerContext: { kind: 'organization', organizationId: oId },
    shareScope: 'organization',
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [id],
    ...(un ? { uninstalledLocalResourceIds: un } : {}),
    localContentHashes: { [id]: hA },
    localResourceRoles: { [id]: 'primary' },
  });
  const e1 = { sharedByName: 'D\u2019Arcy', ownerName: 'https://a/b' };
  const e2 = { teamName: 'T', sourceKind: 'public-share' as const, extra: 1 };
  const extras = { ...e1, ...e2 };
  const gArr: unknown[] = dg([src], '0');
  const pk = ['__proto__', 'constructor', 'prototype'];
  expect([...orig.PROTOTYPE_KEYS].sort()).toEqual(pk);
  const cyc: Record<string, unknown> = {};
  cyc.self = cyc;
  let deep: Record<string, unknown> = { ok: 1 };
  for (let i = 0; i < 34; i += 1) deep = { n: deep };
  class SubArr extends Array {}
  const okV: unknown[] = [null, undefined, 'x', 1, true, [], ['a', { b: 2 }]];
  okV.push(nObj({ a: 1 }));
  const badV: unknown[] = [JSON.parse('{"__proto__":{"p":1}}'), dg({}, 'x')];
  badV.push({ a: { constructor: 1 } }, { a: { prototype: 1 } }, gArr, f);
  badV.push({ [Symbol('k')]: 1 }, d({}, 'x', 1, false), new Date(), new Map());
  badV.push(Object.create(Array.prototype), SubArr.from([1]), cyc, deep);
  const sparseArr: unknown[] = [src];
  sparseArr.length = 2;
  const sparseExtra: unknown[] = [];
  sparseExtra[1] = src;
  Object.assign(sparseExtra, { x: 1 });
  let traps = 0;
  const trip = (): never => {
    traps += 1;
    throw new Error('proxy-trap');
  };
  const trapAll = <T extends object>(t: T): T =>
    new Proxy(t, {
      get: trip,
      getOwnPropertyDescriptor: trip,
      getPrototypeOf: trip,
      has: trip,
      ownKeys: trip,
    });
  const revocable = <T extends object>(t: T): T => {
    const { proxy, revoke } = Proxy.revocable(t, {});
    revoke();
    return proxy;
  };
  badV.push(
    sparseArr,
    sparseExtra,
    Object.assign([src], { extra: 1 }),
    trapAll({ a: 1 }),
    trapAll([src]),
    revocable({ a: 1 }),
    [trapAll({ a: 1 })],
  );
  expect(okV.some((v) => orig.hasPrototypeKey(v))).toBe(false);
  expect(badV.every((v) => orig.hasPrototypeKey(v))).toBe(true);
  expect(traps).toBe(0);
  const m = new Map<string | undefined, number>([[undefined, 0]]);
  m.set('a', 1).set('b', 2).set('c', 3);
  orig.capMap(m, 5);
  orig.capMap(m, 3);
  expect([...m.keys()]).toEqual(['b', 'c']);
  for (const lim of [0, -1, Number.NaN, Infinity]) {
    const t = new Map([['a', 1]]);
    orig.capMap(t, lim);
    expect(t.size).toBe(0);
  }
  const h = { parentId: 7, requestId: 9, deadlineAtMs: 9e15 };
  const [p0, n0] = [mkR(src), mkR(dst)];
  const wp = { accountId: 'a', destination: dst, receipt: n0, previous: p0 };
  const [eN, eP] = [
    { ...n0, ...extras },
    { ...p0, ...extras },
  ];
  const rp = { ...wp, receipt: eN, previous: eP };
  const okSig = new AbortController().signal;
  const ask = (r: Req, dp: Deps, exp = f, s = okSig): ReturnType<H> =>
    orig.handleSkillHostOriginRequest(r, s, exp, dp);
  const why = (p: Promise<unknown>): Promise<unknown> =>
    p.catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  const raw = JSON.stringify({ accountId: 'a', receipt: rp.previous });
  const sha = createHash('sha256').update(raw).digest('hex');
  const seen: Array<['apply' | 'undo', unknown]> = [];
  const mkD = (w: <T>(v: T) => Promise<T>): Deps =>
    ic({
      planSkillInstallOriginCopy: () => w(rp),
      skillOriginBinding: () => w('ours'),
      skillOriginSnapshot: () => w(raw),
      applySkillInstallOriginCopy: (p) => w(void seen.push(['apply', p])),
      undoSkillInstallOriginCopy: (p) => w(void seen.push(['undo', p])),
    });
  const [pp, sd] = [{ plan: wp }, { source: src, destination: dst }];
  const reqs: readonly Req[] = [
    { ...h, method: 'planSkillInstallOriginCopy', params: sd },
    { ...h, method: 'skillOriginBinding', params: pp },
    { ...h, method: 'skillOriginSnapshot', params: { localId: src } },
    { ...h, method: 'applySkillInstallOriginCopy', params: pp },
    { ...h, method: 'undoSkillInstallOriginCopy', params: pp },
  ];
  const accountStore = await import('../../lib/canopy-cloud-account-store');
  const lanes = await import('../resource-lanes');
  const paths = await import('../../lib/paths');
  const tempDir = mkdtempSync(join(tmpdir(), 's3a-origin-basic-'));
  const dirSpy = jest.spyOn(paths, 'getDataDir').mockReturnValue(tempDir);
  const ctxSpy = jest
    .spyOn(lanes, 'skillResourceContextEnabled')
    .mockReturnValue(true);
  const acctSpy = jest
    .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
    .mockResolvedValue({
      status: 'ok',
      entry: {
        apiKey: 'k',
        capabilities: [],
        account: {
          id: 'a',
          name: 'Account',
          email: 'a@example.test',
          role: 'DEVELOPER',
        },
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    });
  try {
    const out = await Promise.all(reqs.map((r) => ask(r, mkD(res))));
    const ok = out.every((r) => core.SkillHostReplySchema.safeParse(r).success);
    const val = (r?: SkillHostReply): unknown => (r?.ok ? r.result : r);
    expect(out.map(val)).toEqual([wp, 'ours', sha, {}, {}]);
    expect(ok && !JSON.stringify(out[0]).includes('Arcy')).toBe(true);
    expect(/^[a-f0-9]{64}$/.test(sha)).toBe(true);
    expect(seen).toEqual([
      ['apply', wp],
      ['undo', wp],
    ]);
    const pD = (v?: typeof wp | typeof plug): Deps =>
      ic({ planSkillInstallOriginCopy: () => res(v) });
    const o2 = 'custom:app/o';
    const badDst = { ...wp, destination: o2, receipt: mkR(o2) };
    const plug = { ...wp, receipt: { ...n0, family: 'plugins' as const } };
    expect(await ask(reqs[0], pD(undefined))).toMatchObject({ result: null });
    const un: Req = { ...h, method: 'skillContextSnapshot', params: {} };
    expect(await ask(un, mkD(res))).toBeUndefined();
    let touched = 0;
    const noT = mkD(<T>(v: T) => res(void (touched += 1)).then(() => v));
    const mA = 'applySkillInstallOriginCopy' as const;
    const pa = (x: typeof wp): Req => ({
      ...h,
      method: mA,
      params: { plan: x },
    });
    const ref = await Promise.all([
      why(ask(reqs[0], pD(badDst))),
      why(ask(reqs[0], pD(plug))),
      why(ask(pa({ ...wp, receipt: dg({ ...n0 }, 'x') }), noT)),
      why(ask(pa(d({ ...wp }, 'extra', 1)), noT)),
    ]);
    expect(ref.join()).toBe('invalid,denied,invalid,invalid');
    const ac = new AbortController();
    ac.abort();
    const ab = await Promise.all(
      reqs.map((r) => why(ask(r, noT, f, ac.signal))),
    );
    const ex = await Promise.all(reqs.map((r) => why(ask(r, noT, () => true))));
    expect([...ab, ...ex].every((x) => x === 'expired')).toBe(true);
    expect([touched, gets]).toEqual([0, 0]);
    let late = false;
    const lateD = mkD(<T>(v: T) => res(void (late = true)).then(() => v));
    for (const r of reqs.slice(0, 3)) {
      late = false;
      expect(await why(ask(r, lateD, () => late))).toBe('expired');
    }
  } finally {
    acctSpy.mockRestore();
    ctxSpy.mockRestore();
    dirSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyS3aOriginSignOutRace(): Promise<void> {
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  const accountStore = await import('../../lib/canopy-cloud-account-store');
  const receipts = await import('../../lib/resource-install-receipts');
  const lanes = await import('../resource-lanes');
  const paths = await import('../../lib/paths');
  const [src, dst, hA] = ['custom:app/src', 'custom:app/dst', 'a'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  type Rec = ReturnType<typeof proto.narrowSkillReceipt>;
  const mkRec = (id: string): Rec => ({
    family: 'skills',
    remoteId: 'r1',
    ownerContext: { kind: 'organization', organizationId: oId },
    shareScope: 'organization',
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [id],
    localContentHashes: { [id]: hA },
    localResourceRoles: { [id]: 'primary' },
  });
  const plan = {
    accountId: 'acct-1',
    destination: dst,
    receipt: mkRec(dst),
    previous: mkRec(src),
  };
  const req: Parameters<typeof orig.handleSkillHostOriginRequest>[0] = {
    parentId: 7,
    requestId: 11,
    deadlineAtMs: 9e15,
    method: 'planSkillInstallOriginCopy',
    params: { source: src, destination: dst },
  };
  const okSig = new AbortController().signal;
  type AccountRead = Awaited<
    ReturnType<typeof accountStore.readCanopyCloudAccountWithStatus>
  >;
  const acctEntry = (id: string): AccountRead => ({
    status: 'ok',
    entry: {
      apiKey: 'k',
      capabilities: [],
      account: {
        id,
        name: 'Account',
        email: `${id}@example.test`,
        role: 'DEVELOPER',
      },
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    },
  });
  const signedOut = { status: 'ok' as const, entry: null };
  const unavailable = {
    status: 'unavailable' as const,
    error: 'keychain locked',
    secureStorageFailure: {
      version: 1 as const,
      code: 'SECURE_STORAGE_READ_UNAVAILABLE' as const,
      operation: 'read' as const,
      state: 'unavailable' as const,
      backend: null,
      retryable: true,
    },
  };
  const readError = { status: 'error' as const, error: 'decrypt failed' };
  const missingId = {
    status: 'ok' as const,
    entry: {
      apiKey: 'k',
      capabilities: [],
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    },
  };
  const tempDir = mkdtempSync(join(tmpdir(), 's3a-origin-i1-'));
  const dirSpy = jest.spyOn(paths, 'getDataDir').mockReturnValue(tempDir);
  const ctxSpy = jest
    .spyOn(lanes, 'skillResourceContextEnabled')
    .mockReturnValue(true);
  const acctSpy = jest.spyOn(accountStore, 'readCanopyCloudAccountWithStatus');
  const run = async (
    reads: ReadonlyArray<
      Awaited<ReturnType<typeof accountStore.readCanopyCloudAccountWithStatus>>
    >,
    planned: typeof plan | undefined,
  ): Promise<unknown> => {
    let idx = 0;
    acctSpy.mockImplementation(() => {
      const next = reads[Math.min(idx, reads.length - 1)];
      idx += 1;
      return Promise.resolve(next);
    });
    return orig
      .handleSkillHostOriginRequest(req, okSig, () => false, {
        installContext: {
          planSkillInstallOriginCopy: () => Promise.resolve(planned),
        },
      })
      .catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  };
  try {
    expect(await run([acctEntry('acct-1'), signedOut], undefined)).toBe(
      'changed',
    );
    expect(await run([acctEntry('acct-1'), acctEntry('acct-2')], plan)).toBe(
      'changed',
    );
    expect(await run([acctEntry('acct-2'), acctEntry('acct-2')], plan)).toBe(
      'changed',
    );
    expect(await run([unavailable], undefined)).toBe('unavailable');
    expect(await run([readError], undefined)).toBe('unavailable');
    expect(await run([acctEntry('acct-1'), unavailable], undefined)).toBe(
      'unavailable',
    );
    expect(await run([missingId], undefined)).toBe('unavailable');
    expect(
      await run([acctEntry('acct-1'), acctEntry('acct-1')], undefined),
    ).toMatchObject({ ok: true, result: null });
    expect(await run([signedOut, signedOut], undefined)).toMatchObject({
      ok: true,
      result: null,
    });
    await receipts
      .createResourceInstallReceiptsStore('acct-1', tempDir)
      .record(mkRec(src));
    expect(
      await run([acctEntry('acct-1'), acctEntry('acct-1')], undefined),
    ).toBe('changed');
    expect(await run([signedOut, signedOut], undefined)).toBe('changed');
    ctxSpy.mockReturnValue(false);
    expect(await run([unavailable], undefined)).toMatchObject({
      ok: true,
      result: null,
    });
  } finally {
    acctSpy.mockRestore();
    ctxSpy.mockRestore();
    dirSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyS3aOriginWriteDeadline(): Promise<void> {
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  const [src, dst, hA] = ['custom:app/a', 'custom:app/b', 'a'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  type Rec = ReturnType<typeof proto.narrowSkillReceipt>;
  const mkRec = (id: string): Rec => ({
    family: 'skills',
    remoteId: 'r1',
    ownerContext: { kind: 'organization', organizationId: oId },
    shareScope: 'organization',
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [id],
    localContentHashes: { [id]: hA },
    localResourceRoles: { [id]: 'primary' },
  });
  const plan = {
    accountId: 'acct-1',
    destination: dst,
    receipt: mkRec(dst),
    previous: mkRec(src),
  };
  const okSig = new AbortController().signal;
  for (const method of [
    'applySkillInstallOriginCopy',
    'undoSkillInstallOriginCopy',
  ] as const) {
    const req: Parameters<typeof orig.handleSkillHostOriginRequest>[0] = {
      parentId: 7,
      requestId: 12,
      deadlineAtMs: 9e15,
      method,
      params: { plan },
    };
    let checks = 0;
    let writes = 0;
    const outcome = await orig
      .handleSkillHostOriginRequest(
        req,
        okSig,
        () => {
          checks += 1;
          return checks > 1;
        },
        {
          installContext: {
            [method]: () => Promise.resolve(void (writes += 1)),
          },
        },
      )
      .catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
    expect([method, outcome, writes]).toEqual([method, 'expired', 0]);
    let expired = false;
    const committed = await orig.handleSkillHostOriginRequest(
      req,
      okSig,
      () => expired,
      {
        installContext: {
          [method]: () => {
            writes += 1;
            expired = true;
            return Promise.resolve();
          },
        },
      },
    );
    expect([method, committed, writes]).toEqual([
      method,
      expect.objectContaining({ ok: true, result: {} }),
      1,
    ]);
  }
}

async function verifyS3aOriginUndoAttribution(): Promise<void> {
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  const receipts = await import('../../lib/resource-install-receipts');
  const paths = await import('../../lib/paths');
  const [src, dst] = ['custom:app/a', 'custom:app/b'];
  const [hA, hB] = ['a'.repeat(64), 'b'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  const tempDir = mkdtempSync(join(tmpdir(), 's3a-origin-i3-'));
  const dirSpy = jest.spyOn(paths, 'getDataDir').mockReturnValue(tempDir);
  const okSig = new AbortController().signal;
  try {
    const store = receipts.createResourceInstallReceiptsStore(
      'acct-1',
      tempDir,
    );
    await store.record({
      family: 'skills',
      remoteId: 'r1',
      ownerContext: { kind: 'organization', organizationId: oId },
      shareScope: 'organization',
      hash: hA,
      authorizedAt: '2026-12-19T00:00:00.000Z',
      localResourceIds: [src, dst],
      uninstalledLocalResourceIds: [dst],
      localContentHashes: { [src]: hA, [dst]: hB },
      localResourceRoles: { [src]: 'primary', [dst]: 'dependency' },
      sharedByName: 'Dana',
      ownerName: 'Acme Corp',
      teamName: 'Ops',
    });
    const storedBefore = await store.find('skills', 'r1');
    if (!storedBefore) throw new Error('expected stored receipt');
    const wirePlan = {
      accountId: 'acct-1',
      destination: dst,
      receipt: proto.narrowSkillReceipt({
        ...storedBefore,
        localResourceIds: [dst],
        uninstalledLocalResourceIds: [],
        localContentHashes: { [dst]: hA },
        localResourceRoles: { [dst]: 'primary' },
      }),
      previous: proto.narrowSkillReceipt(storedBefore),
    };
    expect('sharedByName' in wirePlan.receipt).toBe(false);
    expect('sharedByName' in wirePlan.previous).toBe(false);
    await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 13,
        deadlineAtMs: 9e15,
        method: 'applySkillInstallOriginCopy',
        params: { plan: wirePlan },
      },
      okSig,
      () => false,
    );
    const afterApply = await store.find('skills', 'r1');
    expect(afterApply).toMatchObject({
      uninstalledLocalResourceIds: [],
      localContentHashes: { [src]: hA, [dst]: hA },
      localResourceRoles: { [src]: 'primary', [dst]: 'primary' },
      sharedByName: 'Dana',
      ownerName: 'Acme Corp',
      teamName: 'Ops',
    });
    await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 14,
        deadlineAtMs: 9e15,
        method: 'undoSkillInstallOriginCopy',
        params: { plan: wirePlan },
      },
      okSig,
      () => false,
    );
    const afterUndo = await store.find('skills', 'r1');
    expect(afterUndo).toEqual(storedBefore);
    await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 15,
        deadlineAtMs: 9e15,
        method: 'applySkillInstallOriginCopy',
        params: { plan: wirePlan },
      },
      okSig,
      () => false,
    );
    const hC = 'c'.repeat(64);
    await store.record({
      ...storedBefore,
      hash: hC,
      authorizedAt: '2026-12-19T01:00:00.000Z',
      localResourceIds: [src],
      uninstalledLocalResourceIds: [],
      localContentHashes: { [src]: hC },
      localResourceRoles: { [src]: 'primary' },
    });
    await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 16,
        deadlineAtMs: 9e15,
        method: 'undoSkillInstallOriginCopy',
        params: { plan: wirePlan },
      },
      okSig,
      () => false,
    );
    const afterConcurrentUndo = await store.find('skills', 'r1');
    expect(afterConcurrentUndo).toMatchObject({
      hash: hC,
      authorizedAt: '2026-12-19T01:00:00.000Z',
      uninstalledLocalResourceIds: [dst],
      sharedByName: 'Dana',
      ownerName: 'Acme Corp',
      teamName: 'Ops',
    });
  } finally {
    dirSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyS3aOriginSerialize(): Promise<void> {
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  const [src, dst, hA] = ['custom:app/a', 'custom:app/b', 'a'.repeat(64)];
  const oId = '11111111-1111-4111-8111-abcdef111111';
  type Rec = ReturnType<typeof proto.narrowSkillReceipt>;
  const mkRec = (id: string, remoteId = 'r1'): Rec => ({
    family: 'skills',
    remoteId,
    ownerContext: { kind: 'organization', organizationId: oId },
    shareScope: 'organization',
    hash: hA,
    authorizedAt: '2026-12-19T00:00:00.000Z',
    localResourceIds: [id],
    localContentHashes: { [id]: hA },
    localResourceRoles: { [id]: 'primary' },
  });
  const plan = {
    accountId: 'acct-1',
    destination: dst,
    receipt: mkRec(dst, 'r1'),
    previous: mkRec(src, 'r1'),
  };
  const otherPlan = {
    accountId: 'acct-1',
    destination: dst,
    receipt: mkRec(dst, 'r2'),
    previous: mkRec(src, 'r2'),
  };
  const okSig = new AbortController().signal;
  const log: string[] = [];
  let releaseApply = (): void => {};
  const applyGate = new Promise<void>((resolveGate) => {
    releaseApply = resolveGate;
  });
  const deps: NonNullable<
    Parameters<typeof orig.handleSkillHostOriginRequest>[3]
  > = {
    installContext: {
      applySkillInstallOriginCopy: async (p) => {
        log.push(`apply:start:${p.receipt.remoteId}`);
        await applyGate;
        log.push(`apply:record:${p.receipt.remoteId}`);
      },
      undoSkillInstallOriginCopy: (p) => {
        log.push(`undo:${p.receipt.remoteId}`);
        return Promise.resolve();
      },
    },
  };
  const ask = (
    method: 'applySkillInstallOriginCopy' | 'undoSkillInstallOriginCopy',
    p: typeof plan,
  ): ReturnType<typeof orig.handleSkillHostOriginRequest> =>
    orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 15,
        deadlineAtMs: 9e15,
        method,
        params: { plan: p },
      },
      okSig,
      () => false,
      deps,
    );
  const applyPromise = ask('applySkillInstallOriginCopy', plan);
  await new Promise((r) => setImmediate(r));
  const undoPromise = ask('undoSkillInstallOriginCopy', plan);
  await ask('undoSkillInstallOriginCopy', otherPlan);
  expect(log).toEqual(['apply:start:r1', 'undo:r2']);
  releaseApply();
  await Promise.all([applyPromise, undoPromise]);
  expect(log).toEqual([
    'apply:start:r1',
    'undo:r2',
    'apply:record:r1',
    'undo:r1',
  ]);
  let releaseFail = (): void => {};
  const failGate = new Promise<void>((resolveGate) => {
    releaseFail = resolveGate;
  });
  let undoRan = 0;
  const failDeps: NonNullable<
    Parameters<typeof orig.handleSkillHostOriginRequest>[3]
  > = {
    installContext: {
      applySkillInstallOriginCopy: async () => {
        await failGate;
        throw new Error('disk-io-failed');
      },
      undoSkillInstallOriginCopy: () => {
        undoRan += 1;
        return Promise.resolve();
      },
    },
  };
  const failApply = orig
    .handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 16,
        deadlineAtMs: 9e15,
        method: 'applySkillInstallOriginCopy',
        params: { plan },
      },
      okSig,
      () => false,
      failDeps,
    )
    .catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  await new Promise((r) => setImmediate(r));
  let queuedExpired = false;
  const expiredUndo = orig
    .handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 17,
        deadlineAtMs: 9e15,
        method: 'undoSkillInstallOriginCopy',
        params: { plan },
      },
      okSig,
      () => queuedExpired,
      failDeps,
    )
    .catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  const liveUndo = orig.handleSkillHostOriginRequest(
    {
      parentId: 7,
      requestId: 18,
      deadlineAtMs: 9e15,
      method: 'undoSkillInstallOriginCopy',
      params: { plan },
    },
    okSig,
    () => false,
    failDeps,
  );
  queuedExpired = true;
  releaseFail();
  expect(await failApply).toBe('failed');
  expect(await expiredUndo).toBe('expired');
  expect(await liveUndo).toMatchObject({ ok: true, result: {} });
  expect(undoRan).toBe(1);
}

async function verifyOlderDaemonFailureReply(): Promise<void> {
  const { createAppError } = await import('@canopy/protocol/app-errors');
  const { createSkillHostResponder } = await import('../skill-host-responder');
  const failures = await import('../../lib/install-failure-reporting');
  const recorded = createAppError('external.worktree_combine_unavailable');
  const report = jest
    .spyOn(failures, 'reportInstallFailure')
    .mockReturnValue({ appError: recorded });
  const responder = createSkillHostResponder({ now: () => 1000 });
  const replies: SkillHostReply[] = [];
  try {
    await responder.handle(
      {
        parentId: 1,
        requestId: 1,
        deadlineAtMs: 5000,
        method: 'reportInstallFailure',
        params: {
          source: 'skill.install',
          code: 'external.file_comment_unchangeable',
        },
      },
      (reply) => {
        replies.push(reply);
        return Promise.resolve();
      },
    );
    expect(replies).toEqual([
      {
        parentId: 1,
        requestId: 1,
        method: 'reportInstallFailure',
        ok: true,
        result: {
          appError: {
            code: 'app.unexpected',
            referenceId: recorded.referenceId,
            occurredAt: recorded.occurredAt,
          },
        },
      },
    ]);
  } finally {
    responder.stop();
    report.mockRestore();
  }
}

async function verifyS3aRiskAndFailure(): Promise<void> {
  const { readErrorClassification } =
    await import('@canopy/protocol/app-errors/classification');
  const core = await import('@canopy/protocol/canopy-core');
  const proto = await import('../skill-host-responder-protocol');
  const orig = await import('../skill-host-responder-origin');
  const riskMod = await import('../risk');
  const failuresMod = await import('../../lib/install-failure-reporting');
  const okSig = new AbortController().signal;
  const why = (p: Promise<unknown>): Promise<unknown> =>
    p.catch((e: unknown) => proto.classifySkillHostErrorReason(e, false));
  const polluted: Record<
    string,
    { level: 'safe' | 'high'; socketAlerts: number | null }
  > = {
    'my-skill': { level: 'safe', socketAlerts: 0 },
    'bad-alerts': { level: 'high', socketAlerts: -3.5 },
    'nan-alerts': { level: 'high', socketAlerts: Number.NaN },
  };
  Object.defineProperty(polluted, '__proto__', {
    enumerable: true,
    value: { level: 'safe', socketAlerts: 1 },
  });
  let getterCalls = 0;
  const getterMap: Record<
    string,
    { level: 'safe'; socketAlerts: number | null }
  > = {};
  Object.defineProperty(getterMap, 'evil', {
    enumerable: true,
    get: () => {
      getterCalls += 1;
      return { level: 'safe' as const, socketAlerts: 0 };
    },
  });
  const riskSpy = jest
    .spyOn(riskMod, 'fetchRiskAssessment')
    .mockResolvedValueOnce(polluted)
    .mockResolvedValueOnce(getterMap);
  const seenErrors: unknown[] = [];
  const failSpy = jest
    .spyOn(failuresMod, 'reportInstallFailure')
    .mockImplementationOnce((err) => {
      seenErrors.push(err);
      return {
        appError: {
          kind: 'external',
          code: 'external.rate_limited',
          referenceId: 'ERR-ABCD1234',
          occurredAt: 1_700_000_000_000,
          recovery: 'wait',
          retryAt: 1_700_000_060_000,
          copy: { title: 'Rate limited', description: 'Try again later.' },
          detail: { message: 'external.rate_limited' },
        },
      };
    })
    .mockImplementationOnce((err) => {
      seenErrors.push(err);
      return {};
    })
    .mockImplementationOnce((err) => {
      seenErrors.push(err);
      return {
        appError: {
          kind: 'external',
          code: 'external.mcp_server_delete_incomplete',
          referenceId: 'ERR-ABCD1235',
          occurredAt: 1_700_000_000_001,
          recovery: 'fix_first',
          copy: { title: 'Incomplete', description: 'Check servers.' },
          detail: { message: 'external.mcp_server_delete_incomplete' },
        },
      };
    });
  try {
    const riskReq: Parameters<typeof orig.handleSkillHostOriginRequest>[0] = {
      parentId: 7,
      requestId: 20,
      deadlineAtMs: 9e15,
      method: 'fetchRiskAssessment',
      params: {
        source: 'org/repo',
        skillNames: ['my-skill', 'bad-alerts', 'nan-alerts'],
      },
    };
    const riskReply = await orig.handleSkillHostOriginRequest(
      riskReq,
      okSig,
      () => false,
    );
    expect(core.SkillHostReplySchema.safeParse(riskReply).success).toBe(true);
    expect(riskReply).toMatchObject({
      ok: true,
      method: 'fetchRiskAssessment',
      result: {
        risks: {
          'my-skill': { level: 'safe', socketAlerts: 0 },
          'bad-alerts': { level: 'high', socketAlerts: null },
          'nan-alerts': { level: 'high', socketAlerts: null },
        },
      },
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        riskReply && riskReply.ok && riskReply.method === 'fetchRiskAssessment'
          ? riskReply.result.risks
          : {},
        '__proto__',
      ),
    ).toBe(false);
    expect(
      await why(orig.handleSkillHostOriginRequest(riskReq, okSig, () => false)),
    ).toBe('invalid');
    expect(getterCalls).toBe(0);
    const failReply = await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 21,
        deadlineAtMs: 9e15,
        method: 'reportInstallFailure',
        params: {
          code: 'external.rate_limited',
          retryAt: 1_700_000_060_000,
          source: 'skill.install',
        },
      },
      okSig,
      () => false,
    );
    expect(core.SkillHostReplySchema.safeParse(failReply).success).toBe(true);
    expect(failReply).toMatchObject({
      ok: true,
      method: 'reportInstallFailure',
      result: {
        appError: {
          code: 'external.rate_limited',
          referenceId: 'ERR-ABCD1234',
          occurredAt: 1_700_000_000_000,
          retryAt: 1_700_000_060_000,
        },
      },
    });
    expect(readErrorClassification(seenErrors[0])).toEqual({
      code: 'external.rate_limited',
      retryAt: 1_700_000_060_000,
    });
    const emptyFailReply = await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 22,
        deadlineAtMs: 9e15,
        method: 'reportInstallFailure',
        params: { code: 'input.not_accepted', source: 'skill.save_custom' },
      },
      okSig,
      () => false,
    );
    expect(emptyFailReply).toMatchObject({
      ok: true,
      method: 'reportInstallFailure',
      result: {},
    });
    expect(readErrorClassification(seenErrors[1])).toEqual({
      code: 'input.not_accepted',
    });
    const clampedReply = await orig.handleSkillHostOriginRequest(
      {
        parentId: 7,
        requestId: 23,
        deadlineAtMs: 9e15,
        method: 'reportInstallFailure',
        params: { code: 'external.offline', source: 'skill.update' },
      },
      okSig,
      () => false,
    );
    expect(core.SkillHostReplySchema.safeParse(clampedReply).success).toBe(
      true,
    );
    expect(clampedReply).toMatchObject({
      ok: true,
      method: 'reportInstallFailure',
      result: {
        appError: {
          code: 'app.unexpected',
          referenceId: 'ERR-ABCD1235',
          occurredAt: 1_700_000_000_001,
        },
      },
    });
    expect(
      await why(
        orig.handleSkillHostOriginRequest(
          {
            parentId: 7,
            requestId: 24,
            deadlineAtMs: 9e15,
            method: 'reportInstallFailure',
            params: {
              code: 'external.offline',
              retryAt: 1_700_000_060_000,
              source: 'skill.install',
            },
          },
          okSig,
          () => false,
        ),
      ),
    ).toBe('invalid');
    expect(failSpy).toHaveBeenCalledTimes(3);
    expect(
      await why(orig.handleSkillHostOriginRequest(riskReq, okSig, () => true)),
    ).toBe('expired');
    expect(riskSpy).toHaveBeenCalledTimes(2);
  } finally {
    riskSpy.mockRestore();
    failSpy.mockRestore();
  }
}
