import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';

export { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';

export type InterruptedTurns = NonNullable<
  PersistedChatTab['interruptedTurns']
>;

export function withInterruptedTurn(
  turns: InterruptedTurns | undefined,
  userMessageId: string,
): InterruptedTurns {
  return { ...turns, [userMessageId]: turns?.[userMessageId] ?? {} };
}

export function succeedInterruptedTurns(
  turns: InterruptedTurns | undefined,
  userMessageId: string,
  resumes: boolean,
  resumesUserMessageId?: string,
): { turns: InterruptedTurns | undefined; abandoned: string[] } {
  if (!turns) return { turns, abandoned: [] };
  const abandoned: string[] = [];
  let next: InterruptedTurns | undefined;
  for (const [id, turn] of Object.entries(turns)) {
    if (id === userMessageId || turn.resumedBy || turn.abandoned) continue;
    next ??= { ...turns };
    if (resumes && (!resumesUserMessageId || resumesUserMessageId === id))
      next[id] = { resumedBy: userMessageId };
    else {
      next[id] = { abandoned: true };
      abandoned.push(id);
    }
  }
  return { turns: next ?? turns, abandoned };
}

export function succeedByAcceptedMessage(
  tab: Pick<PersistedChatTab, 'messages' | 'interruptedTurns'>,
  userMessageId: string,
): ReturnType<typeof succeedInterruptedTurns> {
  const resume = tab.messages.find(
    ({ id }) => id === userMessageId,
  )?.autoResume;
  return succeedInterruptedTurns(
    tab.interruptedTurns,
    userMessageId,
    resume !== undefined,
    resume?.resumesUserMessageId,
  );
}

export function resolveTurnSuccession(
  turns: InterruptedTurns | undefined,
  userMessageId: string,
): { userMessageId: string; awaitingResume: boolean; abandoned: boolean } {
  let current = userMessageId;
  const seen = new Set<string>();
  for (;;) {
    const turn = turns?.[current];
    if (!turn || seen.has(current)) {
      return {
        userMessageId: current,
        awaitingResume: false,
        abandoned: false,
      };
    }
    seen.add(current);
    if (turn.abandoned) {
      return { userMessageId: current, awaitingResume: false, abandoned: true };
    }
    if (!turn.resumedBy) {
      return { userMessageId: current, awaitingResume: true, abandoned: false };
    }
    current = turn.resumedBy;
  }
}

export function resumedTurns(
  turns: InterruptedTurns | undefined,
  userMessageId: string,
): string[] {
  const chain: string[] = [];
  let current = userMessageId;
  for (;;) {
    const previous = Object.entries(turns ?? {}).find(
      ([id, turn]) => turn.resumedBy === current && !chain.includes(id),
    )?.[0];
    if (!previous || previous === userMessageId) return chain;
    chain.push(previous);
    current = previous;
  }
}
