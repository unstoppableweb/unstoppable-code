import { RpcRemoteError } from '@canopy/remote-session';
import { createChannelClient } from '@canopy/ipc-canopy-client/channel-client';
import { createChatRecoveryHandlers } from '@canopy/ipc-canopy-client/chat-recovery';
import type { RemoteOperationFailure } from '@canopy/protocol/remote-control';
import type { ChatResolvePlanExitResult } from '@canopy/app-core';
import {
  approveRemoteControlPlan,
  pickPlanReview,
} from '@/lib/remote-control/plan-review';
import { createDirectControlClient } from '../client';
import { toDirectError } from '../owner-host';
import {
  DIRECT_PROTOCOL_VERSION,
  type DirectPort,
  type TabMessage,
} from '../protocol';

const DEVICE = 'A'.repeat(22);
const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const APPROVAL = {
  requestId: 'plan-req-1',
  planId: 'plan-1',
  revisionNumber: 2,
};
const WAITING_PLAN_STATE = {
  tabsFile: {
    tabs: [
      {
        id: 'chat-1',
        planMode: true,
        pendingPlanExit: { plan: 'Ship it', source: 'claude' },
        pendingPlanExitRequestId: 'plan-req-1',
        trackedPlanSource: 'claude',
        trackedPlanReviewStatus: 'pending',
        trackedPlanId: 'plan-1',
        latestRevisionNumber: 2,
      },
    ],
  },
};

function ownerPort(failure: RpcRemoteError): {
  port: DirectPort;
  channels: string[];
} {
  const channels: string[] = [];
  let listener: ((data: unknown) => void) | null = null;
  const answer = (message: unknown): void => {
    queueMicrotask(() => listener?.(structuredClone(message)));
  };
  const port: DirectPort = {
    postMessage(message) {
      const sent = message as TabMessage;
      if (sent.type !== 'invoke') return;
      channels.push(sent.channel);
      const v = DIRECT_PROTOCOL_VERSION;
      if (sent.channel === 'chat:get-state')
        answer({ v, type: 'result', id: sent.id, value: WAITING_PLAN_STATE });
      else
        answer({
          v,
          type: 'error',
          id: sent.id,
          error: toDirectError(failure),
        });
    },
    sendsPrivately: () => true,
    onMessage(next) {
      listener = next;
      return () => {
        listener = null;
      };
    },
    close() {
      listener = null;
    },
  };
  return { port, channels };
}

async function approveOverWeb(
  advice: RemoteOperationFailure | undefined,
  reply: { outcome: string; reason?: string } = { outcome: 'applied' },
): Promise<{
  result: ChatResolvePlanExitResult;
  channels: string[];
  commands: number;
}> {
  const failure = new RpcRemoteError(
    'Something went wrong.',
    'app.unexpected',
    advice,
  );
  const { port, channels } = ownerPort(failure);
  const client = createDirectControlClient({
    port,
    accountKey: 'account-1',
    authGeneration: 'g1',
  });
  let commands = 0;
  const recovery = createChatRecoveryHandlers({
    channels: createChannelClient(client.transport(DEVICE)),
    now: () => '2026-12-02T10:00:00.000Z',
    chatCommand: () => {
      commands += 1;
      return Promise.resolve({ commandId: 'c', reply });
    },
  });
  const result = await recovery.resolvePlanExit({
    ...SCOPE,
    chatId: 'chat-1',
    approval: APPROVAL,
  });
  client.detach();
  return { result, channels, commands };
}

describe('web Remote Control plan write refusal (CAN-8678)', () => {
  it('answers conflict when the computer refuses the bound plan write, and sends nothing after it', async () => {
    const { result, channels } = await approveOverWeb({
      status: 'conflict',
      retry: { kind: 'after_refresh' },
    });
    expect(result).toEqual({ outcome: 'conflict' });
    expect(channels).toEqual(['chat:get-state', 'tracked-plans:update']);
  });

  it.each([
    ['without advice', undefined],
    [
      'with unavailable advice',
      { status: 'unavailable', retry: { kind: 'same_request' } } as const,
    ],
  ])(
    'answers approved_not_started when the plan write fails %s',
    async (_label, advice) => {
      const { result } = await approveOverWeb(advice);
      expect(result).toEqual({ outcome: 'approved_not_started' });
    },
  );
});

describe('web Remote Control plan approval the computer refuses (CAN-9910)', () => {
  it.each([
    ['rejected', 'This plan can’t be approved from here.'],
    ['conflict', 'This plan was already answered'],
  ])(
    'answers %s as the computer did, says so, and sends nothing after it',
    async (outcome, copy) => {
      const { result, channels, commands } = await approveOverWeb(undefined, {
        outcome,
        reason: 'From the computer.',
      });
      expect(result).toEqual({ outcome });
      expect(channels).toEqual(['chat:get-state']);
      expect(commands).toBe(1);
      await expect(
        approveRemoteControlPlan(
          {
            send: undefined,
            target: { ...SCOPE, chatId: 'chat-1' },
            resolvePlanExit: () => Promise.resolve(result),
          },
          { ...APPROVAL, source: 'claude' },
          APPROVAL,
        ),
      ).rejects.toThrow(copy);
    },
  );
});

describe('web Remote Control plan review sources (CAN-8904)', () => {
  it('takes an Antigravity review the computer projects, and drops a Cursor one, which no computer implements yet', () => {
    const review = (source: string): Record<string, unknown> => ({
      planReview: {
        source,
        requestId: 'plan-req-1',
        planId: 'plan-1',
        revisionNumber: 2,
      },
    });
    expect(pickPlanReview(review('antigravity'))).toEqual({
      source: 'antigravity',
      requestId: 'plan-req-1',
      planId: 'plan-1',
      revisionNumber: 2,
    });
    expect(pickPlanReview(review('cursor'))).toBeNull();
  });
});
