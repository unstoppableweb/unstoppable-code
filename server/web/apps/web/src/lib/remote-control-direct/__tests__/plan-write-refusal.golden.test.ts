import { RpcRemoteError } from '@canopy/remote-session';
import { createChannelClient } from '@canopy/ipc-canopy-client/channel-client';
import { createChatRecoveryHandlers } from '@canopy/ipc-canopy-client/chat-recovery';
import type { RemoteOperationFailure } from '@canopy/protocol/remote-control';
import { pickPlanReview } from '@/lib/remote-control/plan-review';
import { createDirectControlClient } from '../client';
import { toDirectError } from '../owner-host';
import {
  DIRECT_PROTOCOL_VERSION,
  type DirectPort,
  type TabMessage,
} from '../protocol';

// Golden (CAN-8678): a web Remote Control plan approval whose bound plan write
// the computer refuses answers `conflict`. The refusal crosses the paired
// session as curated advice only (status and retry, no operation code), so the
// owner hands that advice to the tab and the tab's error keeps it for the
// shared approval to recognize. Any other failure of the write still answers
// `approved_not_started`, since it may have applied.

const DEVICE = 'A'.repeat(22);
const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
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

/** An owner that reads the chat and answers the plan write with `failure`. */
function ownerPort(failure: RpcRemoteError): {
  port: DirectPort;
  channels: string[];
} {
  const channels: string[] = [];
  let listener: ((data: unknown) => void) | null = null;
  const answer = (message: unknown): void => {
    // The owner and the tab sit in different contexts: only clones cross.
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
): Promise<{ result: unknown; channels: string[] }> {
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
  const recovery = createChatRecoveryHandlers({
    channels: createChannelClient(client.transport(DEVICE)),
    now: () => '2026-12-02T10:00:00.000Z',
    chatCommand: () =>
      Promise.resolve({ commandId: 'c', reply: { outcome: 'applied' } }),
  });
  const result = await recovery.resolvePlanExit({
    ...SCOPE,
    chatId: 'chat-1',
    approval: { requestId: 'plan-req-1', planId: 'plan-1', revisionNumber: 2 },
  });
  client.detach();
  return { result, channels };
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
