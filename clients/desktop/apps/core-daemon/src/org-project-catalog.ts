import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createCoreOrgProjectCatalogModule,
  createOrgProjectCatalogService,
  type OrgProjectCatalogDeps,
  type OrgProjectCatalogService,
} from '@canopy/core-runtime/node/org-projects/catalog-service';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';

export function createDaemonOrgProjectCatalogModule(options: {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly workspaceContext: DaemonWorkspaceContextStore;
  readonly dataRoot: string;
  readonly os: string | null;
}): {
  readonly module: RuntimeModule;
  readonly service: Pick<
    OrgProjectCatalogService,
    'peek' | 'refresh' | 'getInstallId' | 'subscribe'
  >;
} {
  const { cloudAccount, workspaceContext } = options;
  const deps: OrgProjectCatalogDeps = {
    root: join(options.dataRoot, 'org-project-catalog'),
    requests: cloudAccount.requests,
    capabilities: async () => {
      const read = await cloudAccount.authority.read();
      if (read.kind !== 'ok' || !read.record) return null;
      const capabilities: unknown = read.record.entry['capabilities'];
      return Array.isArray(capabilities)
        ? capabilities.filter(
            (item): item is string => typeof item === 'string',
          )
        : null;
    },
    available: () => workspaceContext.organizationProjectsAvailable(),
    currentContext: async () => (await workspaceContext.get()).context,
    subscribeContext: (listener) =>
      workspaceContext.subscribe((event) => {
        listener(event.context);
      }),
    rename: { platform: options.os },
  };
  const service = createOrgProjectCatalogService(deps);
  return { module: createCoreOrgProjectCatalogModule(deps, service), service };
}
