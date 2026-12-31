import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as approvalRules from '../../approvals/approval-rule-sources';
import {
  clearLiveApprovalMode,
  setLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import { routeChatHandoffSummaryToDaemon } from '../../lib/daemon-chat-handoff-summary-route';
import {
  beginPlanTurnLeaseOnDaemon,
  materializePlanFileOnDaemon,
} from '../../lib/daemon-plan-file-sync-route';
import { forkWorktreeTabsOnDaemon } from '../daemon-chat-worktree-fork-route';
import * as handoffAccess from '../electron-daemon-chat-handoff-summary-access';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import * as planFileAccess from '../electron-daemon-plan-file-sync-access';

type Mode = 'ask' | 'auto' | 'full-access';

const CHAT = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };

export function registerDaemonChatHandoffSummaryAndPlanFileSyncRouteSuite(): void {
  describe('a branch whose source gets stricter while core-daemon copies it (CAN-9908)', () => {
    const selectedTab = { sourceTabId: 'src', destinationTabId: 'dest' };
    const rank: Record<Mode, number> = { ask: 0, auto: 1, 'full-access': 2 };
    let source: Mode;

    beforeEach(() => {
      source = 'full-access';
      jest
        .spyOn(approvalRules, 'resolvePersistedApprovalMode')
        .mockImplementation((_project, _worktree, saved) =>
          Promise.resolve(saved ?? source),
        );
    });
    afterEach(() => {
      jest.restoreAllMocks();
      clearLiveApprovalMode('proj-1', 'wt-src', 'src');
    });

    const branch = async (options: {
      readonly saved?: Mode;
      readonly whileCopying?: () => void;
      readonly loseReply?: true;
      readonly loseReads?: true;
      readonly loseLowering?: true;
    }): Promise<{ readonly answer: unknown; readonly held: Mode | null }> => {
      let held: Mode | null = null;
      const lost = (): Promise<never> =>
        Promise.reject(new Error('transport closed'));
      const instruction = (
        _operation: string,
        params: {
          readonly admitOnly?: true;
          readonly tightenOnly?: true;
          readonly tabOverrides?: readonly { readonly approvalMode?: Mode }[];
        },
      ): Promise<unknown> => {
        if (params.admitOnly)
          return options.loseReads
            ? lost()
            : Promise.resolve({
                tabBindings: [],
                preflightTabs: [
                  {
                    sourceTabId: 'src',
                    kind: 'chat',
                    ...(options.saved && { approvalMode: options.saved }),
                  },
                ],
              });
        const asked = params.tabOverrides?.[0]?.approvalMode ?? 'ask';
        if (params.tightenOnly) {
          if (options.loseLowering) return lost();
          if (held !== null && rank[asked] < rank[held]) held = asked;
        } else {
          options.whileCopying?.();
          held = asked;
          if (options.loseReply) return lost();
        }
        return Promise.resolve({
          tabBindings: [selectedTab],
          selectedTabApprovalMode: held,
        });
      };
      const answer: unknown = await forkWorktreeTabsOnDaemon(
        {
          projectId: 'proj-1',
          sourceWorktreeId: 'wt-src',
          destinationWorktreeId: 'wt-dst',
          selectedTab,
          tabOverrides: [{ ...selectedTab, approvalMode: 'full-access' }],
          _meta: { idempotencyKey: 'fork-1' },
        },
        {
          route: () => 'daemon',
          platform: () => 'linux',
          session: () => Promise.resolve({ instruction }) as never,
        },
      ).catch((error: unknown) => error);
      return { answer, held };
    };

    it('is lowered to the saved or live mode of its source, also when the reply was lost', async () => {
      const lower = (): void => {
        source = 'auto';
      };
      await expect(branch({})).resolves.toMatchObject({ held: 'full-access' });
      source = 'full-access';
      const lowered = await branch({ whileCopying: lower });
      expect(lowered).toMatchObject({
        answer: { selectedTabApprovalMode: 'auto' },
        held: 'auto',
      });
      const live = await branch({
        saved: 'full-access',
        whileCopying: () =>
          setLiveApprovalMode('proj-1', 'wt-src', 'src', 'ask'),
      });
      expect(live.held).toBe('ask');
      clearLiveApprovalMode('proj-1', 'wt-src', 'src');
      source = 'full-access';
      const unknown = await branch({ whileCopying: lower, loseReply: true });
      expect(unknown.answer).toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(unknown.held).toBe('auto');
    });

    it('asks for each tool when its source cannot be read, and is refused when it cannot be lowered', async () => {
      const unread = await branch({ saved: 'full-access', loseReads: true });
      expect(unread.answer).toMatchObject({ payload: { kind: 'unavailable' } });
      expect(unread.held).toBe('ask');
      const stuck = await branch({
        whileCopying: () => {
          source = 'ask';
        },
        loseLowering: true,
      });
      expect(stuck.answer).toMatchObject({
        payload: { code: 'core.chat.sourceApprovalChanged' },
      });
    });
  });

  describe('what a chat hands over', () => {
    beforeEach(() => {
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("summarizes for a paired device only while it is paired, and never from the window's own text", async () => {
      const request = { ...CHAT, conversationText: 'User: window text' };
      const generate = jest
        .spyOn(handoffAccess, 'generateChatHandoffSummaryInDaemon')
        .mockResolvedValue({
          deferredToMainProxyRoute: { model: 'haiku', thinkingLevel: 'off' },
        });
      await expect(
        routeChatHandoffSummaryToDaemon({ request, stillPaired: () => false }),
      ).rejects.toThrow('no longer paired');
      expect(generate).not.toHaveBeenCalled();
      const proxy = jest.fn(() => Promise.resolve({ text: 'summary' }));
      await expect(
        routeChatHandoffSummaryToDaemon({
          request,
          kind: 'continue-on-other-harness',
          onProxyFallback: proxy,
        }),
      ).rejects.toThrow('no transcript text');
      expect(proxy).not.toHaveBeenCalled();
      expect(generate.mock.calls[0]?.[0]).not.toHaveProperty(
        'conversationText',
      );
    });

    it('never writes over a plan file while the turn that may edit it holds no lease', async () => {
      jest
        .spyOn(planFileAccess, 'subscribePlanFileEventsInDaemon')
        .mockResolvedValue(() => undefined);
      jest
        .spyOn(planFileAccess, 'endPlanFileTurnLeaseInDaemon')
        .mockResolvedValue({ ended: true });
      const write = jest
        .spyOn(planFileAccess, 'materializePlanFileInDaemon')
        .mockResolvedValue({
          materialized: { title: 'Plan', latestRevisionNumber: 1 },
        });
      jest
        .spyOn(planFileAccess, 'beginPlanFileTurnLeaseInDaemon')
        .mockRejectedValueOnce(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The daemon is away.',
            retry: { kind: 'never' },
          }),
        )
        .mockResolvedValue({ active: true });
      const plan = { projectId: 'proj-1', worktreeId: 'wt-b', planId: 'p-1' };
      await materializePlanFileOnDaemon(plan, { flush: true });
      expect(write.mock.calls.at(-1)?.[0]).toMatchObject({ flush: true });
      const lease = beginPlanTurnLeaseOnDaemon('turn-b', plan);
      await materializePlanFileOnDaemon(plan, { flush: true });
      expect(write.mock.calls.at(-1)?.[0]).toMatchObject({ flush: false });
      lease.end();
    });
  });
}
