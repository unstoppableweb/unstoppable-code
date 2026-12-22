import type { CoreOrgProjectMemberMultiRepoCreateResult } from '@canopy/protocol/canopy-core';
import {
  DAEMON_ORG_MEMBER_MULTI_REPO_PLATFORMS,
  createOrgMemberMultiRepoProjectInDaemon,
  selectDaemonOrgMemberMultiRepoCreate,
} from '../daemon-org-member-multi-repo-create-route';

export function registerDaemonOrgMemberMultiRepoCreateRouteSuite(): void {
  describe('org-projects:create-member-multi-repo-project daemon route core.orgProject.memberMultiRepo.create (CAN-9912)', () => {
    it('enables darwin, linux, and win32 platforms with the desktop setup owner', () => {
      expect(DAEMON_ORG_MEMBER_MULTI_REPO_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const os of ['darwin', 'linux', 'win32'] as const) {
        expect(selectDaemonOrgMemberMultiRepoCreate({ os })).toBe(true);
      }
    });

    it('fails closed on owner loss or latched daemon health and sends exact instruction when enabled', async () => {
      await expect(
        createOrgMemberMultiRepoProjectInDaemon(
          { organizationId: 'org-1', name: 'Demo' },
          {},
          {
            os: () => 'win32',
            getClient: () => Promise.reject(new Error('owner lost')),
          },
        ),
      ).rejects.toThrow('owner lost');
      const attemptId = '33333333-3333-4333-8333-333333333333';
      await expect(
        createOrgMemberMultiRepoProjectInDaemon(
          { organizationId: 'org-1', name: 'Demo' },
          {},
          {
            os: () => 'win32',
            isLatched: () => true,
          },
        ),
      ).rejects.toThrow("background service couldn't create");

      const calls: Array<{ name: string; params: unknown }> = [];
      const expected: CoreOrgProjectMemberMultiRepoCreateResult = {
        ok: true,
        organizationProjectId: 'proj-9',
        localWorkspaceId: 'ws-9',
      };
      const fakeClient: {
        instruction: (
          name: string,
          params: unknown,
        ) => Promise<CoreOrgProjectMemberMultiRepoCreateResult>;
      } = {
        instruction: (
          name: string,
          params: unknown,
        ): Promise<CoreOrgProjectMemberMultiRepoCreateResult> => {
          calls.push({ name, params });
          return Promise.resolve(expected);
        },
      };
      const result = await createOrgMemberMultiRepoProjectInDaemon(
        {
          organizationId: 'org-1',
          name: 'Platform',
          privateMemory: true,
        },
        {},
        {
          os: () => 'win32',
          withAttempt: (_request, send) => send(attemptId),
          isLatched: () => false,
          getClient: () => Promise.resolve(fakeClient as never),
        },
      );
      expect(result).toEqual(expected);
      expect(calls).toEqual([
        {
          name: 'core.orgProject.memberMultiRepo.create',
          params: {
            attemptId,
            organizationId: 'org-1',
            name: 'Platform',
            privateMemory: true,
          },
        },
      ]);
    });
  });
}
