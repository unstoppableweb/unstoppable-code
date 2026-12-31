import {
  CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT,
  CAPABILITY_SETUP_SUGGESTED_BOT_TEXT_MAX_LENGTH,
  CapabilitySetupSuggestedBotRefSchema,
  isBoundedCanopyJsonValue,
  type CapabilitySetupSuggestedBotItem,
  type CapabilitySetupSuggestedBotRef,
} from '@canopy/protocol/canopy-core';
import type {
  CapabilitySetupStore,
  OrganizationBotRecord,
  OrganizationBotViewer,
} from './service';

export function storedSuggestedBots(
  value: unknown,
): CapabilitySetupSuggestedBotRef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const refs: CapabilitySetupSuggestedBotRef[] = [];
  for (const entry of value) {
    const parsed = CapabilitySetupSuggestedBotRefSchema.safeParse(entry);
    if (!parsed.success) continue;
    const botId = parsed.data.botId.toLowerCase();
    if (seen.has(botId)) continue;
    seen.add(botId);
    refs.push({
      kind: parsed.data.kind,
      botId,
      shareVersion: parsed.data.shareVersion,
    });
  }
  return refs;
}

export function uniqueSuggestedBotRefs(
  refs: readonly CapabilitySetupSuggestedBotRef[],
): CapabilitySetupSuggestedBotRef[] {
  return storedSuggestedBots(refs);
}

const SUGGESTED_BOT_TEXT_SERIALIZED_MAX_LENGTH = 400;

function clip(text: string): string {
  let clipped = '';
  let serialized = 0;
  for (const character of text) {
    const size = JSON.stringify(character).length - 2;
    if (
      clipped.length + character.length >
        CAPABILITY_SETUP_SUGGESTED_BOT_TEXT_MAX_LENGTH ||
      serialized + size > SUGGESTED_BOT_TEXT_SERIALIZED_MAX_LENGTH
    )
      break;
    clipped += character;
    serialized += size;
  }
  return clipped;
}

export function suggestedBotItem(
  record: OrganizationBotRecord,
): CapabilitySetupSuggestedBotItem {
  return {
    ref: {
      kind: 'suggestedBot',
      botId: record.id,
      shareVersion: record.shareVersion,
    },
    name: clip(record.name),
    description: record.description === null ? null : clip(record.description),
    contentHash: record.contentHash,
  };
}

const fitsOlderReader = (block: object): boolean =>
  isBoundedCanopyJsonValue(block);

export function suggestedBotsBlock(items: CapabilitySetupSuggestedBotItem[]): {
  items: CapabilitySetupSuggestedBotItem[];
};
export function suggestedBotsBlock(
  items: CapabilitySetupSuggestedBotItem[],
  candidates: readonly CapabilitySetupSuggestedBotItem[],
  hiddenBotIds?: readonly string[],
): {
  items: CapabilitySetupSuggestedBotItem[];
  candidates: CapabilitySetupSuggestedBotItem[];
  hiddenBotIds?: string[];
};
export function suggestedBotsBlock(
  items: CapabilitySetupSuggestedBotItem[],
  candidates?: readonly CapabilitySetupSuggestedBotItem[],
  hiddenBotIds?: readonly string[],
):
  | { items: CapabilitySetupSuggestedBotItem[] }
  | {
      items: CapabilitySetupSuggestedBotItem[];
      candidates: CapabilitySetupSuggestedBotItem[];
      hiddenBotIds?: string[];
    } {
  if (candidates === undefined) return { items };
  const listed = new Set(items.map((item) => item.ref.botId));
  const hidden = [...new Set(hiddenBotIds ?? [])].filter((botId) =>
    listed.has(botId),
  );
  const block = {
    items,
    candidates: candidates.slice(
      0,
      CAPABILITY_SETUP_SUGGESTED_BOT_CANDIDATE_LIMIT,
    ),
    ...(hidden.length === 0 ? {} : { hiddenBotIds: hidden }),
  };
  while (block.candidates.length > 0 && !fitsOlderReader(block))
    block.candidates.pop();
  return block;
}

export async function describeSuggestedBots(
  store: Pick<CapabilitySetupStore, 'organizationBots'>,
  organizationId: number,
  viewer: OrganizationBotViewer,
  refs: readonly CapabilitySetupSuggestedBotRef[],
): Promise<CapabilitySetupSuggestedBotItem[]> {
  if (refs.length === 0) return [];
  const live = new Map(
    (await store.organizationBots(organizationId, viewer, refs)).map(
      (record) => [record.id, record],
    ),
  );
  return refs.flatMap((ref) => {
    const record = live.get(ref.botId);
    return record?.shareVersion === ref.shareVersion
      ? [suggestedBotItem(record)]
      : [];
  });
}

export async function staleSuggestedBots(
  store: Pick<CapabilitySetupStore, 'organizationBots'>,
  organizationId: number,
  viewer: OrganizationBotViewer,
  refs: readonly CapabilitySetupSuggestedBotRef[],
): Promise<string[]> {
  if (refs.length === 0) return [];
  const live = new Map(
    (await store.organizationBots(organizationId, viewer, refs)).map(
      (record) => [record.id, record.shareVersion],
    ),
  );
  return refs
    .filter((ref) => live.get(ref.botId) !== ref.shareVersion)
    .map((ref) => ref.botId);
}
