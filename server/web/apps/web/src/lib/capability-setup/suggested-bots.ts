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

/**
 * An organization's suggested Bots (CAN-9817). A suggestion names a Bot shared
 * with the whole organization; it installs nothing and grants nothing.
 *
 * Rule S: a suggestion counts only while its Bot is still shared with the
 * organization at the share version it was approved under. The database bumps
 * the version on every audience change, whichever server made it, and the one
 * Bot read (`CapabilitySetupStore.organizationBots`) matches it. So a stopped,
 * moved or re-shared Bot is never served from an old suggestion, and nothing
 * has to delete a stored ref for that to hold.
 */

/**
 * The stored refs, each kept or dropped on its own, without repeats. A Bot id
 * is a UUID in any case on the wire; it is lowercased here, as the database
 * returns it, before it is compared, looked up or saved.
 */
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

/**
 * The JSON-escaped characters a served name or description may take. Twenty
 * items at this size stay well inside the 32,768-character budget an older
 * reader allows the block it does not know (rule 3).
 */
const SUGGESTED_BOT_TEXT_SERIALIZED_MAX_LENGTH = 400;

/**
 * Clips whole characters to the wire's length and to the serialized budget,
 * so text JSON escapes (quotes, control characters) cannot outgrow it.
 */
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

/** Whether a reader from before suggestions accepts the block as unknown JSON. */
const fitsOlderReader = (block: object): boolean =>
  isBoundedCanopyJsonValue(block);

/**
 * The `suggestedBots` block of a defaults result (rule 3). A reader from
 * before suggestions accepts the unknown block only as bounded JSON, so every
 * result builder goes through here: the items are kept whole (their clipped
 * text bounds them) and candidates are dropped from the end until it fits.
 */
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
  // Rule R (CAN-9818): a hide counts only for a Bot listed in `items`, so a
  // hide of a Bot no longer suggested is never served. Kept before the fit,
  // like the items: at most one id per item.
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
    // Absent when none, as from a server from before Hide.
    ...(hidden.length === 0 ? {} : { hiddenBotIds: hidden }),
  };
  while (block.candidates.length > 0 && !fitsOlderReader(block))
    block.candidates.pop();
  return block;
}

/**
 * The refs as `viewer` sees them, in order: only Bots still shared with the
 * organization at the ref's share version (rule S), and none once `viewer` is
 * not a member (rule K).
 */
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

/**
 * The Bots in `refs` that are not shared with the whole organization at the
 * ref's share version now (rule S). An admin's list must name only live
 * shares, so a stale page, or a ref from before a share stopped or moved,
 * never turns an old suggestion back on. A share that stops after this read
 * bumps the version, so the stored ref is already dead; no lock is needed.
 */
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
