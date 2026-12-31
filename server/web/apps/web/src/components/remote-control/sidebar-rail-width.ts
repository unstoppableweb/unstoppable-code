import { DEFAULT_SIDEBAR_WIDTH_PX } from '@canopy/protocol';

export const SIDEBAR_RAIL_DEFAULT_WIDTH = `${DEFAULT_SIDEBAR_WIDTH_PX}px`;

export const SIDEBAR_WIDTH_STORAGE_KEY = 'canopy.portal.worktree-panel-width';

export const SIDEBAR_WIDTH_RESTORED_VARIABLE =
  '--worktree-panel-width-restored';

export const SIDEBAR_RAIL_INITIAL_WIDTH = `var(${SIDEBAR_WIDTH_RESTORED_VARIABLE}, ${SIDEBAR_RAIL_DEFAULT_WIDTH})`;

export function buildSidebarWidthRestoreScript(minWidthPx: number): string {
  return `try{var w=parseInt(window.localStorage.getItem(${JSON.stringify(
    SIDEBAR_WIDTH_STORAGE_KEY,
  )})||'',10);if(isFinite(w)&&w>=${minWidthPx}){document.documentElement.style.setProperty(${JSON.stringify(
    SIDEBAR_WIDTH_RESTORED_VARIABLE,
  )},w+'px')}}catch(e){}`;
}
