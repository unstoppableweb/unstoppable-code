import type { ChangedFileInfo, TurnDiffTreeRef } from '../changed-files';

export interface TurnDiffData {
  files: ChangedFileInfo[];
  totalInsertions: number;
  totalDeletions: number;
  capturedAt: number;
  treeRefs?: TurnDiffTreeRef[];
}
