import type { PostHogConfig } from 'posthog-js';

export const POSTHOG_CLICK_EVENTS: ReadonlySet<string> = new Set([
  '$autocapture',
  '$rageclick',
  '$dead_click',
]);

export const POSTHOG_COPY_EVENT = '$copy_autocapture';

export const POSTHOG_AUTOCAPTURE_OPTIONS = Object.freeze({
  capture_copied_text: false,
} as const satisfies Exclude<PostHogConfig['autocapture'], boolean>);

export const POSTHOG_CLICK_INIT_OPTIONS = Object.freeze({
  autocapture: false,
  rageclick: true,
  capture_dead_clicks: false,
  capture_heatmaps: false,
  mask_all_text: false,
  mask_all_element_attributes: false,
} as const satisfies Partial<PostHogConfig>);

export const POSTHOG_DEAD_CLICK_OPTIONS = Object.freeze({
  capture_dead_swipes: false,
} as const satisfies Exclude<PostHogConfig['capture_dead_clicks'], boolean>);
