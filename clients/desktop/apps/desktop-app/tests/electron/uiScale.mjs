import { expect } from '@playwright/test';

export async function setUiScale(window, scale) {
  await window.evaluate(
    (value) => window.api.savePreferences({ uiScale: value }),
    scale,
  );
  await expect
    .poll(
      () =>
        window.evaluate(() => ({
          uiZoom: getComputedStyle(document.documentElement)
            .getPropertyValue('--ui-zoom')
            .trim(),
          scale: document.documentElement.getAttribute('data-ui-scale'),
        })),
      { message: `interface scale ${scale}% did not land as a zoom` },
    )
    .toEqual({ uiZoom: String(scale / 100), scale: String(scale) });
}
