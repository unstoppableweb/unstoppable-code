import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { CollectionStore } from '@canopy/core-runtime/node/catalog/collection-store';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import {
  createCoreCoworkChatProjectModule,
  type CoreCoworkChatProjectModuleOptions,
} from '@canopy/core-runtime/node/workspace/cowork-chat-project-module';
import { createDaemonCoworkTemplateBuildPorts } from './cowork-template-build-host';
import { resolveDaemonBundledSkillsDir } from './plugin-reads';

export interface DaemonCoworkChatProjectOptions extends CoreCoworkChatProjectModuleOptions {
  readonly authorityId?: string;
  readonly brandId?: string;
  readonly collectionStore?: CollectionStore;
  readonly mcpAccountOps?: RuntimeModule;
  readonly skillShared?: RuntimeModule;
  readonly collectionShared?: RuntimeModule;
  readonly workspaceContext?: RuntimeModule;
  readonly cloudAccount?: DaemonCloudAccountServices;
}

/**
 * CAN-9912 L6: core-daemon module serving Cowork (chat project) instructions,
 * template building & sharing (Collections + skills + MCP + Cloud + plugin
 * pins + W5 manifest metadata), default Cowork provisioning, and organization
 * default Chats binding.
 */
export function createDaemonCoworkChatProjectModule(
  options: DaemonCoworkChatProjectOptions,
): RuntimeModule {
  const {
    authorityId,
    brandId,
    collectionStore,
    mcpAccountOps,
    skillShared,
    collectionShared,
    workspaceContext,
    cloudAccount,
    templateBuild,
    bundledSkillsDir,
    ...coreOptions
  } = options;
  const resolvedBundledSkillsDir =
    bundledSkillsDir ?? resolveDaemonBundledSkillsDir({ brandId });
  const resolvedTemplateBuild =
    templateBuild ??
    (collectionStore ||
    mcpAccountOps ||
    skillShared ||
    collectionShared ||
    workspaceContext ||
    cloudAccount
      ? createDaemonCoworkTemplateBuildPorts({
          dataRoot: coreOptions.dataRoot,
          authorityId: authorityId ?? 'local-desktop',
          cloud: coreOptions.cloud,
          ...(collectionStore && { collectionStore }),
          ...(mcpAccountOps && { mcpAccountOps }),
          ...(skillShared && { skillShared }),
          ...(collectionShared && { collectionShared }),
          ...(workspaceContext && { workspaceContext }),
          ...(cloudAccount && { cloudAccount }),
          ...(coreOptions.fetch && { fetch: coreOptions.fetch }),
        })
      : undefined);

  return createCoreCoworkChatProjectModule({
    ...coreOptions,
    platform: coreOptions.platform ?? hostPlatformOperatingSystem(),
    ...(resolvedBundledSkillsDir !== undefined && {
      bundledSkillsDir: resolvedBundledSkillsDir,
    }),
    ...(resolvedTemplateBuild && { templateBuild: resolvedTemplateBuild }),
  });
}
