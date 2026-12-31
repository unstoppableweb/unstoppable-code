import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { isActiveEffect } from './format';
import { primaryEffects, type JournalCommit } from './replay';

export const ACTIVE_TURN_JOURNAL_FACTOR = 8;

const rowBytes = new WeakMap<PersistedChatMessage, number>();

export function activeRowBytes(message: PersistedChatMessage): number {
  let bytes = rowBytes.get(message);
  if (bytes === undefined) {
    bytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
    rowBytes.set(message, bytes);
  }
  return bytes;
}

export function journalCheckpointDue(
  journalBytes: number,
  thresholdBytes: number,
  activeBytes: number,
): boolean {
  return (
    journalBytes >=
    Math.max(thresholdBytes, ACTIVE_TURN_JOURNAL_FACTOR * activeBytes)
  );
}

export interface ActiveTurnDelta {
  transcriptRevision: number;
  order: string[];
  changed: PersistedChatMessage[];
}

export function activeTurnDelta(
  records: readonly JournalCommit[],
  chatId: string,
  since: number,
  current: {
    messages: readonly PersistedChatMessage[];
    transcriptRevision: number;
  },
  baseRevision: number,
): ActiveTurnDelta | undefined {
  if (!Number.isSafeInteger(since) || since > current.transcriptRevision)
    return undefined;
  const changed = new Set<string>();
  let reached = since === current.transcriptRevision;
  for (let index = records.length - 1; index >= 0 && !reached; index -= 1) {
    const record = records[index];
    const effects = primaryEffects(record);
    for (let at = effects.length - 1; at >= 0; at -= 1) {
      const effect = effects[at];
      if (effect.chatId !== chatId) continue;
      if (!isActiveEffect(effect) || effect.transcriptRevision === undefined)
        return undefined;
      if (effect.transcriptRevision <= since) {
        if (effect.transcriptRevision !== since) return undefined;
        reached = true;
        break;
      }
      if (effect.kind !== 'active-upsert') return undefined;
      for (const message of effect.messages) changed.add(message.id);
    }
  }
  if (!reached && since !== baseRevision) return undefined;
  return {
    transcriptRevision: current.transcriptRevision,
    order: current.messages.map((message) => message.id),
    changed: structuredClone(
      current.messages.filter((message) => changed.has(message.id)),
    ),
  };
}
