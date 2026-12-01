/**
 * Renames and uninstalls since launch, so a share-link write that waited for
 * the skill lock lands on the name its skill has now (CAN-8020). In memory
 * only: a write never outlives the process that captured its generation.
 */
interface SkillLinkMove {
  from: string;
  /** Null when the skill was uninstalled. */
  to: string | null;
  generation: number;
}

const LOG_LIMIT = 256;
const moves: SkillLinkMove[] = [];
let generation = 0;

/** Capture before the first read of a skill by name, for its link write. */
export function skillLinkGeneration(): number {
  return generation;
}

/** Called under the skill lock, once the move is final. */
export function logSkillLinkMove(from: string, to: string | null): void {
  generation += 1;
  moves.push({ from, to, generation });
  if (moves.length > LOG_LIMIT) moves.shift();
}

/**
 * The names `localId`, read at generation `since`, has held since, ending
 * with the one it holds now. Not `live` when it was uninstalled at the last
 * name, when a name it left was taken again, or when the log no longer
 * reaches back that far (then it follows only the moves the log still has).
 */
export function walkSkillLinkMoves(
  localId: string,
  since: number,
): { path: string[]; live: boolean } {
  const path = [localId];
  // Past the log's reach no new link is made; the walk still follows the
  // moves the log has.
  let live = moves.length === 0 || since >= moves[0].generation - 1;
  for (const move of moves) {
    if (move.generation <= since) continue;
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
function skillLinkPath(localId: string, since: number): string[] | undefined {
  const walk = walkSkillLinkMoves(localId, since);
  return walk.live ? walk.path : undefined;
}

/** The name `localId`, read at generation `since`, holds now. */
export function followSkillLinkMoves(
  localId: string,
  since: number,
): string | undefined {
  const path = skillLinkPath(localId, since);
  return path?.[path.length - 1];
}
