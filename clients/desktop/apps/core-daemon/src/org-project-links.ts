import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import { createCoreOrgProjectFolderInspectionModule } from '@canopy/core-runtime/node/org-projects/folder-inspection';
import {
  createCoreOrgProjectLinksModule,
  createW5OrgProjectLinksWorkspaces,
  readStrictOriginUrl,
} from '@canopy/core-runtime/node/org-projects/links-service';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';

/*
 * CAN-10302: compose `core.orgProject.links.*` over the daemon's catalog, its
 * workspace context store, the W5 workspace records and its Git reader. The
 * daemon is the one writer of `<dataRoot>/org-project-links.json`.
 * CAN-9912: also compose `core.orgProject.folder.inspect` over the same
 * catalog, W5 records, Git reader and `canopyJson`.
 */
export function createDaemonOrgProjectLinksModule(options: {
  readonly catalog: Pick<OrgProjectCatalogService, 'peek' | 'refresh'>;
  readonly workspaceContext: DaemonWorkspaceContextStore;
  readonly dataRoot: string;
  readonly os: string | null;
  /** The bundled composition's Git reader; split mode has none. */
  readonly git: () => GitRepositoryReader | undefined;
  readonly gitTimeoutMs: number;
  readonly canopyJson: CanopyJsonSourcePort;
}): RuntimeModule {
  const git = options.git;
  const links = createCoreOrgProjectLinksModule({
    context: options.workspaceContext,
    peekCatalog: (context) => options.catalog.peek(context),
    workspaces: createW5OrgProjectLinksWorkspaces(options.dataRoot),
    readOriginUrl: (repoPath, signal) => {
      const reader = git();
      if (reader === undefined)
        return Promise.reject(new Error('Git reader unavailable'));
      return readStrictOriginUrl(
        reader,
        repoPath,
        options.gitTimeoutMs,
        signal,
      );
    },
    linksFile: join(options.dataRoot, 'org-project-links.json'),
    rename: { platform: options.os },
  });
  const folder = createCoreOrgProjectFolderInspectionModule({
    catalog: options.catalog,
    dataRoot: options.dataRoot,
    git,
    gitTimeoutMs: options.gitTimeoutMs,
    canopyJson: options.canopyJson,
    platform: options.os,
  });
  return {
    ...links,
    definitions: {
      ...links.definitions,
      queries: { ...links.definitions.queries, ...folder.definitions.queries },
    },
    handlers: {
      ...links.handlers,
      queries: { ...links.handlers.queries, ...folder.handlers.queries },
    },
  };
}
