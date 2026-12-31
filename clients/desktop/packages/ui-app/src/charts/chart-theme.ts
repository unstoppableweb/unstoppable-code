export const CHART_GRID_DASH = '3 3';

export const CHART_LINE = 'var(--line-base)';

export const CHART_TICK_INK = 'var(--fg-secondary)';

export const CHART_TICK_FONT_SIZE = 11;

export const CHART_TICK = {
  fontSize: CHART_TICK_FONT_SIZE,
  fill: CHART_TICK_INK,
} as const;

export const CHART_BAR_CURSOR = {
  fill: 'var(--bg-accent-subtle)',
  opacity: 0.3,
} as const;
