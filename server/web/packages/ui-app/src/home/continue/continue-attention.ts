export const CONTINUE_ATTENTION_KINDS = [
  'question',
  'tool-approval',
  'plan-review',
  'unread',
] as const;

export type ContinueAttentionKind = (typeof CONTINUE_ATTENTION_KINDS)[number];

export type ContinueNeedsInputKind = Exclude<ContinueAttentionKind, 'unread'>;

export type ContinueAttentionTarget =
  | {
      readonly kind: 'chat';
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    }
  | {
      readonly kind: 'worktree';
      readonly workspaceId: string;
      readonly worktreeId: string;
    };

export interface ContinueAttentionItem {
  readonly kind: ContinueAttentionKind;
  readonly target: ContinueAttentionTarget;
  readonly workspaceName: string;
  readonly worktreeName: string;
  readonly chatTitle?: string;
  readonly eventAt?: number;
  readonly completed?: boolean;
}

export interface ContinueLastViewed {
  readonly workspaceId: string;
  readonly worktreeId?: string;
  readonly destinationName: string;
  readonly workspaceName: string;
  readonly activity?: string | null;
  readonly chatTitle?: string;
  readonly worktreeName?: string;
}

export interface LastViewedNameInput {
  readonly worktreeLabel?: string;
  readonly chatTitle?: string;
  readonly branchName?: string;
  readonly fallbackName: string;
}

export type LastViewedNames = Pick<
  ContinueLastViewed,
  'destinationName' | 'chatTitle' | 'worktreeName'
>;

function usableName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveLastViewedNames({
  worktreeLabel,
  chatTitle,
  branchName,
  fallbackName,
}: LastViewedNameInput): LastViewedNames {
  const label = usableName(worktreeLabel);
  const title = usableName(chatTitle);
  const branch = usableName(branchName);
  const destinationName = label ?? title ?? branch ?? fallbackName.trim();
  const titleIsDestination = label === undefined && title !== undefined;
  return {
    destinationName,
    ...(title !== undefined && title !== destinationName
      ? { chatTitle: title }
      : {}),
    ...(titleIsDestination && branch !== undefined && branch !== title
      ? { worktreeName: branch }
      : {}),
  };
}

export interface ContinueInterruptedTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

const KIND_PRIORITY: Readonly<Record<ContinueAttentionKind, number>> = {
  question: 0,
  'tool-approval': 1,
  'plan-review': 2,
  unread: 3,
};

export const CONTINUE_UNREAD_ROW_LIMIT = 3;

export function continueAttentionTargetKey(
  target: ContinueAttentionTarget,
): string {
  const base = `${target.workspaceId}\u0000${target.worktreeId}`;
  return target.kind === 'chat'
    ? `chat\u0000${base}\u0000${target.chatId}`
    : `worktree\u0000${base}`;
}

function validEventAt(item: ContinueAttentionItem): number | undefined {
  return item.eventAt !== undefined && Number.isFinite(item.eventAt)
    ? item.eventAt
    : undefined;
}

function compareItems(
  left: ContinueAttentionItem,
  right: ContinueAttentionItem,
): number {
  const byKind = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind];
  if (byKind !== 0) return byKind;
  const leftAt = validEventAt(left);
  const rightAt = validEventAt(right);
  if (leftAt !== rightAt) {
    if (leftAt === undefined) return 1;
    if (rightAt === undefined) return -1;
    return rightAt - leftAt;
  }
  const leftKey = continueAttentionTargetKey(left.target);
  const rightKey = continueAttentionTargetKey(right.target);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function supersedes(
  candidate: ContinueAttentionItem,
  current: ContinueAttentionItem,
): boolean {
  const byKind = KIND_PRIORITY[candidate.kind] - KIND_PRIORITY[current.kind];
  if (byKind !== 0) return byKind < 0;
  const candidateAt = validEventAt(candidate);
  const currentAt = validEventAt(current);
  if (candidateAt === undefined) return false;
  return currentAt === undefined || candidateAt > currentAt;
}

export function rankContinueAttention(
  items: readonly ContinueAttentionItem[],
): ContinueAttentionItem[] {
  const byTarget = new Map<string, ContinueAttentionItem>();
  for (const item of items) {
    const key = continueAttentionTargetKey(item.target);
    const current = byTarget.get(key);
    if (current === undefined || supersedes(item, current)) {
      byTarget.set(key, item);
    }
  }
  return Array.from(byTarget.values()).sort(compareItems);
}

export interface ContinueSectionModel {
  readonly needsInput: readonly ContinueAttentionItem[];
  readonly unread: readonly ContinueAttentionItem[];
  readonly unreadTotal: number;
  readonly unreadOverflowCount: number;
  readonly shownAttention: readonly ContinueAttentionItem[];
  readonly hiddenAttentionCount: number;
  readonly lastViewedVisible: boolean;
  readonly interruptedVisible: boolean;
  readonly visible: boolean;
}

export interface ContinueSectionModelInput {
  readonly attention: readonly ContinueAttentionItem[];
  readonly lastViewed?: ContinueLastViewed | null;
  readonly interruptedVisible?: boolean;
  readonly interruptedTarget?: ContinueInterruptedTarget | null;
  readonly hasUnreadOverflowDestination?: boolean;
  readonly shownAttentionRows?: number;
}

export function isLastViewedSuppressed(
  lastViewed: ContinueLastViewed,
  attention: readonly ContinueAttentionItem[],
): boolean {
  if (lastViewed.worktreeId === undefined) return false;
  return attention.some(
    (item) =>
      item.target.workspaceId === lastViewed.workspaceId &&
      item.target.worktreeId === lastViewed.worktreeId,
  );
}

export function isLastViewedMergedIntoInterrupted(
  lastViewed: ContinueLastViewed,
  interruptedTarget: ContinueInterruptedTarget | null,
  interruptedVisible: boolean,
): boolean {
  return (
    interruptedVisible &&
    interruptedTarget !== null &&
    interruptedTarget.workspaceId.trim().length > 0 &&
    interruptedTarget.worktreeId.trim().length > 0 &&
    lastViewed.worktreeId !== undefined &&
    interruptedTarget.workspaceId === lastViewed.workspaceId &&
    interruptedTarget.worktreeId === lastViewed.worktreeId
  );
}

export function buildContinueSectionModel({
  attention,
  lastViewed = null,
  interruptedVisible = false,
  interruptedTarget = null,
  hasUnreadOverflowDestination = false,
  shownAttentionRows = Number.POSITIVE_INFINITY,
}: ContinueSectionModelInput): ContinueSectionModel {
  const ranked = rankContinueAttention(attention);
  const needsInput = ranked.filter((item) => item.kind !== 'unread');
  const allUnread = ranked.filter((item) => item.kind === 'unread');
  const unread =
    hasUnreadOverflowDestination && allUnread.length > CONTINUE_UNREAD_ROW_LIMIT
      ? allUnread.slice(0, CONTINUE_UNREAD_ROW_LIMIT)
      : allUnread;
  const shownAttention = [...needsInput, ...unread].slice(
    0,
    shownAttentionRows,
  );
  const lastViewedVisible =
    lastViewed !== null &&
    !isLastViewedSuppressed(lastViewed, shownAttention) &&
    !isLastViewedMergedIntoInterrupted(
      lastViewed,
      interruptedTarget,
      interruptedVisible,
    );
  return {
    needsInput,
    unread,
    unreadTotal: allUnread.length,
    unreadOverflowCount: allUnread.length - unread.length,
    shownAttention,
    hiddenAttentionCount:
      needsInput.length + unread.length - shownAttention.length,
    lastViewedVisible,
    interruptedVisible,
    visible:
      interruptedVisible ||
      needsInput.length > 0 ||
      allUnread.length > 0 ||
      lastViewedVisible,
  };
}

export function continueAttentionStatus(item: ContinueAttentionItem): string {
  switch (item.kind) {
    case 'question':
      return 'is waiting for your answer';
    case 'tool-approval':
      return 'is waiting for your approval';
    case 'plan-review':
      return 'has a plan for you to review';
    case 'unread':
      return item.completed === true && item.target.kind === 'chat'
        ? 'finished'
        : 'has unread updates';
  }
}

export function continueAttentionSubject(item: ContinueAttentionItem): string {
  return item.target.kind === 'chat' && item.chatTitle
    ? item.chatTitle
    : item.worktreeName;
}

export function sameContinueAttentionItems(
  left: readonly ContinueAttentionItem[],
  right: readonly ContinueAttentionItem[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      item.kind === other.kind &&
      continueAttentionTargetKey(item.target) ===
        continueAttentionTargetKey(other.target) &&
      item.workspaceName === other.workspaceName &&
      item.worktreeName === other.worktreeName &&
      item.chatTitle === other.chatTitle &&
      item.eventAt === other.eventAt &&
      item.completed === other.completed
    );
  });
}

export function countContinueAttentionByKind(
  items: readonly ContinueAttentionItem[],
): Record<ContinueAttentionKind, number> {
  const counts: Record<ContinueAttentionKind, number> = {
    question: 0,
    'tool-approval': 0,
    'plan-review': 0,
    unread: 0,
  };
  for (const item of rankContinueAttention(items)) counts[item.kind] += 1;
  return counts;
}
