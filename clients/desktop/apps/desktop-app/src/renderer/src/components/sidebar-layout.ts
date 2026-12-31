import { SIDEBAR_MIN_WIDTH } from '@canopy/desktop-shared/constants/preferences';
import {
  TITLEBAR_ROW_BOTTOM_OVERHANG_PX,
  TITLEBAR_ROW_CENTER_PX,
  TITLEBAR_ROW_HEIGHT_PX,
  TITLEBAR_ROW_PADDING_TOP_PX,
  TITLEBAR_TOGGLE_FOOTPRINT_PX,
} from '@canopy/desktop-shared/lib/titlebar-geometry';

export {
  TITLEBAR_ROW_BOTTOM_OVERHANG_PX,
  TITLEBAR_ROW_CENTER_PX,
  TITLEBAR_ROW_HEIGHT_PX,
  TITLEBAR_ROW_PADDING_TOP_PX,
  TITLEBAR_TOGGLE_FOOTPRINT_PX,
};

export function shouldReserveSidebarTrafficLightRegion(
  platform: NodeJS.Platform,
): boolean {
  return platform === 'darwin';
}

export const TRAFFIC_LIGHT_RESERVE_PX = 72;

export function withTrafficLightReserveCss(
  reserveTrafficLights: boolean,
  scaledPx: number,
): string {
  return reserveTrafficLights
    ? `calc(${TRAFFIC_LIGHT_RESERVE_PX}px / var(--ui-zoom, 1) + ${scaledPx}px)`
    : `${scaledPx}px`;
}

function titlebarRowDoubleCenterCss(): string {
  const lower = TITLEBAR_TOGGLE_FOOTPRINT_PX;
  const upper =
    2 *
    (TITLEBAR_ROW_HEIGHT_PX +
      TITLEBAR_ROW_BOTTOM_OVERHANG_PX -
      TITLEBAR_TOGGLE_FOOTPRINT_PX / 2);
  return `clamp(${lower}px, ${2 * TITLEBAR_ROW_CENTER_PX}px / var(--ui-zoom, 1), ${upper}px)`;
}

export function titlebarRowPaddingTopCss(
  reserveTrafficLights: boolean,
): string {
  if (!reserveTrafficLights) return `${TITLEBAR_ROW_PADDING_TOP_PX}px`;
  return `max(0px, calc(${titlebarRowDoubleCenterCss()} - ${TITLEBAR_ROW_HEIGHT_PX}px))`;
}

export function titlebarRowPaddingBottomCss(
  reserveTrafficLights: boolean,
): string {
  if (!reserveTrafficLights) return '0px';
  return `max(0px, calc(${TITLEBAR_ROW_HEIGHT_PX}px - ${titlebarRowDoubleCenterCss()}))`;
}

export function titlebarCornerControlCount(sidebarHidden: boolean): number {
  return sidebarHidden ? 4 : 3;
}

export const TITLEBAR_TOGGLE_GAP_PX = 16;

export const TITLEBAR_HISTORY_GAP_PX = 4;

export const TITLEBAR_CORNER_TRAILING_PX = 8;

export function titlebarToggleLeadingPx(reserveTrafficLights: boolean): number {
  return (
    (reserveTrafficLights ? TRAFFIC_LIGHT_RESERVE_PX : 0) +
    TITLEBAR_TOGGLE_GAP_PX
  );
}

export function titlebarToggleLeadingCss(
  reserveTrafficLights: boolean,
): string {
  return withTrafficLightReserveCss(
    reserveTrafficLights,
    TITLEBAR_TOGGLE_GAP_PX,
  );
}

export function titlebarCornerWidthPx(
  reserveTrafficLights: boolean,
  sidebarHidden: boolean,
): number {
  return (
    titlebarToggleLeadingPx(reserveTrafficLights) +
    titlebarCornerControlCount(sidebarHidden) * TITLEBAR_TOGGLE_FOOTPRINT_PX +
    TITLEBAR_HISTORY_GAP_PX * (sidebarHidden ? 2 : 1) +
    TITLEBAR_CORNER_TRAILING_PX
  );
}

export function titlebarCornerWidthCss(
  reserveTrafficLights: boolean,
  sidebarHidden: boolean,
): string {
  return withTrafficLightReserveCss(
    reserveTrafficLights,
    titlebarCornerWidthPx(false, sidebarHidden),
  );
}

export function titlebarCreateTaskLeftPx(
  reserveTrafficLights: boolean,
): number {
  return (
    titlebarCornerWidthPx(reserveTrafficLights, true) -
    TITLEBAR_CORNER_TRAILING_PX -
    TITLEBAR_TOGGLE_FOOTPRINT_PX
  );
}

export function titlebarCreateTaskLeftCss(
  reserveTrafficLights: boolean,
): string {
  return withTrafficLightReserveCss(
    reserveTrafficLights,
    titlebarCreateTaskLeftPx(false),
  );
}

export function sidebarDockedEdgeCss(
  reserveTrafficLights: boolean,
  hidden: boolean,
  width: number,
): string {
  return hidden
    ? '0px'
    : `max(${width}px, ${sidebarMinWidthCss(reserveTrafficLights)})`;
}

export function sidebarMinWidthPx(
  reserveTrafficLights: boolean,
  zoomFactor: number,
): number {
  if (!reserveTrafficLights) return SIDEBAR_MIN_WIDTH;
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_MIN_WIDTH +
      TRAFFIC_LIGHT_RESERVE_PX / zoomFactor -
      TRAFFIC_LIGHT_RESERVE_PX,
  );
}

export function sidebarMinWidthCss(reserveTrafficLights: boolean): string {
  if (!reserveTrafficLights) return `${SIDEBAR_MIN_WIDTH}px`;
  const scaledWidth = SIDEBAR_MIN_WIDTH - TRAFFIC_LIGHT_RESERVE_PX;
  return `max(${SIDEBAR_MIN_WIDTH}px, ${withTrafficLightReserveCss(true, scaledWidth)})`;
}
