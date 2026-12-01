export interface PhoneHeroAsset {
  readonly theme: 'light' | 'dark';
  readonly viewportWidth: number;
  readonly dpr: number;
  readonly file: string;
}

/** Existing captured tiers. Add a tier only after its live-reference assets pass. */
export const PHONE_HERO_SELECTION = {
  viewports: [320, 390, 639],
  desktopMinWidth: 640,
  maxDpr: 3,
} satisfies PhoneHeroSelectionContract;

interface PhoneHeroSelectionContract {
  readonly viewports: readonly number[];
  readonly desktopMinWidth: number;
  readonly maxDpr: number;
}

export interface PhoneHeroPreloadDescriptor {
  readonly href: string;
  readonly media: string;
}

/**
 * innerWidth rounds the layout viewport to a whole CSS pixel. Half-pixel
 * boundaries make the media hints agree even inside fractional-width frames.
 * DPR uses ceil, with the highest tier also covering densities above 3.
 */
export function buildPhoneHeroPreloads(
  assets: readonly PhoneHeroAsset[],
  defaultColorMode: 'light' | 'dark' | 'system',
): readonly PhoneHeroPreloadDescriptor[] {
  const { viewports, desktopMinWidth, maxDpr } = PHONE_HERO_SELECTION;
  return assets.flatMap((asset) => {
    if (defaultColorMode !== 'system' && asset.theme !== defaultColorMode)
      return [];
    const index = viewports.indexOf(asset.viewportWidth);
    if (index < 0 || asset.dpr < 1 || asset.dpr > maxDpr) return [];
    const previousWidth = viewports[index - 1];
    const upperWidth = Math.min(
      asset.viewportWidth + 0.5,
      desktopMinWidth - 0.5,
    );
    const conditions = [
      ...(previousWidth === undefined
        ? []
        : [`(width >= ${previousWidth + 0.5}px)`]),
      `(width < ${upperWidth}px)`,
      ...(asset.dpr === 1 ? [] : [`(resolution > ${asset.dpr - 1}dppx)`]),
      ...(asset.dpr === maxDpr ? [] : [`(resolution <= ${asset.dpr}dppx)`]),
      ...(defaultColorMode === 'system'
        ? [`(prefers-color-scheme: ${asset.theme})`]
        : []),
    ];
    return [
      {
        href: '/landing/home/phone-hero/' + asset.file,
        media: conditions.join(' and '),
      },
    ];
  });
}

/** Self-contained so the identical selector can run with a nonce before hydration. */
export function applyPhoneHero(
  root: HTMLElement | null,
  assets: readonly PhoneHeroAsset[],
  selection: PhoneHeroSelectionContract = PHONE_HERO_SELECTION,
): void {
  if (!root || window.innerWidth >= selection.desktopMinWidth) return;
  const image = root.firstElementChild;
  if (!(image instanceof HTMLImageElement)) return;
  // ThemeProvider's blocking script has already applied a valid manual choice.
  // Without a theme class, use the request-resolved brand default or system mode.
  let dark = document.documentElement.classList.contains('dark');
  if (!dark && !document.documentElement.classList.contains('light')) {
    const mode = root.dataset.defaultColorMode;
    try {
      dark =
        mode === 'dark' ||
        (mode !== 'light' &&
          window.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch {
      dark = false;
    }
  }
  const theme = dark ? 'dark' : 'light';
  const viewport =
    selection.viewports.find((width) => window.innerWidth <= width) ??
    selection.viewports.at(-1);
  const dpr = Math.min(
    selection.maxDpr,
    Math.max(1, Math.ceil(window.devicePixelRatio || 1)),
  );
  const asset = assets.find(
    (item) =>
      item.theme === theme &&
      item.viewportWidth === viewport &&
      item.dpr === dpr,
  );
  if (!asset) return;
  const bounds = root.getBoundingClientRect();
  image.setAttribute(
    'fetchpriority',
    bounds.top < window.innerHeight && bounds.bottom > 0 ? 'high' : 'auto',
  );
  const src = '/landing/home/phone-hero/' + asset.file;
  if (image.getAttribute('src') !== src) image.setAttribute('src', src);
  // Playwright/Chromium's source crop encloses whole CSS pixels. Preserve that
  // origin rather than stretching its overscan into the panel's aspect ratio.
  const top = bounds.top;
  image.style.top = Math.floor(top) - top + 'px';
}

export function buildPhoneHeroSelectorScript(
  assets: readonly PhoneHeroAsset[],
): string {
  const data = JSON.stringify(assets)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return (
    '(' +
    applyPhoneHero.toString() +
    ')(document.currentScript.parentElement,' +
    data +
    ',' +
    JSON.stringify(PHONE_HERO_SELECTION) +
    ');'
  );
}
