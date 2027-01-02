import { SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE } from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import type {
  PersistedChatTab,
  TrackedPlanData,
  UpdateTrackedPlanRequest,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  HostedTurnField,
  HostedTurnSettings,
} from '../../canopy-runtime/daemon-chat-hosted-turn-settings';

const SCOPE = { projectId: 'shop', worktreeId: 'release' };
const CHAT_ID = 'chat-1';
const CREATED_AT = '2026-12-21T00:00:00.000Z';
const DEVICE: CanopyCallerDescriptor = {
  principalId: 'remote-device:controller-1',
  clientInstanceId: 'remote-bridge:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
const APPROVAL: UpdateTrackedPlanRequest = {
  ...SCOPE,
  planId: 'plan-1',
  chatId: CHAT_ID,
  expectedRevision: 3,
  reviewStatus: 'approved',
  initiationSource: 'user',
};
const SAVED: TrackedPlanData = {
  id: 'plan-1',
  ...SCOPE,
  source: 'claude',
  title: 'Ship it',
  content: 'Ship it in two steps',
  reviewStatus: 'approved',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  latestRevisionNumber: 3,
  revisions: [],
  linkedExecutionIds: [],
};
const FIELDS: readonly HostedTurnField[] = [
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'latestRevisionNumber',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
];
const DECIDED = {
  trackedPlanId: 'plan-1',
  trackedPlanReviewStatus: 'approved',
  latestRevisionNumber: 3,
} as const;

const storedPlan = (
  stored: Pick<PersistedChatTab, HostedTurnField>,
  unreadable: readonly HostedTurnField[] = [],
): HostedTurnSettings => ({
  status: 'read',
  stored,
  answered: FIELDS,
  unreadable,
});

interface Approval {
  readonly settings?: () => HostedTurnSettings;
  readonly chat?: Partial<PersistedChatTab> | null;
  readonly paired?: () => boolean;
}

export function registerPairedPlanApprovalSuite(): void {
  describe("a paired device's plan approval, checked against the chat core-daemon stores (CAN-9908)", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function approve({
      settings = (): HostedTurnSettings => storedPlan(DECIDED),
      chat = {},
      paired = (): boolean => true,
    }: Approval = {}): Promise<{
      readonly answer: Promise<TrackedPlanData | null>;
      readonly write: jest.Mock;
      readonly readChat: jest.SpyInstance;
      readonly readSettings: jest.SpyInstance;
    }> {
      const snapshots = await import('../../lib/chat-snapshot-reader');
      const chats = await import('../../services/session-chat-scope-reads');
      const hosted =
        await import('../../canopy-runtime/daemon-chat-hosted-turn-settings');
      const { updateTrackedPlanForIpc } = await import('../../ipc/plans');
      jest.spyOn(snapshots, 'readChatSnapshot').mockResolvedValue({
        workspaceId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        revision: 1,
        tabs: {
          activeTabId: CHAT_ID,
          items: chat
            ? [
                {
                  chatId: CHAT_ID,
                  title: 'Plan',
                  kind: 'chat',
                  createdAt: CREATED_AT,
                  providerId: 'codex',
                  ...(chat.readOnly && { readOnly: true }),
                },
              ]
            : [],
        },
        archives: [],
        runtimeByChatId: {},
        queue: [],
      });
      const readChat = jest
        .spyOn(chats, 'readSessionChatScope')
        .mockResolvedValue({
          tabsFile: {
            version: 1,
            activeTabId: CHAT_ID,
            tabs: chat
              ? [
                  {
                    id: 'other',
                    title: 'Other',
                    createdAt: CREATED_AT,
                    messages: [],
                  },
                  {
                    id: CHAT_ID,
                    title: 'Plan',
                    createdAt: CREATED_AT,
                    messages: [],
                    ...chat,
                  },
                ]
              : [],
          },
        });
      const readSettings = jest
        .spyOn(hosted, 'readHostedTurnSettings')
        .mockImplementation(() => Promise.resolve(settings()));
      const write = jest.fn().mockResolvedValue({ plan: SAVED });
      return {
        answer: updateTrackedPlanForIpc(
          { query: jest.fn(), instruction: write },
          DEVICE,
          APPROVAL,
          paired,
        ),
        write,
        readChat,
        readSettings,
      };
    }

    it('saves the approval once the stored chat shows the same plan and revision approved', async () => {
      const { answer, write, readChat, readSettings } = await approve();
      await expect(answer).resolves.toEqual(SAVED);
      expect(readChat).toHaveBeenCalledWith(SCOPE.projectId, SCOPE.worktreeId);
      expect(readSettings).toHaveBeenCalledWith(
        { ...SCOPE, chatId: CHAT_ID },
        expect.anything(),
      );
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(
        'core.plan.update',
        expect.objectContaining({
          scope: SCOPE,
          planId: 'plan-1',
          expectedRevision: 3,
          reviewStatus: 'approved',
        }),
        expect.anything(),
      );
    });

    it.each<[string, Approval]>([
      [
        'still waits for an answer',
        {
          settings: (): HostedTurnSettings =>
            storedPlan({
              ...DECIDED,
              trackedPlanReviewStatus: 'pending',
              pendingPlanExitRequestId: 'request-1',
            }),
        },
      ],
      [
        'has a newer revision',
        {
          settings: (): HostedTurnSettings =>
            storedPlan({ ...DECIDED, latestRevisionNumber: 4 }),
        },
      ],
      [
        'follows another plan',
        {
          settings: (): HostedTurnSettings =>
            storedPlan({ ...DECIDED, trackedPlanId: 'plan-2' }),
        },
      ],
      ['is read-only', { chat: { readOnly: true } }],
      ['is gone', { chat: null }],
      [
        'went away between the two reads',
        { settings: (): HostedTurnSettings => ({ status: 'missing' }) },
      ],
    ])('changes no plan when its chat %s', async (_why, approval) => {
      const { answer, write } = await approve(approval);
      await expect(answer).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
      expect(write).not.toHaveBeenCalled();
    });

    it.each<[string, () => HostedTurnSettings]>([
      [
        "can't be read",
        (): HostedTurnSettings => ({ status: 'unread', kind: 'unavailable' }),
      ],
      [
        'has a review status that is unreadable',
        (): HostedTurnSettings =>
          storedPlan(DECIDED, ['trackedPlanReviewStatus']),
      ],
    ])('changes no plan while the stored plan %s', async (_why, settings) => {
      const { answer, write } = await approve({ settings });
      await expect(answer).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(write).not.toHaveBeenCalled();
    });

    it('changes no plan for a device unpaired while its chat is read', async () => {
      let paired = true;
      const { answer, write } = await approve({
        paired: () => paired,
        settings: (): HostedTurnSettings => {
          paired = false;
          return storedPlan(DECIDED);
        },
      });
      await expect(answer).rejects.toThrow(
        SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
      );
      expect(write).not.toHaveBeenCalled();
    });
  });
}
