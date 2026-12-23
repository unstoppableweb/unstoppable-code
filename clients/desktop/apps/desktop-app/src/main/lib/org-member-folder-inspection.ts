import {
  CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createOrgMemberFolderInspector,
  type GitTopLevelProbe,
  type OrgMemberFolderInspector,
} from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';
import type {
  OrgMemberFolderInspection,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import { realpath } from 'node:fs/promises';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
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
} from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';

/** The daemon serves `core.orgProject.folder.inspect` on every platform (CAN-9912). */
export const DAEMON_ORG_PROJECT_FOLDER_INSPECTION_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

type Session = ElectronDaemonSession<ElectronDaemonClient>;
let opened: Promise<Session> | null = null;

function session(): Promise<Session> {
  opened ??= (async (): Promise<Session> => {
    const { authorityId } = await getElectronDaemonFilesContext();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:org-project-links',
      authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read],
    };
    const next = await getElectronDaemonConnections().get(
      caller,
      new AbortController().signal,
    );
    next.signal.addEventListener('abort', () => {
      if (opened === pending) opened = null;
    });
    return next;
  })();
  const pending = opened;
  pending.catch(() => {
    if (opened === pending) opened = null;
  });
  return pending;
}

/** Fail-closed daemon route for `org-projects:inspect-folder` (CAN-9912). */
export async function inspectOrgMemberFolderInDaemon(
  organizationId: string,
  path: string,
): Promise<OrgMemberFolderInspection> {
  if (getElectronDaemonHealth().isLatched())
    return { kind: 'refused', reason: 'unreadable' };
  try {
    const s = await session();
    return await s.client.query('core.orgProject.folder.inspect', {
      organizationId,
      path,
    });
  } catch {
    return { kind: 'refused', reason: 'unreadable' };
  }
}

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
  opened = null;
}
