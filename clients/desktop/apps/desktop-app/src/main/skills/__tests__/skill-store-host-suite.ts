import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * CAN-10017 B' PR2: the `<data>/skills` write core moved to core-runtime and
 * reaches Electron main only through its host ports. Main stays the only
 * writer; these cases pin the seam, and the moved behaviour stays pinned by
 * skill-lock.qualification.test.ts through main's re-export shims.
 */
export function registerSkillStoreHostSuite(): void {
  describe("skills write core host ports (CAN-10017 B' PR2)", () => {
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
