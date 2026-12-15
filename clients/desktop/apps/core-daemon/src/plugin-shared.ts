import type { RuntimeModule } from '@canopy/core-runtime';
import { createCoreCatalogPluginSharedModule } from '@canopy/core-runtime/node/catalog/plugin-shared-handlers';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';

/*
 * CAN-9911 / CAN-6997: compose the core.catalog.plugin.shared.* module for the
 * daemon over the CAN-6997 Cloud account request port (`cloudAccount.requests`),
 * which fences credential generations, evicts on validated 401, refuses
 * credential echoes, and never exposes raw tokens to handlers.
 */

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
