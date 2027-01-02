import type { RuntimeModule } from '@canopy/core-runtime';
import { createCoreCatalogPluginSharedModule } from '@canopy/core-runtime/node/catalog/plugin-shared-handlers';
import { createCoreCatalogSkillSharedModule } from '@canopy/core-runtime/node/catalog/skill-shared-handlers';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';

export function createDaemonPluginSharedModule(
  cloudAccount: DaemonCloudAccountServices,
  options: {
    cloud: DaemonCloudEndpoint;
  },
): RuntimeModule {
  return createCoreCatalogPluginSharedModule({
    requests: cloudAccount.requests,
    apiPrefix: `/api/v1/${options.cloud.apiNamespace}`,
  });
}

export function createDaemonSkillSharedModule(
  cloudAccount: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
): RuntimeModule {
  return createCoreCatalogSkillSharedModule({
    requests: cloudAccount.requests,
    apiPrefix: `/api/v1/${cloud.apiNamespace}`,
  });
}
