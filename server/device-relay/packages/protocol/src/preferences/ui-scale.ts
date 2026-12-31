export const UI_SCALE_MIN = 50;

export const UI_SCALE_MAX = 200;

export const UI_SCALE_DEFAULT = 100;

export const UI_SCALE_STEP = 5;

export type UiScaleAdjustment = 'in' | 'out' | 'actual-size';

function readScale(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : UI_SCALE_DEFAULT;
}

export function clampUiScale(value: number | undefined): number {
  const snapped = Math.round(readScale(value) / UI_SCALE_STEP) * UI_SCALE_STEP;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, snapped));
}

export function adjustUiScale(
  current: number | undefined,
  adjustment: UiScaleAdjustment,
): number {
  if (adjustment === 'actual-size') return UI_SCALE_DEFAULT;
  const scale = readScale(current);
  const next =
    adjustment === 'in'
      ? Math.floor(scale / UI_SCALE_STEP) * UI_SCALE_STEP + UI_SCALE_STEP
      : Math.ceil(scale / UI_SCALE_STEP) * UI_SCALE_STEP - UI_SCALE_STEP;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, next));
}
