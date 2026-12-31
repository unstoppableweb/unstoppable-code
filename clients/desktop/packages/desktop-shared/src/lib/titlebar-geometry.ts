export const TITLEBAR_ROW_HEIGHT_PX = 40;

export const TITLEBAR_ROW_PADDING_TOP_PX = 6;

export const TITLEBAR_ROW_CENTER_PX =
  (TITLEBAR_ROW_PADDING_TOP_PX + TITLEBAR_ROW_HEIGHT_PX) / 2;

export const TITLEBAR_TOGGLE_FOOTPRINT_PX = 28;

export const TITLEBAR_ROW_BOTTOM_OVERHANG_PX = 8;

export const MAC_WINDOW_BUTTON_X_PX = 16;

export const MAC_WINDOW_BUTTON_HEIGHT_PX = 14;

export function titlebarRowContentCenterCssPx(zoomFactor: number): number {
  return Math.min(
    TITLEBAR_ROW_HEIGHT_PX +
      TITLEBAR_ROW_BOTTOM_OVERHANG_PX -
      TITLEBAR_TOGGLE_FOOTPRINT_PX / 2,
    Math.max(
      TITLEBAR_TOGGLE_FOOTPRINT_PX / 2,
      TITLEBAR_ROW_CENTER_PX / zoomFactor,
    ),
  );
}

export function titlebarRowCenterAtZoomDip(zoomFactor: number): number {
  return titlebarRowContentCenterCssPx(zoomFactor) * zoomFactor;
}

export function macWindowButtonPosition(zoomFactor: number): {
  x: number;
  y: number;
} {
  return {
    x: MAC_WINDOW_BUTTON_X_PX,
    y: Math.round(
      titlebarRowCenterAtZoomDip(zoomFactor) - MAC_WINDOW_BUTTON_HEIGHT_PX / 2,
    ),
  };
}

export const APP_ADVISOR_TITLEBAR_ROW_HEIGHT_PX = 43;

export function appAdvisorWindowButtonPosition(zoomFactor: number): {
  x: number;
  y: number;
} {
  return {
    x: MAC_WINDOW_BUTTON_X_PX,
    y: Math.round(
      (APP_ADVISOR_TITLEBAR_ROW_HEIGHT_PX / 2) * zoomFactor -
        MAC_WINDOW_BUTTON_HEIGHT_PX / 2,
    ),
  };
}
