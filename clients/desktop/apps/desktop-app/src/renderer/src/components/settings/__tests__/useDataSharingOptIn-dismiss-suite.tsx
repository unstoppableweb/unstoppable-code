import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  useDataSharingOptIn,
  type UseDataSharingOptInResult,
} from '../useDataSharingOptIn';

// CAN-8398 M1: dismissing a data sharing hint is a preferences save, which
// core-daemon commits; the retired telemetry-sharing:dismiss-opt-in-hint
// channel is never called. Registered from a settings jsdom golden: the jest
// golden layer is at its cap.
export function registerDataSharingDismissSuite(): void {
  describe('data sharing hint dismissal saves preferences (CAN-8398)', () => {
    let root: Root;
    let hook: UseDataSharingOptInResult | undefined;
    let previousApi: PropertyDescriptor | undefined;
    const savePreferences = jest.fn();
    const loadPreferences = jest.fn();

    function Harness(): null {
      hook = useDataSharingOptIn({
        feature: 'statistics',
        organizationId: null,
        passive: true,
      });
      return null;
    }

    beforeEach(async () => {
      previousApi = Object.getOwnPropertyDescriptor(window, 'api');
      savePreferences.mockReset().mockResolvedValue({});
      loadPreferences.mockReset().mockResolvedValue({
        telemetrySharing: {},
        dataSharingOptInHints: {
          leaderboards: { dismissedAt: '2026-12-01T00:00:00Z' },
        },
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          loadCanopyCloudAccount: jest
            .fn()
            .mockResolvedValue({ account: null }),
          loadPreferences,
          savePreferences,
          onPreferencesChanged: () => (): void => undefined,
        },
      });
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });
    });

    afterEach(() => {
      act(() => root.unmount());
      if (previousApi) Object.defineProperty(window, 'api', previousApi);
      else Reflect.deleteProperty(window, 'api');
    });

    it('saves the hint over the stored hints through preferences:save', async () => {
      await act(async () => {
        await hook?.dismiss();
      });
      const savedAt: unknown = expect.any(String);
      expect(savePreferences).toHaveBeenCalledTimes(1);
      expect(savePreferences).toHaveBeenCalledWith({
        dataSharingOptInHints: {
          leaderboards: { dismissedAt: '2026-12-01T00:00:00Z' },
          statistics: { dismissedAt: savedAt },
        },
      });
    });

    it('saves nothing when the preferences cannot be read', async () => {
      loadPreferences.mockResolvedValue({ __error: 'unreadable' });
      await act(async () => {
        await hook?.dismiss();
      });
      expect(savePreferences).not.toHaveBeenCalled();
    });
  });
}
