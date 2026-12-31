/**
 * CAN-9912 desktop route suite for `core.workspace.adhocMultiRepoJoinOptions.list`
 * routed in production from `mainAdvisorWorkspaceActionHost().listJoinOptions`
 * to `listDaemonAdhocMultiRepoJoinOptions` without in-process fallback.
 */
import { CanopyOperationError } from '@canopy/core-runtime';

export function registerDaemonTempwsRouteSuite(): void {
  describe('CAN-9912 desktop daemon route: advisor adhocMultiRepoJoinOptions.list', () => {
    it('routes mainAdvisorWorkspaceActionHost.listJoinOptions through listDaemonAdhocMultiRepoJoinOptions', async () => {
      const mockDaemonJoin = jest.fn(() =>
        Promise.resolve({
          options: [
            {
              id: 'ws-extra',
              name: 'Extra',
              color: '#22c55e',
              isMultiRepo: false,
              repoCount: 1,
              temporary: false,
              repoPath: '/repos/extra',
            },
          ],
        }),
      );
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/daemon-adhoc-join-route', () => ({
          listDaemonAdhocMultiRepoJoinOptions: mockDaemonJoin,
        }));
        const { mainAdvisorWorkspaceActionHost } =
          await import('../../app-advisor/advisor-workspace-action-host');
        const host = mainAdvisorWorkspaceActionHost({ chatId: 'chat-1' });
        const response = await host.listJoinOptions({
          sourceWorkspaceId: 'ws-source',
        });
        expect(mockDaemonJoin).toHaveBeenCalledWith({
          sourceWorkspaceId: 'ws-source',
        });
        expect(response.options).toHaveLength(1);
        expect(response.options[0]?.id).toBe('ws-extra');
      });
    });

    it('propagates daemon unavailability from mainAdvisorWorkspaceActionHost.listJoinOptions without in-process fallback', async () => {
      const unavailable = new CanopyOperationError({
        kind: 'unavailable',
        message: 'background service unavailable',
        retry: { kind: 'same_request' },
      });
      const mockDaemonJoin = jest.fn(() => Promise.reject(unavailable));
      const mockLegacyJoin = jest.fn(() => Promise.resolve({ options: [] }));
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../lib/daemon-adhoc-join-route', () => ({
          listDaemonAdhocMultiRepoJoinOptions: mockDaemonJoin,
        }));
        jest.doMock('../../lib/adhoc-multi-repo-workspaces', () => ({
          listAdhocMultiRepoJoinOptions: mockLegacyJoin,
        }));
        const { mainAdvisorWorkspaceActionHost } =
          await import('../../app-advisor/advisor-workspace-action-host');
        const host = mainAdvisorWorkspaceActionHost({ chatId: 'chat-2' });
        await expect(
          host.listJoinOptions({ sourceWorkspaceId: 'ws-source' }),
        ).rejects.toBe(unavailable);
        expect(mockDaemonJoin).toHaveBeenCalledWith({
          sourceWorkspaceId: 'ws-source',
        });
        expect(mockLegacyJoin).not.toHaveBeenCalled();
      });
    });
  });
}
