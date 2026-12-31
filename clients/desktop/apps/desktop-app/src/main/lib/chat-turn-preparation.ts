import type { ChatCancelRequest } from '@canopy/desktop-shared/types';

export interface PendingChatTurnPreparation {
  cancelled: boolean;
  handedOff?: boolean;
  waitForWithdrawal?: () => Promise<void>;
  readonly userMessageId?: string;
  finish: () => void;
}

interface RegisteredPreparation extends PendingChatTurnPreparation {
  readonly onCancel?: () => Promise<void>;
}

const pendingPreparations = new Map<string, Set<RegisteredPreparation>>();
const preparationTargets = new Map<string, ChatCancelRequest>();
function preparationKey(target: ChatCancelRequest): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export function beginChatTurnPreparation(
  target: ChatCancelRequest & {
    readonly userMessageId?: string;
    readonly onCancel?: () => Promise<void>;
  },
): PendingChatTurnPreparation {
  const key = preparationKey(target);
  const pending =
    pendingPreparations.get(key) ?? new Set<RegisteredPreparation>();
  const { userMessageId, onCancel } = target;
  const preparation: RegisteredPreparation = {
    cancelled:
      userMessageId !== undefined &&
      Array.from(pending).some(
        (existing) =>
          existing.cancelled && existing.userMessageId === userMessageId,
      ),
    ...(userMessageId !== undefined ? { userMessageId } : {}),
    ...(onCancel ? { onCancel } : {}),
    finish: (): void => {
      pending.delete(preparation);
      if (pending.size === 0 && pendingPreparations.get(key) === pending) {
        pendingPreparations.delete(key);
        preparationTargets.delete(key);
      }
    },
  };
  pending.add(preparation);
  pendingPreparations.set(key, pending);
  preparationTargets.set(key, {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  });
  return preparation;
}

export function chatTurnPreparationTargets(
  chatId: string,
): ChatCancelRequest[] {
  return Array.from(preparationTargets.values()).filter(
    (target) => target.chatId === chatId,
  );
}

export function snapshotChatTurnPreparations(
  target: ChatCancelRequest,
): ReadonlySet<PendingChatTurnPreparation> {
  return new Set(pendingPreparations.get(preparationKey(target)));
}

export async function cancelChatTurnPreparations(
  target: ChatCancelRequest,
  owns: (preparation: PendingChatTurnPreparation) => boolean = () => true,
  awaitWithdrawal = false,
): Promise<void> {
  const settlements: Promise<void>[] = [];
  const withdrawals: Promise<void>[] = [];
  for (const preparation of Array.from(
    pendingPreparations.get(preparationKey(target)) ?? [],
  )) {
    if (!owns(preparation)) continue;
    const firstCancel = !preparation.cancelled;
    preparation.cancelled = true;
    if (
      awaitWithdrawal &&
      !preparation.handedOff &&
      preparation.waitForWithdrawal
    )
      withdrawals.push(preparation.waitForWithdrawal());
    if (firstCancel && preparation.onCancel)
      settlements.push(preparation.onCancel());
  }
  await Promise.all([Promise.allSettled(settlements), ...withdrawals]);
}
