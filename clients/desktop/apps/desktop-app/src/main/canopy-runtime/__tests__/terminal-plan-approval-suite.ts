import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
} from '@canopy/core-client/outcome';
import type { ChatCommandRequest } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { cancelChatTurnPreparations } from '../../lib/chat-turn-preparation';
import { MAIN_PROCESS_ID } from '../../lib/main-process-id';
import { takeTerminalPlanCommand } from '../../services/plan-terminal-send';
import type {
  SavedTerminalPlan,
  TerminalPlanConnection,
  TerminalPlanDelivery,
} from '../../terminal/terminal-plan-connection';
import {
  createTerminalPlanLedger,
  type TerminalPlanSession,
} from '../daemon-terminal-plan-ledger';
import { remoteBridgeCaller } from '../desktop-ipc-caller';

const SCOPE = { projectId: 'workspace-1', worktreeId: 'worktree-1' };
const CHAT = 'chat-1';
const PLAN = {
  planId: 'plan-1',
  revisionNumber: 2,
  startedAt: '2026-12-22T05:00:00.000Z',
};
const REVIEW = { requestId: 'review-1', planId: 'plan-1', revisionNumber: 2 };
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
const REMOTE_REASON = 'Approve this plan on the computer running the chat.';

type Instruction = TerminalPlanSession['client']['instruction'];
type Call = Parameters<Instruction>[1];
type Answer = Awaited<ReturnType<Instruction>>;

const approve = (
  userMessageId: string,
  extra: Record<string, unknown> = {},
): ChatCommandRequest => ({
  schemaVersion: 1,
  commandId: `command-${userMessageId}`,
  ...SCOPE,
  command: {
    type: 'chat.send_message',
    chatId: CHAT,
    userMessageId,
    text: 'Implement the plan',
    trackedPlanImplementation: { ...PLAN, userMessageId },
    ...extra,
  },
});

const CLOSE_REVIEW: ChatCommandRequest = {
  schemaVersion: 1,
  commandId: 'close-review',
  ...SCOPE,
  command: {
    type: 'chat.patch_tab_settings',
    tabId: CHAT,
    patch: {
      pendingPlanExit: null,
      planMode: false,
      trackedPlanReviewStatus: 'approved',
    },
    expectedTrackedPlanRevision: { planId: PLAN.planId, revisionNumber: 2 },
    expectedPendingPlanExitRequestId: REVIEW.requestId,
  },
};

const stop = (): Promise<unknown> =>
  Promise.resolve(cancelChatTurnPreparations({ ...SCOPE, chatId: CHAT }));
const lost = (): never => {
  throw new CanopyOutcomeUnknownError();
};

interface Terminal {
  readonly calls: Call[];
  readonly saved: Set<string>;
  readonly typed: SavedTerminalPlan[];
  lease: string;
  revision: number;
  answer: ((call: Call, real: () => Answer) => Answer) | undefined;
  deliver: (() => TerminalPlanDelivery) | undefined;
  readonly take: (
    request: ChatCommandRequest,
    caller?: CanopyCallerDescriptor,
    executionOptions?: object,
  ) => Promise<string>;
}

function terminal(revision = 3): Terminal {
  const kept = new Map<string, Answer>();
  const { signal } = new AbortController();
  let pauses = 0;
  const instruction: Instruction = (_name, call) => {
    self.calls.push(call);
    const real = (): Answer => {
      const known = kept.get(call.mutationId);
      if (known) return known;
      let answer: Answer = { outcome: 'applied' };
      if (call.input.action === 'cancel')
        answer = {
          outcome: self.saved.delete(call.inputId) ? 'applied' : 'not-applied',
        };
      else if (self.saved.size > 0)
        answer = {
          outcome: 'not-applied',
          refusal: { code: 'chat_busy', message: 'The chat is busy.' },
        };
      else self.saved.add(call.inputId);
      if (answer.outcome === 'applied') kept.set(call.mutationId, answer);
      return answer;
    };
    return Promise.resolve().then(() => self.answer?.(call, real) ?? real());
  };
  const connection: TerminalPlanConnection = {
    ledger: createTerminalPlanLedger(() =>
      Promise.resolve({
        signal,
        lease: {
          state: 'active',
          get lease(): { leaseId: string } {
            return { leaseId: self.lease };
          },
        },
        client: {
          signal,
          instruction,
          manifest: {
            get schemaRevisions(): Map<string, number> {
              return new Map([
                ['core.chat.inputDelivery.terminal', self.revision],
              ]);
            },
          },
        },
      }),
    ),
    prepare: () => Promise.resolve(),
    deliver: (plan) => {
      const delivery = self.deliver?.() ?? { status: 'handedOver' as const };
      if (delivery.status === 'handedOver') self.typed.push(plan);
      return Promise.resolve(delivery);
    },
  };
  const self: Terminal = {
    calls: [],
    saved: new Set(),
    typed: [],
    lease: 'lease-1',
    revision,
    answer: undefined,
    deliver: undefined,
    take: async (request, caller = WINDOW, executionOptions) => {
      const taken = await takeTerminalPlanCommand(
        request,
        caller,
        executionOptions,
        () => undefined,
        {
          connection: () => connection,
          readTab: () =>
            Promise.resolve({
              kind: 'chat',
              providerType: 'claude',
              interfaceMode: 'claude-code',
            }),
          pause: (ms) => {
            if (ms === 1_500)
              return new Promise((resolve) => setTimeout(resolve, 50));
            pauses += 1;
            return pauses > 100
              ? new Promise(() => undefined)
              : Promise.resolve();
          },
        },
      );
      if (taken.kind !== 'answered') return taken.kind;
      const { outcome, reason } = taken.result;
      return reason ? `${outcome}: ${reason}` : outcome;
    },
  };
  return self;
}

export function registerTerminalPlanApprovalSuite(): void {
  describe('a plan approved in a Claude Code terminal chat (CAN-9908 row 170)', () => {
    it('is approved only by this computer’s own window, with nothing saved or typed for anyone else', async () => {
      const chat = terminal();
      const paired = remoteBridgeCaller(
        { controllerDeviceId: 'paired-device', bridgeId: 7 },
        ['core.chat.read', 'core.chat.write'],
      );
      for (const request of [CLOSE_REVIEW, approve('message-1')]) {
        for (const caller of [
          paired,
          { ...WINDOW, interfaceKind: 'portal' as const },
          { ...WINDOW, interfaceKind: 'mcp' as const },
          { ...WINDOW, authorityId: 'another-computer' },
          { ...WINDOW, clientInstanceId: 'desktop-main:automation' },
        ])
          expect(await chat.take(request, caller)).toBe(
            `rejected: ${REMOTE_REASON}`,
          );
        expect(await chat.take(request, WINDOW, { remoteInput: true })).toBe(
          `rejected: ${REMOTE_REASON}`,
        );
        expect(await chat.take({ ...request, origin: 'portal' })).toBe(
          `rejected: ${REMOTE_REASON}`,
        );
      }
      expect([chat.calls, chat.typed]).toEqual([[], []]);
    });

    it('is saved once as this process and typed once, and no second approval of it runs', async () => {
      const chat = terminal();
      const send = approve('message-1', { planReviewApproval: REVIEW });
      expect(await chat.take(CLOSE_REVIEW)).toBe('applied');
      expect(chat.calls).toEqual([]);
      expect(await Promise.all([chat.take(send), chat.take(send)])).toEqual([
        'applied',
        'applied',
      ]);
      expect(chat.calls).toMatchObject([
        {
          inputId: 'message-1',
          mainProcessId: MAIN_PROCESS_ID,
          input: {
            action: 'retain',
            plan: { ...PLAN, reviewRequestId: REVIEW.requestId },
          },
        },
      ]);
      expect(await chat.take(approve('message-2'))).toBe(
        'rejected: The chat is busy.',
      );
      expect(chat.typed).toEqual([
        {
          ...SCOPE,
          chatId: CHAT,
          userMessageId: 'message-1',
          text: 'Implement the plan',
          reviewedPlanId: PLAN.planId,
        },
      ]);
    });

    it('is refused with nothing saved by an older service, with other settings or for another review', async () => {
      for (const [revision, request] of [
        [1, approve('old-1')],
        [2, CLOSE_REVIEW],
        [2, approve('old-2', { planReviewApproval: REVIEW })],
        [3, approve('settings', { planMode: true })],
        [
          3,
          approve('other', {
            planReviewApproval: { ...REVIEW, planId: 'plan-2' },
          }),
        ],
      ] as const) {
        const chat = terminal(revision);
        expect(await chat.take(request)).toMatch(/^rejected: /);
        expect([chat.calls, chat.typed]).toEqual([[], []]);
      }
    });

    it.each<[string, (chat: Terminal) => void]>([
      [
        'a Stop comes before the typing',
        (chat): void => {
          chat.answer = (call, real): Answer => {
            if (call.input.action === 'retain') void stop();
            return real();
          };
        },
      ],
      [
        'the lease that saved it is replaced',
        (chat): void => {
          chat.answer = (call, real): Answer => {
            if (call.input.action === 'retain') chat.lease = 'lease-2';
            return real();
          };
        },
      ],
      [
        'the service loses the operation',
        (chat): void => {
          chat.answer = (call, real): Answer => {
            if (call.input.action === 'retain') chat.revision = 0;
            return real();
          };
        },
      ],
      [
        'the terminal part fails',
        (chat): void => {
          chat.deliver = (): never => {
            throw new Error('The terminal part did not load');
          };
        },
      ],
      [
        'every answer to its save is lost',
        (chat): void => {
          chat.answer = (call, real): Answer => {
            const answer = real();
            return call.input.action === 'retain' ? lost() : answer;
          };
        },
      ],
      [
        'the answers to its save and its first take-backs are lost',
        (chat): void => {
          let asks = 0;
          chat.answer = (call, real): Answer => {
            if (call.input.action === 'retain') {
              real();
              return lost();
            }
            return (asks += 1) > 3 ? real() : lost();
          };
        },
      ],
    ])(
      'is taken back and never typed when %s, and can be approved again',
      async (name, fault) => {
        const chat = terminal();
        const id = name.replaceAll(' ', '-');
        fault(chat);
        for (let press = 0; press < 2; press += 1)
          expect(await chat.take(approve(id))).toMatch(/^rejected: /);
        expect([chat.saved.size, chat.typed]).toEqual([0, []]);
        Object.assign(chat, {
          answer: undefined,
          deliver: undefined,
          revision: 3,
        });
        expect(await chat.take(approve(`${id}-again`))).toBe('applied');
        expect(chat.typed).toHaveLength(1);
      },
    );

    it('asks again with the same key when one answer is lost, and types nothing for a save core-daemon refused', async () => {
      const chat = terminal();
      let losses = 1;
      chat.answer = (_call, real): Answer => {
        const answer = real();
        return (losses -= 1) >= 0 ? lost() : answer;
      };
      expect(await chat.take(approve('lost-1'))).toBe('applied');
      expect(chat.calls.map(({ mutationId }) => mutationId)).toEqual([
        'plan-terminal-retain:lost-1',
        'plan-terminal-retain:lost-1',
      ]);
      expect(chat.typed).toHaveLength(1);
      const denied = terminal();
      denied.answer = (): never => {
        throw markCanopyAnswer(
          new CanopyClientError({
            kind: 'permission_denied',
            message: 'A trusted desktop chat session is required.',
            retry: { kind: 'never' },
          }),
        );
      };
      expect(await denied.take(approve('denied'))).toMatch(/^rejected: /);
      expect(denied.calls).toHaveLength(1);
      expect(denied.typed).toEqual([]);
    });
  });
}
