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
/** How long the floating panel waits for its page to paint before showing. */
export const APP_ADVISOR_PAINT_WAIT_MS = 500;
// Matches the deferred startup tasks' delay.
export const WORKTREE_BRANCH_ENROLLMENT_FALLBACK_MS = 5_000;
/**
 * Window minimums at 100% interface scale. The live minimum is
 * `base × zoom` (`lib/ui-zoom.ts`), so the renderer's CSS-px layout floors
 * still fit at every scale.
 */
export const MAIN_WINDOW_MIN_SIZE = { width: 800, height: 500 };
export const APP_ADVISOR_MIN_SIZE = {
  width: APP_ADVISOR_MIN_WIDTH,
  height: 420,
};

/**
 * The work area of the display a window is about to open on: the one
 * matching its persisted bounds, or the primary display for a fresh window.
 */
export function resolveWorkAreaForBounds(
  bounds: WorkAreaRectangle | null,
  displayScreen: WorkAreaDisplayScreen,
): WorkAreaRectangle {
  return bounds
    ? displayScreen.getDisplayMatching(bounds).workArea
    : displayScreen.getPrimaryDisplay().workArea;
}
