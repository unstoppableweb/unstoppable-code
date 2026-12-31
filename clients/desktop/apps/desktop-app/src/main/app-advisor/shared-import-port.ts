import {
  SHARED_PLUGIN_PIN_UNAVAILABLE,
  type SharedImportPort,
} from '@canopy/desktop-shared/lib/shared-import/port';
import { installSkillsThroughCore } from '../canopy-runtime/skill-catalog-dispatch';
import {
  addMarketplaceForCaller,
  recordMarketplaceShare,
  installBuiltInPluginForImport,
  installPluginForImport,
  installSharedPluginForCaller,
  readSharedPluginPin,
  refreshMarketplacesForCaller,
  SHARED_PLUGIN_NOT_LISTED,
} from '../plugins/plugin-handlers';
import { REVIEWED_REVISION_UNAVAILABLE_MESSAGE } from '../plugins/git-subdir-source';
import * as pluginService from '../plugins/plugin-service';
import {
  getSharedSkillForCaller,
  installSkillPackageForCaller,
  loadSkillsForCaller,
  recordSkillShareOriginForCaller,
  writeRawSkillForCaller,
} from '../skills/skill-handlers';
import { readRawSkill } from '../skills/skill-service';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export function mainSharedImportPort(options: {
  remote: boolean;
  organizationRequired?: true;
}): SharedImportPort {
  return {
    skills: {
      loadSkills: () => loadSkillsForCaller(),
      readRawSkill: (skillId) => readRawSkill(skillId),
      writeRawSkill: (input) => writeRawSkillForCaller(input),
      installSkills: (source, skillNames) =>
        installSkillsThroughCore(source, skillNames),
      getShared: (skillId) => getSharedSkillForCaller(skillId),
      installCapabilityPackage: (request) =>
        installSkillPackageForCaller(request),
      recordShareOrigin: (request) => recordSkillShareOriginForCaller(request),
    },
    plugins: {
      loadMarketplaces: () => pluginService.loadMarketplacesForPresentation(),
      loadMarketplacesCacheOnly: () =>
        pluginService.loadMarketplacesForPresentation(undefined, true),
      refreshMarketplaces: (providerUpdates) =>
        refreshMarketplacesForCaller(providerUpdates),
      addMarketplace: async (repo, fromShare) => {
        const refused =
          fromShare === undefined || options.organizationRequired === true
            ? undefined
            : await recordMarketplaceShare(fromShare, repo);
        return refused ?? addMarketplaceForCaller(repo);
      },
      installSharedPlugin: async (ref, marketplaceId, pluginName, sourceUrl) =>
        options.organizationRequired !== true
          ? installSharedPluginForCaller(ref, {
              marketplaceId,
              pluginName,
              sourceUrl,
            })
          : installOrganizationPlugin(ref, {
              marketplaceId,
              pluginName,
              sourceUrl,
              remote: options.remote,
            }),
      installBuiltInPlugin: (request) => installBuiltInPluginForImport(request),
    },
    receiptsEnforced: () => organizationProjectsAvailable(),
  };
}

async function installOrganizationPlugin(
  fromShare: unknown,
  target: {
    marketplaceId: string;
    pluginName: string;
    sourceUrl: string;
    remote: boolean;
  },
): ReturnType<typeof installPluginForImport> {
  let revision: string | undefined;
  try {
    ({ revision } = readSharedPluginPin(fromShare));
  } catch {
    return { success: false, error: SHARED_PLUGIN_NOT_LISTED };
  }
  if (target.sourceUrl === '')
    return revision === undefined
      ? { success: true }
      : { success: false, error: SHARED_PLUGIN_PIN_UNAVAILABLE };
  const result = await installPluginForImport({
    ...target,
    ...(revision === undefined ? {} : { revision }),
  });
  return !result.success &&
    (result.error ?? '').endsWith(REVIEWED_REVISION_UNAVAILABLE_MESSAGE)
    ? { ...result, error: SHARED_PLUGIN_PIN_UNAVAILABLE }
    : result;
}
