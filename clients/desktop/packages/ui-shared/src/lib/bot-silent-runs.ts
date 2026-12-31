/**
 * A custom Bot's silent turns (BOTS-05, BOTS-09), shared by the desktop
 * transcript and the shared one the web uses (CAN-8412). A run of finished
 * turns whose reply was `[SILENCE]` to background input folds into one line;
 * a silent reply to a person's own message shows in full with its note.
 */

/** A run of consecutive silent background turns, folded into one line. */
export interface BotSilentRun {
  /** The first turn's user message ID; the fold line renders there. */
  readonly headId: string;
  /** Every turn in the run, oldest first, by user message ID. */
  readonly memberIds: readonly string[];
}

/** The parts of a reply message the silent rules read. */
export interface BotSilentReply {
  readonly role: string;
  readonly silent?: boolean;
  readonly silentInput?: 'person' | 'background';
}

/** One transcript turn as the silent rules see it. */
export interface BotSilentTurn {
  /** The turn's user message ID. */
  readonly id: string;
  readonly complete: boolean;
  readonly replies: readonly BotSilentReply[];
}

/** Whether a finished turn's reply was `[SILENCE]` to background input. */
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

/**
 * The silent runs among transcript items, keyed by each member turn's user
 * message ID (every member of one run maps to the same object). `turnOf`
 * returns null for an item that is not a turn; any item that is not a
 * silent background turn, a standalone message included, ends a run.
 */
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
