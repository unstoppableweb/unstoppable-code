import { randomUUID } from 'node:crypto';

interface SkillLinkMove {
  from: string;
  to: string | null;
  generation: number;
  at: number;
}

export interface SkillLinkCursor {
  readonly epoch: string;
  readonly generation: number;
}

const LOG_LIMIT = 256;
const moves: SkillLinkMove[] = [];
const epoch = randomUUID();
let generation = 0;

const stampNow = (): number => Number(process.hrtime.bigint() / 1000n);
let reachesFrom = stampNow();

export function skillLinkStamp(): number {
  return stampNow();
}

export function skillLinkCursorAtStamp(stamp: number): SkillLinkCursor {
  if (!Number.isSafeInteger(stamp) || stamp < reachesFrom || stamp > stampNow())
    return { epoch: `${epoch}:unreachable`, generation: 0 };
  let since = generation;
  for (let i = moves.length - 1; i >= 0 && moves[i].at >= stamp; i -= 1)
    since = moves[i].generation - 1;
  return { epoch, generation: since };
}

export function skillLinkGeneration(): number {
  return generation;
}

export function skillLinkCursor(): SkillLinkCursor {
  return { epoch, generation };
}

export function logSkillLinkMove(from: string, to: string | null): void {
  generation += 1;
  moves.push({ from, to, generation, at: stampNow() });
  if (moves.length > LOG_LIMIT) {
    const dropped = moves.shift();
    if (dropped) reachesFrom = Math.max(reachesFrom, dropped.at + 1);
  }
}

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
      live = false;
    }
  }
  return { path, live };
}
