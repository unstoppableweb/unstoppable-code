import { randomUUID } from 'node:crypto';
import {
  CoreChatLifecycleResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { logMainProcessWarn } from '../lib/main-process-logging';

interface PlanChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface PlanRevision {
  readonly planId: string;
  readonly revisionNumber: number;
}

export interface HeldApproval extends PlanRevision {
  readonly requestId?: string;
  readonly recordWas: Pick<TrackedPlanData, 'reviewStatus' | 'dismissedAt'>;
}

const MAX_HELD = 256;
const held = new Map<string, HeldApproval & { readonly by: string }>();

const keyOf = ({ projectId, worktreeId, chatId }: PlanChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const approverOf = (caller: CanopyCallerDescriptor): string => {
  const bridge = remoteBridgeOfCaller(caller);
  return bridge ? `device:${bridge.controllerDeviceId}` : 'window';
};

export function holdPlanApproval(
  chat: PlanChat,
  caller: CanopyCallerDescriptor,
  approval: HeldApproval,
): void {
  const key = keyOf(chat);
  held.delete(key);
  held.set(key, { ...approval, by: approverOf(caller) });
  const [oldest] = held.keys();
  if (held.size > MAX_HELD && oldest !== undefined) held.delete(oldest);
}

async function reopenReview(
  { projectId, worktreeId, chatId }: PlanChat,
  { planId, revisionNumber }: PlanRevision,
  requestId: string,
): Promise<boolean> {
  const { openDaemonChatSession } =
    await import('../canopy-runtime/daemon-chat-session');
  const client = await openDaemonChatSession('electron-main:chat-messaging', [
    'core.chat.write',
  ]);
  const commandId = `plan-review-reopen-${randomUUID()}`;
  const { outcome } = CoreChatLifecycleResultSchema.parse(
    await client.instruction(
      'core.chat.update',
      {
        projectId,
        worktreeId,
        commandId,
        action: {
          type: 'chat.reopen_plan_review',
          tabId: chatId,
          requestId,
          planId,
          revisionNumber,
        },
        _meta: { idempotencyKey: commandId },
      },
      { metadata: { idempotencyKey: commandId } },
    ),
  );
  return outcome === 'applied' || outcome === 'already_applied';
}

async function holdsStart(
  chat: PlanChat,
  userMessageId: string,
): Promise<boolean> {
  const { readChatTabsFile, withMainHostedChatReads } =
    await import('../lib/chat-tabs-reader');
  const { tabs } = await withMainHostedChatReads(chat, () =>
    readChatTabsFile(chat.projectId, chat.worktreeId),
  );
  const tab = tabs.find(({ id }) => id === chat.chatId);
  return tab?.trackedPlanImplementation?.userMessageId === userMessageId;
}

async function takeApprovalBack(
  chat: PlanChat,
  { planId, revisionNumber, requestId, recordWas }: HeldApproval,
  userMessageId: string,
): Promise<void> {
  if (
    requestId === undefined
      ? await holdsStart(chat, userMessageId)
      : !(await reopenReview(chat, { planId, revisionNumber }, requestId))
  )
    return;
  const { updateTrackedPlan } = await import('../lib/plan-persistence');
  await updateTrackedPlan({
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    planId,
    reviewStatus: recordWas.reviewStatus,
    approvedAt: null,
    dismissedAt: recordWas.dismissedAt ?? null,
    expectedRevision: revisionNumber,
    expectedReviewStatus: 'approved',
  });
}

export async function settlePlanApproval(
  { command, projectId, worktreeId }: ChatCommandRequest,
  caller: CanopyCallerDescriptor,
  { outcome }: ChatCommandResult,
): Promise<void> {
  if (command.type !== 'chat.send_message') return;
  const plan = command.trackedPlanImplementation;
  const chat = { projectId, worktreeId, chatId: command.chatId };
  const approval = held.get(keyOf(chat));
  if (
    !plan ||
    !approval ||
    approval.by !== approverOf(caller) ||
    approval.planId !== plan.planId ||
    approval.revisionNumber !== plan.revisionNumber
  )
    return;
  held.delete(keyOf(chat));
  if (outcome === 'applied' || outcome === 'already_applied') return;
  try {
    await takeApprovalBack(chat, approval, command.userMessageId);
  } catch (error) {
    logMainProcessWarn(
      `[plan-send] The review of chat ${chat.chatId} could not be opened again`,
      error,
    );
  }
}
