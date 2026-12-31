import { expect } from '@playwright/test';

export async function openBackgroundDrawer(panel, { timeout = 30_000 } = {}) {
  const tray = panel.getByTestId('composer-work-drawer');
  await expect(tray).toBeVisible({ timeout });
  const pill = tray.locator(
    '[data-testid="composer-work-pill"][data-work-kind="running"]',
  );
  if ((await pill.getAttribute('aria-expanded')) !== 'true') await pill.click();
  await expect(pill).toHaveAttribute('aria-expanded', 'true');
  return tray;
}
