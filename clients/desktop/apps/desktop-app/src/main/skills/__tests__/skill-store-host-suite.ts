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
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  SkillHostReply,
} from '@canopy/protocol/canopy-core';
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
              // A follower is already queued; the active holder still owns the turn.
              expect(state()).toEqual([true, false]);
              expect(
                service.writeRawSkill({ skillName: 'direct-local', rawSkill })
                  .skillName,
              ).toBe('direct-local');
              // Unawaited work outliving this turn loses ownership on exit.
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
