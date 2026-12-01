import { DEFAULT_SIDEBAR_WIDTH_PX } from '@canopy/protocol';

// ---------------------------------------------------------------------------
// The signed-in rail's width, in ONE place.
//
// `/chat` and every other protected route mount the same `SidebarSurface`, and
// the user crosses between them by client-side navigation — the rail is one
// piece of chrome they watch, not two sidebars that happen to resemble each
// other. It had two independent widths (a resizable 28% on `/chat`, a fixed
// `w-72` everywhere else), so opening Account visibly snapped the nav narrower.
//
// The app-level frame is now the sole writer and the rail column the sole
// reader. The old route-specific resizable export no longer exists.
// ---------------------------------------------------------------------------

/**
 * Width both surfaces start at. Keep the two in sync by importing, not typing.
 *
 * A fixed 280px, the same opening width as the desktop sidebar: both read
 * `DEFAULT_SIDEBAR_WIDTH_PX` from the protocol package (desktop-shared's
 * `DEFAULT_SIDEBAR_WIDTH` is that same constant), so the two cannot drift. The
 * rail used to open at 28% of the viewport, which read ~450px on a wide
 * monitor and ~330px on a laptop while the desktop stayed at 280px on both.
 */
export const SIDEBAR_RAIL_DEFAULT_WIDTH = `${DEFAULT_SIDEBAR_WIDTH_PX}px`;

/** Where the frame keeps the width the user last dragged the rail to. */
export const SIDEBAR_WIDTH_STORAGE_KEY = 'canopy.portal.worktree-panel-width';

/**
 * Set on `<html>` before first paint by {@link buildSidebarWidthRestoreScript}
 * and read by the frame's initial width, so a resized rail opens at its width
 * in the server-rendered frame instead of snapping to it after hydration.
 */
export const SIDEBAR_WIDTH_RESTORED_VARIABLE =
  '--worktree-panel-width-restored';

/** The frame's initial width: the restored one, else the default. */
export const SIDEBAR_RAIL_INITIAL_WIDTH = `var(${SIDEBAR_WIDTH_RESTORED_VARIABLE}, ${SIDEBAR_RAIL_DEFAULT_WIDTH})`;

/**
 * An inline script for the document head of every page: copies a persisted
 * rail width (at least `minWidthPx`, the resize floor) to
 * {@link SIDEBAR_WIDTH_RESTORED_VARIABLE}. The rail's own `max-width: 50%`
 * applies the resize ceiling, as the drag does. Storage can be unavailable in
 * hardened contexts; the default width then stands.
 */
export function buildSidebarWidthRestoreScript(minWidthPx: number): string {
  return `try{var w=parseInt(window.localStorage.getItem(${JSON.stringify(
    SIDEBAR_WIDTH_STORAGE_KEY,
  )})||'',10);if(isFinite(w)&&w>=${minWidthPx}){document.documentElement.style.setProperty(${JSON.stringify(
    SIDEBAR_WIDTH_RESTORED_VARIABLE,
  )},w+'px')}}catch(e){}`;
}
