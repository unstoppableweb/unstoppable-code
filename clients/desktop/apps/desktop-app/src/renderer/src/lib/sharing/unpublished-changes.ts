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

export type UnpublishedChangesFact = { readonly unpublishedChanges?: boolean };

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
    (local.refKey !== undefined &&
      shared.refKey !== undefined &&
      local.refKey !== shared.refKey)
  )
    return { unpublishedChanges: true };
  return shared.publicShare?.upToDate === false
    ? {}
    : { unpublishedChanges: false };
}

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
  return shared.publicShare?.upToDate === false
    ? {}
    : { unpublishedChanges: false };
}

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

function referenceItem(
  item: ShareablePluginRef & { readonly required?: boolean | undefined },
): CollectionVersionItem {
  return {
    ref: getShareablePluginRefKey(item),
    required: item.required === true,
  };
}

export function sharedCollectionVersion(
  detail: Pick<SharedCollectionDetail, 'collection'>,
): string {
  const { name, description, items } = detail.collection;
  return collectionVersionKey(
    name,
    description,
    items.map((item: SharedCollectionItem): CollectionVersionItem =>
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

export async function localCollectionVersion(
  payload: Pick<SharedCollectionConversionResult, 'customSkills' | 'document'>,
): Promise<string> {
  const draftHashes = new Map(
    await Promise.all(
      payload.customSkills.map(async (skill): Promise<[string, string]> => [
        skill.clientKey,
        await sha256Hex(skill.rawSkill),
      ]),
    ),
  );
  const { name, description = '', items } = payload.document;
  return collectionVersionKey(
    name,
    description,
    items.map((item: SharedCollectionWriteItem): CollectionVersionItem =>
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
