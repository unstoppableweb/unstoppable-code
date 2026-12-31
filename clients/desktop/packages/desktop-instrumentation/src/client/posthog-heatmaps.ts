import type { PostHog } from 'posthog-js/dist/module.full.no-external';
import {
  buildPostHogRouteProperties,
  type PostHogRoute,
} from '../posthog-routes';

export const POSTHOG_HEATMAP_EVENT = '$$heatmap';

export const POSTHOG_HEATMAP_DATA_PROPERTY = '$heatmap_data';

export function flushPostHogHeatmaps(
  sdk: Pick<PostHog, 'heatmaps' | 'capture'>,
  route: PostHogRoute,
): void {
  const heatmaps = sdk.heatmaps;
  if (!heatmaps) return;
  clearTimeout(heatmaps._mouseMoveTimeout);
  heatmaps._mouseMoveTimeout = undefined;
  const buffer = heatmaps.getAndClearBuffer();
  if (buffer && Object.keys(buffer).length > 0) {
    sdk.capture(POSTHOG_HEATMAP_EVENT, {
      [POSTHOG_HEATMAP_DATA_PROPERTY]: buffer,
      ...buildPostHogRouteProperties(route),
    });
  }
}
