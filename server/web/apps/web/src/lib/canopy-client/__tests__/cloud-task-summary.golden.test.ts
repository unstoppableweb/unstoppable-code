import { isActivitySectionVisibleForTarget } from '@canopy/app-state';
import { cloudCapabilitiesFor } from '../cloud-canopy-client';
import { DIRECT_REMOTE_BASE_CAPABILITIES } from '../direct-remote-child';
import { WEB_CAPABILITIES } from '../web-capabilities';

describe('Summary in the web Activity (CAN-6568)', () => {
  it('is hidden for a cloud task and kept for a paired desktop', () => {
    for (const capabilities of [
      cloudCapabilitiesFor(false),
      cloudCapabilitiesFor(true, true),
    ]) {
      expect(capabilities.taskSummary).toBe(false);
      expect(
        isActivitySectionVisibleForTarget('summary', 'cowork', capabilities),
      ).toBe(false);
      expect(
        isActivitySectionVisibleForTarget('todo', 'cowork', capabilities),
      ).toBe(true);
    }
    for (const capabilities of [
      WEB_CAPABILITIES,
      DIRECT_REMOTE_BASE_CAPABILITIES,
    ])
      expect(
        isActivitySectionVisibleForTarget(
          'summary',
          'single-repo',
          capabilities,
        ),
      ).toBe(true);
  });
});
