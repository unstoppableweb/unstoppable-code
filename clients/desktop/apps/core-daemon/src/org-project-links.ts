import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import { createCoreOrgProjectFolderInspectionModule } from '@canopy/core-runtime/node/org-projects/folder-inspection';
import {
  createOrgProjectLinksService,
  createW5OrgProjectLinksWorkspaces,
  readStrictOriginUrl,
  type OrgProjectLinksService,
} from '@canopy/core-runtime/node/org-projects/links-service';
import { defineRuntimeModule } from '@canopy/core-runtime';
import {
  CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';

const ORG_PROJECT_LINKS_SERVICES = new WeakMap<
  RuntimeModule,
  Pick<OrgProjectLinksService, 'list'>
>();

export function orgProjectLinksServiceOf(
  module: RuntimeModule | undefined,
): Pick<OrgProjectLinksService, 'list'> | undefined {
  return module ? ORG_PROJECT_LINKS_SERVICES.get(module) : undefined;
}

export function createDaemonOrgProjectLinksModule(options: {
  readonly catalog: Pick<OrgProjectCatalogService, 'peek' | 'refresh'>;
  readonly workspaceContext: DaemonWorkspaceContextStore;
  readonly dataRoot: string;
  readonly os: string | null;
  readonly git: () => GitRepositoryReader | undefined;
  readonly gitTimeoutMs: number;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly beginDismissal?: () => () => void;
}): RuntimeModule {
  const git = options.git;
  const service = createOrgProjectLinksService({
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
  const links = defineRuntimeModule({
    name: 'core.orgProject.links',
    plane: 'core',
    definitions: {
      queries: CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
      instructions: CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.orgProject.links.list': (params) => service.list(params),
      },
      instructions: {
        'core.orgProject.links.decide': async (params, context) => {
          const finish =
            params.decision === 'dismiss'
              ? options.beginDismissal?.()
              : undefined;
          try {
            return await service.decide(params, context.signal);
          } finally {
            finish?.();
          }
        },
      },
      streams: {},
    },
  });
  const folder = createCoreOrgProjectFolderInspectionModule({
    catalog: options.catalog,
    dataRoot: options.dataRoot,
    git,
    gitTimeoutMs: options.gitTimeoutMs,
    canopyJson: options.canopyJson,
    platform: options.os,
  });
  const combined: RuntimeModule = {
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
  ORG_PROJECT_LINKS_SERVICES.set(combined, service);
  return combined;
}
