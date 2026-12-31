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

/*
 * CAN-9912 L6 A1: compose `core.orgProject.catalog.*` over the CAN-6997 Cloud
 * account request port and the daemon's workspace context store. The daemon
 * is the one writer of `<dataRoot>/org-project-catalog`.
 */
export function createDaemonOrgProjectCatalogModule(options: {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly workspaceContext: DaemonWorkspaceContextStore;
  readonly dataRoot: string;
  readonly os: string | null;
}): {
  readonly module: RuntimeModule;
  /** The catalog the daemon's org project links and folder inspection read (CAN-10302, CAN-9912). */
  readonly service: Pick<
    OrgProjectCatalogService,
    'peek' | 'refresh' | 'getInstallId'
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
