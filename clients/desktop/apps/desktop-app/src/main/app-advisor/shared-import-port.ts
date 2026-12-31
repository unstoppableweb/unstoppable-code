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

/**
 * A shared import in Electron main (CAN-6003): the owners the window's skill
 * and plugin handlers call, with no progress events. `remote` is whether a
 * controlling computer drives the chat: its window ran this import before,
 * so a plugin install keeps the remote principal's source checks (CAN-5764).
 * A plugin a share names installs under the strict source rule wherever the
 * turn runs (CAN-9986). Only `organizationRequired`, the plugins an
 * organization requires, keeps the principal's own install: an organization
 * may host them on a private server on purpose.
 */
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
      // An organization's own plugins are outside the share rule (CAN-9985).
      addMarketplace: async (repo, fromShare) => {
        const refused =
          fromShare === undefined || options.organizationRequired === true
            ? undefined
            : await recordMarketplaceShare(fromShare, repo);
        return refused ?? addMarketplaceForCaller(repo);
      },
      // No address: a plugin its marketplace hosts, which an organization's
      // own import neither downloads nor records (CAN-10027).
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

/**
 * A plugin an organization requires, with the principal's own install
 * (CAN-9985). A commit the ref pins is downloaded exactly or refused, as a
 * share's is (CAN-10044); a plugin its marketplace hosts can't be pinned.
 */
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
