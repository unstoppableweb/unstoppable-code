export interface WorkAreaRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkAreaDisplayScreen {
  getDisplayMatching(rect: WorkAreaRectangle): {
    workArea: WorkAreaRectangle;
  };
  getPrimaryDisplay(): {
    workArea: WorkAreaRectangle;
  };
}

export const DEFAULT_WINDOW_WIDTH = 1400;
export const APP_ADVISOR_MIN_WIDTH = 360;
export const APP_ADVISOR_PAINT_WAIT_MS = 500;
export const WORKTREE_BRANCH_ENROLLMENT_FALLBACK_MS = 5_000;
export const MAIN_WINDOW_MIN_SIZE = { width: 800, height: 500 };
export const APP_ADVISOR_MIN_SIZE = {
  width: APP_ADVISOR_MIN_WIDTH,
  height: 420,
};

export function resolveWorkAreaForBounds(
  bounds: WorkAreaRectangle | null,
  displayScreen: WorkAreaDisplayScreen,
): WorkAreaRectangle {
  return bounds
    ? displayScreen.getDisplayMatching(bounds).workArea
    : displayScreen.getPrimaryDisplay().workArea;
}
