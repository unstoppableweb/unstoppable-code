import {
  createOrgMemberFolderInspector,
  type GitTopLevelProbe,
  type OrgMemberFolderInspector,
} from '@canopy/core-runtime/node/org-projects/folder-inspection';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { realpath } from 'node:fs/promises';
import { getDataDir, getDefaultReposDir } from './paths';
import {
  getGitCommonDir,
  getRemoteUrlStrict,
  getWorktreeTopLevel,
  isGitRepoOrThrow,
} from './git';
import { hasManifestRepos, readCanopyJson } from './canopy-json';
import { rejectUnsafeManifest } from './org-project-materialization';
import { readAllSidebarItems } from './sidebar-items';
import { assertFolderIsImportable } from './workspace-service';
import { getOrgProjectCatalogService } from '../services/org-project-catalog-service';

export {
  createOrgMemberFolderInspector,
  type FolderGitTopLevel,
  type GitTopLevelProbe,
  type OrgMemberFolderInspectionOptions,
  type OrgMemberFolderInspector,
  type OrgMemberFolderInspectorDeps,
  type OrgMemberFolderPlacementOptions,
} from '@canopy/core-runtime/node/org-projects/folder-inspection';

let inspector: OrgMemberFolderInspector | undefined;

export function getOrgMemberFolderInspector(): OrgMemberFolderInspector {
  inspector ??= createOrgMemberFolderInspector({
    realpath,
    git: {
      topLevel: async (path): Promise<GitTopLevelProbe> => {
        const isRepo = await isGitRepoOrThrow(path).catch(() => null);
        if (isRepo === null) return { kind: 'unknown' };
        return isRepo
          ? { kind: 'repository', topLevel: await getWorktreeTopLevel(path) }
          : { kind: 'none' };
      },
      commonDir: getGitCommonDir,
      remoteUrl: getRemoteUrlStrict,
    },
    manifest: {
      rejectUnsafe: rejectUnsafeManifest,
      hasMultipleRepos: async (path): Promise<boolean> =>
        hasManifestRepos(await readCanopyJson(path)),
      repositories: async (
        path,
      ): Promise<readonly { name: string; url: string }[]> =>
        (await readCanopyJson(path))?.repos ?? [],
    },
    sidebar: {
      list: async (): Promise<SidebarItem[]> =>
        (await readAllSidebarItems()).items,
      assertImportable: assertFolderIsImportable,
    },
    catalog: {
      refresh: async (organizationId) => {
        const snapshot = await getOrgProjectCatalogService().refresh(
          { kind: 'organization', organizationId },
          { force: true },
        );
        return {
          projects: snapshot.projects,
          stale: snapshot.stale || Boolean(snapshot.error),
        };
      },
    },
    dataDir: {
      root: getDataDir,
      defaultCloneRoot: getDefaultReposDir,
    },
  });
  return inspector;
}

export function resetOrgMemberFolderInspectorForTests(): void {
  inspector = undefined;
}
