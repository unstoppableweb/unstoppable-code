const FILE_TREE_WIDTH_KEY = 'canopy.codeReview.fileTreeWidth.v1';
const DEFAULT_FILE_TREE_WIDTH = 260;
const MIN_FILE_TREE_WIDTH = 180;
const MAX_FILE_TREE_WIDTH = 560;

export function clampCodeReviewFileTreeWidth(value: number): number {
  return Math.min(MAX_FILE_TREE_WIDTH, Math.max(MIN_FILE_TREE_WIDTH, value));
}

export function loadCodeReviewFileTreeWidth(): number {
  try {
    const raw = localStorage.getItem(FILE_TREE_WIDTH_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return clampCodeReviewFileTreeWidth(parsed);
      }
    }
  } catch {}
  return DEFAULT_FILE_TREE_WIDTH;
}

export function saveCodeReviewFileTreeWidth(value: number): void {
  try {
    localStorage.setItem(
      FILE_TREE_WIDTH_KEY,
      String(clampCodeReviewFileTreeWidth(value)),
    );
  } catch {}
}

export function normalizeRepoKey(repoId: string | undefined): string {
  return repoId === undefined || repoId === 'default' ? '' : repoId;
}
