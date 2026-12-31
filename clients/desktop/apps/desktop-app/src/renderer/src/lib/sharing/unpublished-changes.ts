import type {
  SharedCollectionDetail,
  SharedCollectionItem,
  SharedCollectionWriteItem,
} from '@canopy/protocol/collections';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { SharedAgentDetail } from '@canopy/execution-engine/types/agent-models';
import type {
  ChatTabPluginSelections,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { SharedCollectionConversionResult } from '@canopy/desktop-shared/collections/shared-collection-payload';
import { sha256Hex } from './content-hash';

/**
 * Whether a resource's local copy differs from the copy its audience has, as
 * the `unpublishedChanges` fact `deriveExistingShare` takes (CAN-8242). Each
 * resource compares the shared version the way the cloud computes it.
 *
 * Most of these cover only the resource's own document: a pipeline's YAML,
 * an agent's definition, a collection's list. What a package ships with it
 * (a skill a pipeline calls, a plugin's files) isn't hashed, so a match can't
 * vouch for it. Those report only a difference and leave the fact absent on
 * a match, which keeps Publish update offered.
 */
export type UnpublishedChangesFact = { readonly unpublishedChanges?: boolean };

/** `true` when both hashes are known and differ; otherwise nothing. */
export function unpublishedWhenDifferent(
  local: string | null | undefined,
  shared: string | null | undefined,
): UnpublishedChangesFact {
  return local !== null &&
    local !== undefined &&
    shared !== null &&
    shared !== undefined &&
    local !== shared
    ? { unpublishedChanges: true }
    : {};
}

/**
 * A plugin share is a registry entry (its reference, name and description);
 * the plugin itself stays at its source. The cloud stores the name trimmed and
 * the description as sent. The entry is the whole shared version, so a match
 * says nothing is left to publish, unless the public link still pins an
 * older entry: then Publish update must stay offered, so the fact is left
 * unknown and the panel's stale-link state decides.
 */
export function pluginUnpublishedChanges(
  local: {
    readonly name: string;
    readonly description?: string | null;
    readonly refKey?: string;
  },
  shared: {
    readonly name: string;
    readonly description: string | null;
    readonly refKey?: string;
    readonly publicShare?: { readonly upToDate: boolean } | null;
  },
): UnpublishedChangesFact {
  if (
    local.name.trim() !== shared.name ||
    (local.description ?? null) !== shared.description ||
    // An older share named the plugin otherwise (CAN-10032).
    (local.refKey !== undefined &&
      shared.refKey !== undefined &&
      local.refKey !== shared.refKey)
  )
    return { unpublishedChanges: true };
  return shared.publicShare?.upToDate === false
    ? {}
    : { unpublishedChanges: false };
}

/**
 * A model preset's shared version is its document (`serializeSharedAgentForHash`,
 * the bytes the cloud hashes) plus any package it ships. The hash leaves out
 * plugin pins and package files, so a match vouches for the whole version only
 * when there is neither: the preset selects no plugins, skills or collections,
 * and the share has no package (CAN-10117). Then a match is `false`, and the
 * dialog offers no Publish update. Any other match stays unknown.
 *
 * Accepted gap: the package analysis also scans the instructions, so a local
 * skill made after a package-free share and invoked by unchanged instructions
 * would make a package that a match reports as published.
 */
export function agentUnpublishedChanges(
  local: {
    readonly contentHash: string | null;
    readonly pluginSelections: ChatTabPluginSelections;
  },
  shared: Pick<
    SharedAgentDetail,
    'contentHash' | 'package' | 'distributionMode' | 'publicShare'
  >,
): UnpublishedChangesFact {
  const fact = unpublishedWhenDifferent(local.contentHash, shared.contentHash);
  if (fact.unpublishedChanges === true || local.contentHash === null)
    return fact;
  const selections = normalizePluginSelections(local.pluginSelections);
  const selectsNothing =
    selections.collectionIds.length === 0 &&
    selections.skillRefs.length === 0 &&
    selections.pluginRefs.length === 0 &&
    (selections.mcpServerRefs?.length ?? 0) === 0 &&
    (selections.mcpHttpAuthPreferences?.length ?? 0) === 0;
  const sharesNoPackage =
    shared.package === undefined && shared.distributionMode !== 'package';
  if (!selectsNothing || !sharesNoPackage) return {};
  // A stale public link still has its own copy to publish.
  return shared.publicShare?.upToDate === false
    ? {}
    : { unpublishedChanges: false };
}

/**
 * Main records the automation's hash when a share lands. It only describes
 * the copy the cloud still has when no one republished since: another
 * editor's update leaves it unknown.
 */
export function automationUnpublishedChanges(
  localHash: string | null,
  remote: ScheduledActivity['remote'],
  sharedContentHash: string,
): UnpublishedChangesFact {
  if (remote?.contentHash !== sharedContentHash) return {};
  return unpublishedWhenDifferent(localHash, remote.localContentHash);
}

type CollectionVersionItem =
  | {
      readonly type: 'custom_skill';
      readonly contentHash: string | null;
      readonly required: boolean;
    }
  | { readonly ref: string; readonly required: boolean };

function collectionVersionKey(
  name: string,
  description: string,
  items: readonly CollectionVersionItem[],
): string {
  return stableStringify({
    name: name.trim(),
    description: description.trim(),
    items,
  });
}

/**
 * A skill or plugin entry as its normalized reference, so the casing and
 * spelling the cloud normalizes away don't read as a change.
 */
function referenceItem(
  item: ShareablePluginRef & { readonly required?: boolean | undefined },
): CollectionVersionItem {
  return {
    ref: getShareablePluginRefKey(item),
    required: item.required === true,
  };
}

/**
 * The shared collection's version: its name, description and items in order,
 * with each custom skill as the hash of its SKILL.md. The cloud stores a new
 * custom skill under its own id and name, so ids and names don't count.
 */
export function sharedCollectionVersion(
  detail: Pick<SharedCollectionDetail, 'collection'>,
): string {
  const { name, description, items } = detail.collection;
  return collectionVersionKey(
    name,
    description,
    items.map(
      (item: SharedCollectionItem): CollectionVersionItem =>
        item.type === 'custom_skill'
          ? {
              type: 'custom_skill',
              contentHash: item.contentHash,
              required: item.required === true,
            }
          : referenceItem(item),
    ),
  );
}

/**
 * The same version for the payload a share would send. A draft custom skill
 * is hashed from the SKILL.md it carries.
 */
export async function localCollectionVersion(
  payload: Pick<SharedCollectionConversionResult, 'customSkills' | 'document'>,
): Promise<string> {
  const draftHashes = new Map(
    await Promise.all(
      payload.customSkills.map(
        async (skill): Promise<[string, string]> => [
          skill.clientKey,
          await sha256Hex(skill.rawSkill),
        ],
      ),
    ),
  );
  const { name, description = '', items } = payload.document;
  return collectionVersionKey(
    name,
    description,
    items.map(
      (item: SharedCollectionWriteItem): CollectionVersionItem =>
        item.type !== 'custom_skill'
          ? referenceItem(item)
          : {
              type: 'custom_skill',
              contentHash:
                'clientKey' in item
                  ? (draftHashes.get(item.clientKey) ?? null)
                  : item.contentHash,
              required: item.required === true,
            },
    ),
  );
}
