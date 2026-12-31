export interface BotSilentRun {
  readonly headId: string;
  readonly memberIds: readonly string[];
}

export interface BotSilentReply {
  readonly role: string;
  readonly silent?: boolean;
  readonly silentInput?: 'person' | 'background';
}

export interface BotSilentTurn {
  readonly id: string;
  readonly complete: boolean;
  readonly replies: readonly BotSilentReply[];
}

export function isSilentBackgroundReply(turn: BotSilentTurn): boolean {
  return (
    turn.complete &&
    turn.replies.some(
      (reply) =>
        reply.role === 'assistant' &&
        reply.silent === true &&
        reply.silentInput !== 'person',
    )
  );
}

export function findSilentRuns<T>(
  items: readonly T[],
  turnOf: (item: T) => BotSilentTurn | null,
): ReadonlyMap<string, BotSilentRun> {
  const runs = new Map<string, BotSilentRun>();
  let members: string[] = [];
  const close = (): void => {
    const headId = members[0];
    if (headId !== undefined) {
      const run: BotSilentRun = { headId, memberIds: members };
      for (const id of members) runs.set(id, run);
    }
    members = [];
  };
  for (const item of items) {
    const turn = turnOf(item);
    if (turn !== null && isSilentBackgroundReply(turn)) {
      members.push(turn.id);
    } else {
      close();
    }
  }
  close();
  return runs;
}
