import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { GitHubCliStatus } from '@canopy/desktop-shared/types';
import {
  invalidateGitHubCliStatusCache,
  useGitHubCliStatus,
} from '@/hooks/useGitHubCliStatus';

// CAN-9912 L6: settings:github-cli-status reads core-daemon, which can be
// briefly unavailable. A failed read shows the fallback but is never cached,
// so the next mount reads again. Registered from a settings jsdom golden: the
// jest golden layer is at its cap.
export function registerGitHubCliStatusRefetchSuite(): void {
  describe('GitHub CLI status is re-read after a failed read (CAN-9912 L6)', () => {
    let previousApi: PropertyDescriptor | undefined;
    const getGitHubCliStatus = jest.fn<Promise<GitHubCliStatus>, []>();
    let seen: (GitHubCliStatus | null)[] = [];

    function Harness(): null {
      seen.push(useGitHubCliStatus());
      return null;
    }

    async function mount(): Promise<Root> {
      const root = createRoot(document.createElement('div'));
      await act(async () => {
        root.render(createElement(Harness));
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      return root;
    }

    beforeEach(() => {
      previousApi = Object.getOwnPropertyDescriptor(window, 'api');
      invalidateGitHubCliStatusCache();
      seen = [];
      getGitHubCliStatus.mockReset();
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: { getGitHubCliStatus },
      });
    });

    afterEach(() => {
      invalidateGitHubCliStatusCache();
      if (previousApi) Object.defineProperty(window, 'api', previousApi);
      else Reflect.deleteProperty(window, 'api');
    });

    it('shows the fallback for a rejected read and reads again on the next mount', async () => {
      const signedIn: GitHubCliStatus = {
        authenticated: true,
        username: 'octo',
        error: null,
        tokenSource: 'keyring',
        envOverride: false,
        envOverrideName: null,
        hasCredentialStoreLogin: true,
      };
      getGitHubCliStatus
        .mockRejectedValueOnce(new Error('daemon unavailable'))
        .mockResolvedValueOnce(signedIn);
      const first = await mount();
      expect(seen.at(-1)).toMatchObject({
        authenticated: false,
        error: 'Failed to check status.',
      });
      act(() => first.unmount());

      seen = [];
      const second = await mount();
      expect(getGitHubCliStatus).toHaveBeenCalledTimes(2);
      expect(seen.at(-1)).toEqual(signedIn);
      act(() => second.unmount());

      // A successful read is still shared: a third mount reads nothing.
      seen = [];
      const third = await mount();
      expect(getGitHubCliStatus).toHaveBeenCalledTimes(2);
      expect(seen.at(-1)).toEqual(signedIn);
      act(() => third.unmount());
    });
  });
}
