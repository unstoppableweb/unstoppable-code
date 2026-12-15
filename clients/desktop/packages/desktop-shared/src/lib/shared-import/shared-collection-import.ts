import type { SharedImportPort } from './port';
import type {
  CollectionPluginRef,
  CollectionSkillRef,
  InstallCollectionCapabilityPackageResult,
  SharedCollectionDocument,
} from '../../types/collections';
import {
  importSharedSkill,
  type SharedSkillImportSource,
} from './shared-skill-import';
import { installSharedPluginRef } from './public-share-plugin-install';
import { importSharedMarketplacePlugin } from './shared-plugin-marketplace-import';

export interface SharedCollectionMemberFailure {
  label: string;
  required: boolean;
  message: string;
  /**
   * What the member threw, for the caller to record. A failure main already
   * recorded carries that record as its `appError`.
   */
  error?: unknown;
}

export interface SharedCollectionImportResolution {
  skills: CollectionSkillRef[];
  plugins: CollectionPluginRef[];
  failures: SharedCollectionMemberFailure[];
}

export interface SharedCollectionImportSource {
  collection: SharedCollectionDocument;
  customSkills: Array<SharedSkillImportSource & { id: string }>;
}

/** Resolve every member independently; one broken member never aborts import. */
export async function resolveSharedCollectionImport(
  port: SharedImportPort,
  detail: SharedCollectionImportSource,
  onProgress?: (label: string) => void,
): Promise<SharedCollectionImportResolution> {
  const skills: CollectionSkillRef[] = [];
  const plugins: CollectionPluginRef[] = [];
  const failures: SharedCollectionMemberFailure[] = [];

  for (const item of detail.collection.items) {
    const label = memberLabel(item);
    try {
      if (item.type === 'skill') {
        if (item.source.type === 'builtin') {
          skills.push({
            sourceId: `builtin:${item.source.id}`,
            skillName: item.skill_name,
          });
        } else {
          onProgress?.(`Installing ${item.skill_name}...`);
          const installResult = await port.skills.installSkills(
            item.source.repo,
            [item.skill_name],
          );
          if (!installResult.success) {
            throw Object.assign(
              new Error(
                installResult.error ??
                  `Failed to install skill "${item.skill_name}".`,
              ),
              { appError: installResult.appError },
            );
          }
          skills.push({
            sourceId: `github:${item.source.repo.replace(/\//g, ':')}`,
            skillName: item.skill_name,
          });
        }
      } else if (item.type === 'claude_plugin') {
        plugins.push(
          await importSharedMarketplacePlugin(
            port,
            item.marketplace,
            item.plugin_name,
            // CAN-10044 rule C7: a pinned member installs its commit or fails.
            {
              onProgress,
              ...(item.revision === undefined
                ? {}
                : { revision: item.revision }),
            },
          ),
        );
      } else if (item.type === 'codex_plugin') {
        const imported = await installSharedPluginRef(port, item);
        if (imported.entity !== 'plugin') {
          throw new Error(
            `Codex plugin "${item.plugin_name}" did not resolve to a plugin.`,
          );
        }
        plugins.push({
          marketplaceId: imported.marketplaceId,
          pluginName: imported.pluginName,
        });
      } else if (item.type === 'custom_skill') {
        const skillDetail = detail.customSkills.find(
          (candidate) => candidate.id === item.skillId,
        );
        if (!skillDetail) {
          throw new Error(
            `Shared Collection custom skill "${item.skill_name}" is missing its detail payload.`,
          );
        }
        const imported = await importSharedSkill(port, {
          ...skillDetail,
          inCollection: true,
        });
        skills.push({ sourceId: 'custom:app', skillName: imported.skillName });
        if (imported.packageInstallError) {
          failures.push({
            label,
            required: item.required === true,
            message: imported.packageInstallError,
          });
        }
      } else {
        throw new Error('Shared Collection contains an unknown item type.');
      }
    } catch (error) {
      failures.push({
        label,
        required: item.required === true,
        message: error instanceof Error ? error.message : String(error),
        error,
      });
    }
  }

  return { skills, plugins, failures };
}

/** A Collection member, or an environment requirement, that didn't land. */
export interface SharedCollectionUnavailableItem {
  name: string;
  reason: string;
}

export interface SharedCollectionInstallSummary {
  status: string;
  unavailable: SharedCollectionUnavailableItem[];
}

const MEMBER_INCOMPLETE =
  "Couldn't confirm this installed. Uninstall the Collection, then install it again.";
const REQUIREMENT_UNMET =
  "This isn't set up on this computer yet. Set it up in Customize.";

/**
 * Main words every shared-plugin failure without the plugin's address
 * (`installSharedPluginForCaller`, CAN-9986), so only that copy is shown.
 * Other messages can name a repository and get the fixed reason instead.
 */
function memberReason(message: string): string {
  return message.startsWith("This plugin isn't installed") ||
    message === "This plugin's marketplace changed. Refresh it, then try again."
    ? message
    : MEMBER_INCOMPLETE;
}

function memberLabel(item: SharedCollectionDocument['items'][number]): string {
  return item.type === 'claude_plugin' || item.type === 'codex_plugin'
    ? item.plugin_name
    : item.skill_name;
}

/**
 * CAN-10026: what a shared Collection install reports. One entry per member
 * that wasn't installed and per unmet requirement (by id); the count is the
 * list's length. Package resource labels are parts of plugin members, which
 * install from their marketplace, so they are never counted. Without
 * failures (the members couldn't be linked) every member is listed.
 */
export function summarizeSharedCollectionInstall(input: {
  items: SharedCollectionDocument['items'];
  failures?: readonly SharedCollectionMemberFailure[];
  packageInstall?: Pick<
    InstallCollectionCapabilityPackageResult,
    'unmetRequirements'
  >;
}): SharedCollectionInstallSummary {
  const unavailable: SharedCollectionUnavailableItem[] =
    input.failures === undefined
      ? input.items.map((item) => ({
          name: memberLabel(item),
          reason: MEMBER_INCOMPLETE,
        }))
      : input.failures.map((failure) => ({
          name: failure.label,
          reason: memberReason(failure.message),
        }));
  const requirements = new Set<string>();
  for (const requirement of input.packageInstall?.unmetRequirements ?? []) {
    if (requirements.has(requirement.id)) continue;
    requirements.add(requirement.id);
    unavailable.push({
      name: requirement.displayName,
      reason: REQUIREMENT_UNMET,
    });
  }
  const count = unavailable.length;
  return {
    status:
      count === 0
        ? 'Collection installed.'
        : `Collection installed with ${count} item${count === 1 ? '' : 's'} unavailable.`,
    unavailable,
  };
}
