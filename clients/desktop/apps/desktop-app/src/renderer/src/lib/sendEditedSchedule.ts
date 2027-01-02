import { create } from 'zustand';
import type { SendMessageDispatchOptions } from '@/stores/chat/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { ownsLocalSend } from '@/stores/chat/local-send-owner';
import { wasSavedThenRefused } from '@/lib/saved-refusal';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

type Receipt = {
  ok: boolean;
  activity?: { updatedAt: string; enabled: boolean };
};

export const useScheduleWarnings = create<ReadonlySet<string>>(() => new Set());

export function scheduleWarningKey(
  account: string,
  target: { projectId: string; worktreeId: string; chatId: string },
): string {
  return JSON.stringify([
    account,
    target.projectId,
    target.worktreeId,
    target.chatId,
  ]);
}

export function setScheduleWarning(key: string, show: boolean): void {
  const keys = new Set(useScheduleWarnings.getState());
  if (show) keys.add(key);
  else keys.delete(key);
  useScheduleWarnings.setState(keys, true);
}

type Outcome = 'accepted' | 'saved' | 'refused' | 'uncertain' | 'departed';

export async function dispatchEditedSchedule(
  send: (options: SendMessageDispatchOptions) => Promise<void>,
  keepEdit: () => void,
  warn: () => void,
): Promise<Outcome> {
  let outcome: Outcome | undefined;
  const refused = (): boolean => {
    if (outcome === undefined) {
      outcome = 'refused';
      keepEdit();
    }
    return outcome === 'refused';
  };
  await send({
    awaitHostQueueDispatch: true,
    composerAttachmentsReserved: true,
    onPreDispatchRejected: refused,
    onDispatchRejected: (reason) => {
      if (wasSavedThenRefused(reason)) outcome ??= 'saved';
      else if (reason) refused();
    },
    onDispatchAccepted: () => {
      outcome ??= 'accepted';
    },
    onQueuedWithoutDispatch: () => {
      outcome ??= 'accepted';
    },
    onDispatchUncertain: () => {
      outcome = 'uncertain';
    },
    onOwnerChanged: () => {
      outcome = 'departed';
      warn();
    },
  });
  if (outcome === undefined) warn();
  return outcome ?? 'uncertain';
}

export async function sendEditedSchedule(
  owner: number | undefined,
  revision: string,
  update: (
    enabled: boolean,
    expected: string,
    generation?: number,
  ) => Promise<Receipt>,
  dispatch: () => Promise<Outcome>,
  warn: () => void,
): Promise<void> {
  if (!ownsLocalSend(owner)) return;
  const stamp =
    owner === undefined
      ? undefined
      : useWorkspaceContextStore.getState().identityGeneration;
  if (stamp === null) return warn();
  try {
    const disabled = await update(false, revision, stamp);
    if (
      !disabled.ok ||
      !disabled.activity ||
      disabled.activity.enabled ||
      !ownsLocalSend(owner)
    )
      return warn();
    const outcome = await dispatch();
    if (outcome !== 'refused') return;
    if (!ownsLocalSend(owner)) return warn();
    const restored = await update(true, disabled.activity.updatedAt, stamp);
    if (!restored.ok || !restored.activity?.enabled) warn();
  } catch (error) {
    reportClientAppError(error);
    warn();
  }
}
