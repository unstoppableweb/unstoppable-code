/**
 * A cloud chat's delegation cards with their current snapshots (CAN-6303).
 * A cloud transcript keeps each delegation's first card, the Delegate Task
 * call's answer, so views that read cards from messages (the background
 * tray, the Subagents tree) read the web core's current snapshot over it.
 */
import { overlayManagedDelegationSnapshot } from '@canopy/ui-app';
import {
  isAgentDelegationCardData,
  type AgentDelegationCardData,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The ids of the delegates the messages' cards name, once each, in one string. */
export function managedDelegationIdsKey(
  messages: readonly { readonly parts?: unknown }[],
): string {
  const ids = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (
        isRecord(part) &&
        part.kind === 'agent' &&
        isRecord(part.data) &&
        isAgentDelegationCardData(part.data.delegation)
      )
        ids.add(part.data.delegation.delegationId);
    }
  }
  return Array.from(ids).join('\n');
}

/** A delegation card part's card and its data, or null for another part. */
function delegationCardPart(part: unknown): {
  readonly card: AgentDelegationCardData;
  readonly data: Record<string, unknown>;
} | null {
  if (!isRecord(part) || part.kind !== 'agent' || !isRecord(part.data))
    return null;
  const card = part.data.delegation;
  return isAgentDelegationCardData(card) ? { card, data: part.data } : null;
}

/** A card's steps as the tray reads them: each tool call's id, name and input size. */
function stepsSignature(data: Record<string, unknown>): unknown[] {
  if (!Array.isArray(data.subBlocks)) return [];
  return data.subBlocks.map((sub: unknown) => {
    if (!isRecord(sub) || !isRecord(sub.data)) return null;
    const input = sub.data.input;
    return [
      sub.kind,
      sub.data.toolUseId ?? null,
      sub.data.toolName ?? sub.data.name ?? null,
      typeof input === 'string'
        ? input.length
        : (JSON.stringify(input)?.length ?? 0),
    ];
  });
}

/**
 * What the background tray reads from the messages' delegation cards, in one
 * string: each whole card (its prompt, fixed for a delegation, by length) and
 * its steps. A streamed token changes none of it, so a live transcript's view
 * re-reads the cards only when one appears or changes (CAN-6788).
 */
export function delegationCardsSignature(
  messages: readonly RemoteControlChatMessage[],
): string {
  const keys: string[] = [];
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      const found = delegationCardPart(part);
      if (found === null) continue;
      const { card, data } = found;
      keys.push(
        JSON.stringify([
          { ...card, prompt: card.prompt.length },
          stepsSignature(data),
        ]),
      );
    }
  }
  return keys.join('\n');
}

/**
 * The messages' delegation cards alone: each message that has one, with
 * only its card parts, so a view can add a live turn's delegates to a
 * snapshot that doesn't have that turn yet (CAN-6788).
 */
export function delegationCardMessages(
  messages: readonly RemoteControlChatMessage[],
): readonly RemoteControlChatMessage[] {
  const cards: RemoteControlChatMessage[] = [];
  for (const message of messages) {
    const parts = message.parts?.filter(
      (part) => delegationCardPart(part) !== null,
    );
    if (parts !== undefined && parts.length > 0)
      cards.push({ ...message, text: '', parts });
  }
  return cards;
}

/** A card part's data with its current snapshot; undefined when unchanged. */
function currentCardData(
  data: unknown,
  snapshots: ReadonlyMap<string, AgentDelegationSnapshot>,
): Record<string, unknown> | undefined {
  if (!isRecord(data) || !isAgentDelegationCardData(data.delegation))
    return undefined;
  const live = snapshots.get(data.delegation.delegationId);
  if (live === undefined) return undefined;
  return {
    ...data,
    delegation: overlayManagedDelegationSnapshot(data.delegation, live),
  };
}

/**
 * The messages with each card's current snapshot, for views that read cards
 * from messages (the background tray). The same array when no card changed.
 */
export function withCurrentDelegations(
  messages: readonly RemoteControlChatMessage[],
  snapshots: ReadonlyMap<string, AgentDelegationSnapshot>,
): readonly RemoteControlChatMessage[] {
  if (snapshots.size === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    let touched = false;
    const parts = message.parts?.map((part): RemoteControlChatPart => {
      if (part.kind !== 'agent') return part;
      const data = currentCardData(part.data, snapshots);
      if (data === undefined) return part;
      touched = true;
      return { ...part, data };
    });
    if (!touched) return message;
    changed = true;
    return { ...message, parts };
  });
  return changed ? next : messages;
}

/** As `withCurrentDelegations`, for the shell's message views (the tree). */
export function withCurrentDelegationViews<
  View extends { readonly parts?: unknown },
>(
  messages: readonly View[],
  snapshots: ReadonlyMap<string, AgentDelegationSnapshot>,
): readonly View[] {
  if (snapshots.size === 0) return messages;
  let changed = false;
  const next = messages.map((message): View => {
    if (!Array.isArray(message.parts)) return message;
    let touched = false;
    const parts: unknown[] = message.parts.map((part: unknown): unknown => {
      if (!isRecord(part) || part.kind !== 'agent') return part;
      const data = currentCardData(part.data, snapshots);
      if (data === undefined) return part;
      touched = true;
      return { ...part, data };
    });
    if (!touched) return message;
    changed = true;
    return { ...message, parts };
  });
  return changed ? next : messages;
}
