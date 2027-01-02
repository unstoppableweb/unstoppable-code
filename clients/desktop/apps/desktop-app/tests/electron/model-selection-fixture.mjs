import { expect } from '@playwright/test';

export async function revealModelRow(window, modelId) {
  const menu = window.getByTestId('chat-model-menu');
  await expect(menu).toBeVisible({ timeout: 15_000 });
  const allTab = menu.getByTestId('chat-model-harness-tab-all');
  if ((await allTab.count()) > 0) await allTab.click();
  return revealVisibleRow(window, menu, modelId);
}

async function revealVisibleRow(window, menu, modelId) {
  const option = window
    .locator(`[data-testid="chat-model-option-${modelId}"]:visible`)
    .first();
  if (await option.isVisible().catch(() => false)) return option;
  const triggerIds = await menu
    .locator('[data-testid^="chat-model-more-"]:visible')
    .evaluateAll((nodes) =>
      nodes
        .map((node) => node.getAttribute('data-testid') ?? '')
        .filter((testId) => !testId.startsWith('chat-model-more-group-')),
    );
  for (const testId of triggerIds) {
    await menu.locator(`[data-testid="${testId}"]:visible`).first().click();
    if (await option.isVisible().catch(() => false)) return option;
  }
  throw new Error(`No model option ${modelId} in the picker`);
}

export async function selectModelOption(window, modelId) {
  await (await revealModelRow(window, modelId)).click();
}
