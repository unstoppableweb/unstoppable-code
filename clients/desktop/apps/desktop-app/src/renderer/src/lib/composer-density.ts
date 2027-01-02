import type { ComposerDensity } from '@canopy/ui-rich/editor';

export const COMPOSER_DENSITY_HYSTERESIS_PX = 24;

const DENSITY_RANK: Record<ComposerDensity, number> = {
  minimal: 0,
  compact: 1,
  cozy: 2,
  comfortable: 3,
};

const DENSITY_BY_RANK: readonly ComposerDensity[] = [
  'minimal',
  'compact',
  'cozy',
  'comfortable',
];

const DENSITY_MIN_HEIGHT: Record<ComposerDensity, number> = {
  minimal: 0,
  compact: 260,
  cozy: 360,
  comfortable: 460,
};

function bandForHeight(panelHeightPx: number): ComposerDensity {
  if (panelHeightPx >= DENSITY_MIN_HEIGHT.comfortable) return 'comfortable';
  if (panelHeightPx >= DENSITY_MIN_HEIGHT.cozy) return 'cozy';
  if (panelHeightPx >= DENSITY_MIN_HEIGHT.compact) return 'compact';
  return 'minimal';
}

export function resolveComposerDensity(
  panelHeightPx: number | null,
  current: ComposerDensity,
): ComposerDensity {
  if (panelHeightPx === null || panelHeightPx <= 0) {
    return 'comfortable';
  }
  const raw = bandForHeight(panelHeightPx);
  if (raw === current) {
    return current;
  }
  if (DENSITY_RANK[raw] > DENSITY_RANK[current]) {
    const next = DENSITY_BY_RANK[DENSITY_RANK[current] + 1];
    return panelHeightPx >=
      DENSITY_MIN_HEIGHT[next] + COMPOSER_DENSITY_HYSTERESIS_PX
      ? raw
      : current;
  }
  return panelHeightPx <
    DENSITY_MIN_HEIGHT[current] - COMPOSER_DENSITY_HYSTERESIS_PX
    ? raw
    : current;
}

export function findComposerDensityPanel(
  node: HTMLElement | null,
): HTMLElement | null {
  let panel = node?.parentElement ?? null;
  while (
    panel &&
    panel.ownerDocument.defaultView?.getComputedStyle(panel).display ===
      'contents'
  ) {
    panel = panel.parentElement;
  }
  return panel;
}
