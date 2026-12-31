import {
  adjustUiScale,
  type UiScaleAdjustment,
} from '@canopy/desktop-shared/lib/ui-scale';
import {
  projectPreferencesForRuntime,
  updatePreferencesFileWithPrevious,
} from './preferences-store';
import { broadcastPreferencesSynced } from './preferences-broadcast';
import { applyUiZoomToAllWindows, uiScaleToZoomFactor } from './ui-zoom';

export async function applyUiScaleCommand(
  adjustment: UiScaleAdjustment,
): Promise<number> {
  const { previous, next, domainUnread } =
    await updatePreferencesFileWithPrevious((current) => {
      const uiScale = adjustUiScale(current.uiScale, adjustment);
      return uiScale === current.uiScale ? null : { uiScale };
    });
  if (previous.uiScale === next.uiScale) return next.uiScale;
  applyUiZoomToAllWindows(uiScaleToZoomFactor(next.uiScale));
  if (domainUnread !== true)
    broadcastPreferencesSynced(next, projectPreferencesForRuntime);
  return next.uiScale;
}
