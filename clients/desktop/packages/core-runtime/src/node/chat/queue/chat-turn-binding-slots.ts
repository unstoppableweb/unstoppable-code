import type { ChatTurnStateScope } from './chat-turn-state-handoff';
import { getChatTurnOwnership } from './chat-turn-ownership';

const MAX_BOUND_INPUTS = 64;

const reservations = new Map<
  string,
  { turnId: string | undefined; inputIds: Set<string> }
>();

function scopeKey(scope: ChatTurnStateScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);
}

function currentSlots(scope: ChatTurnStateScope): {
  taken: Set<string>;
  reserved: Set<string>;
} {
  const turn = getChatTurnOwnership().getSnapshot(scope).receipt?.state.current;
  const key = scopeKey(scope);
  let entry = reservations.get(key);
  if (!entry || (entry.turnId !== undefined && entry.turnId !== turn?.id)) {
    entry = { turnId: turn?.id, inputIds: new Set() };
    reservations.set(key, entry);
  }
  entry.turnId ??= turn?.id;
  return {
    taken: new Set([...(turn?.inputIds ?? []), ...Array.from(entry.inputIds)]),
    reserved: entry.inputIds,
  };
}

export function reserveTurnBindingSlot(
  scope: ChatTurnStateScope,
  inputId: string,
): boolean {
  const { taken, reserved } = currentSlots(scope);
  if (!taken.has(inputId) && taken.size >= MAX_BOUND_INPUTS) return false;
  reserved.add(inputId);
  return true;
}

export function releaseTurnBindingSlot(
  scope: ChatTurnStateScope,
  inputId: string,
): void {
  reservations.get(scopeKey(scope))?.inputIds.delete(inputId);
}

export function isCurrentTurnBindingFull(scope: ChatTurnStateScope): boolean {
  return currentSlots(scope).taken.size >= MAX_BOUND_INPUTS;
}

export function resetTurnBindingSlotsForTests(): void {
  reservations.clear();
}
