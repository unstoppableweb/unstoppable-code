import { randomUUID } from 'node:crypto';

/**
 * Renames and uninstalls since launch, so a share-link write that waited for
 * the skill lock lands on the name its skill has now (CAN-8020). In memory
 * only: ordered strictly by this process's monotonic sequence (`generation`)
 * and per-incarnation `epoch`, never host wall-clock time (CAN-9911 S5), so
 * backward clock adjustments cannot misorder moves and restarts invalidate
 * prior cursors.
 */
interface SkillLinkMove {
  from: string;
  /** Null when the skill was uninstalled. */
  to: string | null;
  generation: number;
  /** `skillLinkStamp()` once the move was final. */
  at: number;
}

/** Monotonic move-log cursor bound to one process incarnation. */
export interface SkillLinkCursor {
  readonly epoch: string;
  readonly generation: number;
}

const LOG_LIMIT = 256;
const moves: SkillLinkMove[] = [];
const epoch = randomUUID();
let generation = 0;

/*
 * CAN-9911: the store's writer (core-daemon) logs the moves, while the share
 * flows that read a skill run in Electron main, so a cursor must mean the
 * same in both processes. A stamp is the host's monotonic clock in
 * microseconds (libuv hrtime: CLOCK_MONOTONIC / mach / QPC), which every
 * process on the host shares and which wall-clock adjustments never move.
 */
const stampNow = (): number => Number(process.hrtime.bigint() / 1000n);
/** Stamps before this are past the log: moves made then are not known. */
let reachesFrom = stampNow();

/** A host-wide monotonic stamp, captured before a skill is read by name. */
export function skillLinkStamp(): number {
  return stampNow();
}

/**
 * The cursor, in this process's log, for a stamp another process on this
 * host captured: every move logged at or after the stamp is followed. A
 * stamp from before this log began (the writer restarted since), from
 * before the oldest move it still holds, or from the future is not live.
 */
export function skillLinkCursorAtStamp(stamp: number): SkillLinkCursor {
  if (!Number.isSafeInteger(stamp) || stamp < reachesFrom || stamp > stampNow())
    return { epoch: `${epoch}:unreachable`, generation: 0 };
  let since = generation;
  for (let i = moves.length - 1; i >= 0 && moves[i].at >= stamp; i -= 1)
    since = moves[i].generation - 1;
  return { epoch, generation: since };
}

/** Current process incarnation identifier for monotonic link cursors. */
export function skillLinkEpoch(): string {
  return epoch;
}

/** Capture before the first read of a skill by name, for its link write. */
export function skillLinkGeneration(): number {
  return generation;
}

/** Capture an epoch-bound monotonic cursor before reading a skill by name. */
export function skillLinkCursor(): SkillLinkCursor {
  return { epoch, generation };
}

/** Called under the skill lock, once the move is final. */
export function logSkillLinkMove(from: string, to: string | null): void {
  generation += 1;
  moves.push({ from, to, generation, at: stampNow() });
  if (moves.length > LOG_LIMIT) {
    const dropped = moves.shift();
    if (dropped) reachesFrom = Math.max(reachesFrom, dropped.at + 1);
  }
}

/**
 * The names `localId`, read at cursor/generation `since`, has held since,
 * ending with the one it holds now. Not `live` when `since` comes from a
 * different incarnation (`epoch` mismatch or `since > generation`), when it
 * was uninstalled at the last name, when a name it left was taken again, or
 * when the log no longer reaches back that far.
 */
export function walkSkillLinkMoves(
  localId: string,
  since: number | SkillLinkCursor,
): { path: string[]; live: boolean } {
  const path = [localId];
  if (typeof since !== 'number' && since.epoch !== epoch) {
    return { path, live: false };
  }
  const sinceGeneration = typeof since === 'number' ? since : since.generation;
  if (
    !Number.isSafeInteger(sinceGeneration) ||
    sinceGeneration < 0 ||
    sinceGeneration > generation
  ) {
    return { path, live: false };
  }
  // Past the log's reach no new link is made; the walk still follows the
  // moves the log has.
  let live = moves.length === 0 || sinceGeneration >= moves[0].generation - 1;
  for (const move of moves) {
    if (move.generation <= sinceGeneration) continue;
    const name = path[path.length - 1];
    if (move.from === name) {
      if (move.to === null) return { path, live: false };
      path.push(move.to);
    } else if (
      path.some((left) => left !== name && [move.from, move.to].includes(left))
    ) {
      // Still followed, so the walk ends at the name the skill holds now.
      live = false;
    }
  }
  return { path, live };
}

/** `walkSkillLinkMoves`' path when it is live; otherwise undefined. */
function skillLinkPath(
  localId: string,
  since: number | SkillLinkCursor,
): string[] | undefined {
  const walk = walkSkillLinkMoves(localId, since);
  return walk.live ? walk.path : undefined;
}

/** The name `localId`, read at cursor/generation `since`, holds now. */
export function followSkillLinkMoves(
  localId: string,
  since: number | SkillLinkCursor,
): string | undefined {
  const path = skillLinkPath(localId, since);
  return path?.[path.length - 1];
}
