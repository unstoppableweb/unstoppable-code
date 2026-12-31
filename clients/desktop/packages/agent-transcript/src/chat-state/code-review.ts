import type { TurnDiffData } from './activity-panel';

export interface FileDiffContext {
  path: string;
  repoId?: string;
  previousPath?: string;
  source: 'uncommitted' | 'committed' | 'combined' | 'turn';
  startTree?: string;
  endTree?: string;
  turnDiff?: TurnDiffData;
}
