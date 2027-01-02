import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import * as accountStore from '../canopy-cloud-account-store';
import type { CanopyCloudAccountEntry } from '../canopy-cloud-account-store';
import {
  createWorkspaceContextService,
  type WorkspaceContextDaemonSnapshot,
  type WorkspaceContextDaemonSyncParams,
  type WorkspaceContextService,
} from '../workspace-context-service';

function accountEntry(id?: string): CanopyCloudAccountEntry {
  return {
    apiKey: 'key',
    capabilities: [],
    ...(id !== undefined && {
      account: {
        id,
        email: 'person@example.com',
        name: 'Person',
        role: 'DEVELOPER' as const,
      },
    }),
    organizations: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

export function registerWorkspaceContextAccountSuite(): void {
  describe('an account that cannot be identified is not a sign-out', () => {
    let service: WorkspaceContextService;
    let emit: (entry: CanopyCloudAccountEntry | null) => void;
    let synced: WorkspaceContextDaemonSyncParams[];
    let read: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers();
      synced = [];
      jest
        .spyOn(accountStore, 'subscribeCanopyCloudAccountChanges')
        .mockImplementation((listener) => {
          emit = listener;
          return (): void => undefined;
        });
      read = jest.spyOn(accountStore, 'readCanopyCloudAccountWithStatus');
      const answer = (): Promise<WorkspaceContextDaemonSnapshot> =>
        Promise.resolve({
          context: PERSONAL_WORKSPACE_CONTEXT,
          revision: synced.length,
          organizations: [],
          accountEpoch: synced.length,
        });
      service = createWorkspaceContextService({
        daemonBridge: {
          setContext: answer,
          syncAccount: (params) => {
            synced.push(params);
            return answer();
          },
          registerSyncProvider: () => (): void => undefined,
          classifyError: () => null,
        },
      });
    });
    afterEach(() => {
      service.dispose();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    const last = (): unknown => synced.at(-1);

    it('stays unavailable for an entry with no account ID until a confirmed sign-out', async () => {
      read.mockResolvedValue({ status: 'ok', entry: accountEntry() });
      await service.initialize();
      expect(last()).toMatchObject({
        accountId: null,
        accountUnavailable: true,
      });
      expect(service.accountUnavailable()).toBe(true);
      emit(accountEntry('   '));
      await service.whenIdle();
      expect(last()).toMatchObject({
        accountId: null,
        accountUnavailable: true,
      });
      emit(null);
      await service.whenIdle();
      expect(last()).toMatchObject({
        accountId: null,
        accountUnavailable: false,
      });
      const reads = read.mock.calls.length;
      await jest.advanceTimersByTimeAsync(120_000);
      expect(read).toHaveBeenCalledTimes(reads);
    });

    it('keeps asking after a failed startup read until the account answers', async () => {
      read.mockRejectedValue(new Error('locked'));
      await service.initialize();
      expect(last()).toMatchObject({
        accountId: null,
        accountUnavailable: true,
      });
      await jest.advanceTimersByTimeAsync(112_000);
      expect(last()).toMatchObject({ accountUnavailable: true });
      read.mockResolvedValue({
        status: 'ok',
        entry: accountEntry('recovered'),
      });
      await jest.advanceTimersByTimeAsync(60_000);
      await service.whenIdle();
      expect(last()).toMatchObject({
        accountId: 'recovered',
        accountUnavailable: false,
      });
    });
  });
}
