import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  MultiRepoSidebarItem,
  WorkspaceOwnerBinding,
} from '@canopy/desktop-shared/types';
import type * as DepsModule from '../org-project-materialization-deps';
import type * as PathsModule from '../paths';
import type * as SidebarItemsModule from '../sidebar-items';
import type * as RoutedStoreModule from './fixtures/w5-routed-golden-store';

const COPY = 'bound-copy-reclaim';
const LOADS_MODULES_MS = 60_000;

const RECORDED: WorkspaceOwnerBinding = {
  type: 'organization',
  organizationId: '11111111-1111-4111-8111-111111111111',
  projectId: '22222222-2222-4222-8222-222222222222',
  instanceId: '33333333-3333-4333-8333-333333333333',
  bindingGeneration: 1,
};
const RENEWED: WorkspaceOwnerBinding = { ...RECORDED, bindingGeneration: 2 };

export function registerBoundCopyReclaimSuite(): void {
  describe('finishing an interrupted project copy (CAN-9912)', () => {
    let modules: {
      deps: typeof DepsModule;
      paths: typeof PathsModule;
      routedStore: typeof RoutedStoreModule;
      sidebarItems: typeof SidebarItemsModule;
    };
    let closeStore: (() => Promise<void>) | undefined;
    let source: string;

    beforeAll(async () => {
      jest.resetModules();
      modules = {
        deps: await import('../org-project-materialization-deps'),
        paths: await import('../paths'),
        routedStore: await import('./fixtures/w5-routed-golden-store'),
        sidebarItems: await import('../sidebar-items'),
      };
    }, LOADS_MODULES_MS);

    beforeEach(async () => {
      source = await mkdtemp(join(tmpdir(), 'bound-copy-reclaim-'));
      await writeFile(join(source, 'kept.txt'), 'kept');
      closeStore = await modules.routedStore.installRoutedW5GoldenStore();
    }, LOADS_MODULES_MS);

    afterEach(async () => {
      jest.restoreAllMocks();
      await closeStore?.();
      closeStore = undefined;
      await rm(modules.paths.getWorkspaceDir(COPY), {
        recursive: true,
        force: true,
      });
      await rm(source, { recursive: true, force: true });
    });

    function listed(sourceRepoPath: string): MultiRepoSidebarItem {
      return {
        type: 'multi-repo',
        id: COPY,
        name: 'Copy',
        color: 'blue',
        repos: [],
        worktrees: [],
        collapsed: false,
        order: 0,
        sourceRepoPath,
        scripts: undefined,
      };
    }

    function listProjects(items: MultiRepoSidebarItem[]): void {
      jest
        .spyOn(modules.sidebarItems, 'readAllSidebarItems')
        .mockResolvedValue({ version: 1, items });
    }

    async function recordManifest(
      sourceRepoPath: string,
      owner: WorkspaceOwnerBinding,
    ): Promise<string> {
      const manifest = modules.paths.getWorkspaceConfigPath(COPY);
      const raw = JSON.stringify({
        version: 1,
        type: 'multi-repo',
        repos: [],
        sourceRepoPath,
        owner,
        unknown: { retained: true },
      });
      await mkdir(dirname(manifest), { recursive: true });
      await writeFile(manifest, raw);
      return raw;
    }

    function readManifest(): Promise<string> {
      return readFile(modules.paths.getWorkspaceConfigPath(COPY), 'utf8');
    }

    function readIndex(): Promise<string | null> {
      return readFile(modules.paths.getWorkspaceIndexFilePath(), 'utf8').catch(
        () => null,
      );
    }

    async function finishCopy(): Promise<void> {
      const { workspace } = modules.deps.createProductionDeps();
      if (!workspace.createBoundCopyWorkspace)
        throw new Error('The production dependencies cannot finish a copy');
      await workspace.createBoundCopyWorkspace({
        path: source,
        localWorkspaceId: COPY,
        owner: RENEWED,
        name: 'Copy',
        copyRepositories: [
          { relativePath: 'repos/r01-app', name: 'app', repository: null },
        ],
      });
    }

    it('never creates the project again once it was deleted', async () => {
      listProjects([]);
      const index = await readIndex();

      await expect(finishCopy()).rejects.toThrow(
        'The project copy is no longer in the app',
      );

      await expect(
        access(modules.paths.getWorkspaceDir(COPY)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readIndex()).toBe(index);
      expect(await readFile(join(source, 'kept.txt'), 'utf8')).toBe('kept');
    });

    it('renews the organization binding of a copy that is still in the app', async () => {
      await recordManifest(source, RECORDED);
      listProjects([listed(source)]);

      await finishCopy();

      expect(JSON.parse(await readManifest())).toMatchObject({
        type: 'multi-repo',
        sourceRepoPath: source,
        owner: RENEWED,
        unknown: { retained: true },
      });
    });

    it('leaves a project alone when its ID now belongs to another folder', async () => {
      const elsewhere = join(source, 'elsewhere');
      const raw = await recordManifest(elsewhere, RECORDED);
      listProjects([listed(elsewhere)]);

      await expect(finishCopy()).rejects.toThrow();

      expect(await readManifest()).toBe(raw);
    });

    it('leaves a project alone when it is bound to another setup', async () => {
      const raw = await recordManifest(source, {
        ...RECORDED,
        instanceId: '44444444-4444-4444-8444-444444444444',
      });
      listProjects([listed(source)]);

      await expect(finishCopy()).rejects.toThrow();

      expect(await readManifest()).toBe(raw);
    });
  });
}
