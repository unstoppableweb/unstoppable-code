import { expect } from '@playwright/test';

export const CHAT_EFFORT_TRIGGER_TEST_ID = 'chat-input-thinking-level-button';

export async function openEffortSlider(
  window,
  trigger,
  testId = CHAT_EFFORT_TRIGGER_TEST_ID,
) {
  await trigger.click();
  const slider = window.getByTestId(`${testId}-slider`);
  await expect(slider).toBeVisible();
  return slider;
}

export async function stepEffortAway(slider) {
  const now = Number(await slider.getAttribute('aria-valuenow'));
  const max = Number(await slider.getAttribute('aria-valuemax'));
  await slider.press(now < max ? 'ArrowRight' : 'ArrowLeft');
}

export async function closeEffortPanel(window) {
  await window.keyboard.press('Escape');
}

export async function readEffortStops(slider) {
  const start = Number(await slider.getAttribute('aria-valuenow'));
  const max = Number(await slider.getAttribute('aria-valuemax'));
  await slider.press('Home');
  const stops = [await slider.getAttribute('aria-valuetext')];
  for (let stop = 1; stop <= max; stop += 1) {
    await slider.press('ArrowRight');
    stops.push(await slider.getAttribute('aria-valuetext'));
  }
  await slider.press('Home');
  for (let stop = 0; stop < start; stop += 1) {
    await slider.press('ArrowRight');
  }
  return stops;
}
