export interface PhoneHeroAsset {
  readonly theme: 'light' | 'dark';
  readonly viewportWidth: number;
  readonly dpr: number;
  readonly file: string;
}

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

export function applyPhoneHero(
  root: HTMLElement | null,
  assets: readonly PhoneHeroAsset[],
  selection: PhoneHeroSelectionContract = PHONE_HERO_SELECTION,
): void {
  if (!root || window.innerWidth >= selection.desktopMinWidth) return;
  const image = root.firstElementChild;
  if (!(image instanceof HTMLImageElement)) return;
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
