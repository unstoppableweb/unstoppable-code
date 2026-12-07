import type { TurnDiffData } from './activity-panel';

/** A file panel comparison; content is never serialized into tab metadata. */
export interface FileDiffContext {
  path: string;
  repoId?: string;
  previousPath?: string;
  source: 'uncommitted' | 'committed' | 'combined' | 'turn';
  startTree?: string;
  endTree?: string;
  turnDiff?: TurnDiffData;
}
