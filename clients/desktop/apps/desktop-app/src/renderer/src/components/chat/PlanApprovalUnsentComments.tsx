import {
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type Dispatch,
  type JSX,
  type SetStateAction,
} from 'react';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { usePlanComments } from '@/components/plan-explore/usePlanComments';
import { usePlanPanelCommentSubmit } from '@/components/plan-explore/usePlanPanelCommentSubmit';
import {
  usePlanViewData,
  useSharedPlanCommentPull,
} from '@/components/plan-explore/usePlanViewData';
import { SAVE_FIRST, useOpenEdits } from '@/components/shared/openEdits';
import { planViewKey, usePlanViewStore } from '@/stores/planViewStore';
import {
  PlanApprovalPrompt,
  type PlanApprovalUnsentComments,
} from './PlanApprovalPrompt';

export interface PlanApprovalCommentsTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly chatId: string;
}

function usePlanApprovalUnsentComments(
  plan: TrackedPlanData,
  chatId: string,
): PlanApprovalUnsentComments | null {
  useSharedPlanCommentPull(plan);
  const comments = usePlanComments(plan);
  const onSend = usePlanPanelCommentSubmit(plan, comments.submit, null, chatId);
  const key = planViewKey(plan.projectId, plan.worktreeId, plan.id);
  const sending = usePlanViewStore(
    (state) => state.entries[key]?.submitting === true,
  );
  const editing = useOpenEdits((edits) => !!edits[key]);
  const count = comments.stagedCount;
  return useMemo(
    () =>
      count > 0
        ? { count, onSend, sending, ...(editing && { reason: SAVE_FIRST }) }
        : null,
    [count, editing, onSend, sending],
  );
}

type PlanApprovalPromptProps = ComponentProps<typeof PlanApprovalPrompt>;

interface ReportedNotice {
  readonly targetKey: string;
  readonly notice: PlanApprovalUnsentComments | null;
}

type ReportNotice = Dispatch<SetStateAction<ReportedNotice | null>>;

function targetKeyOf(target: PlanApprovalCommentsTarget): string {
  return `${planViewKey(target.projectId, target.worktreeId, target.planId)}/${target.chatId}`;
}

function UnsentCommentsReporter({
  plan,
  chatId,
  targetKey,
  onReport,
}: {
  readonly plan: TrackedPlanData;
  readonly chatId: string;
  readonly targetKey: string;
  readonly onReport: ReportNotice;
}): null {
  const notice = usePlanApprovalUnsentComments(plan, chatId);
  useEffect(() => {
    onReport({ targetKey, notice });
  }, [targetKey, notice, onReport]);
  useEffect(
    () => (): void => {
      onReport((current) =>
        current?.targetKey === targetKey ? null : current,
      );
    },
    [targetKey, onReport],
  );
  return null;
}

function UnsentCommentsSource({
  target,
  targetKey,
  onReport,
}: {
  readonly target: PlanApprovalCommentsTarget;
  readonly targetKey: string;
  readonly onReport: ReportNotice;
}): JSX.Element | null {
  const data = usePlanViewData(target, target.planId);
  return data.status === 'ready' ? (
    <UnsentCommentsReporter
      plan={data.plan}
      chatId={target.chatId}
      targetKey={targetKey}
      onReport={onReport}
    />
  ) : null;
}

export function PlanApprovalPromptWithComments({
  target,
  ...promptProps
}: Omit<PlanApprovalPromptProps, 'unsentComments'> & {
  readonly target: PlanApprovalCommentsTarget | null;
}): JSX.Element {
  const [reported, setReported] = useState<ReportedNotice | null>(null);
  const targetKey = target ? targetKeyOf(target) : null;
  const notice =
    reported !== null && reported.targetKey === targetKey
      ? reported.notice
      : null;
  return (
    <>
      <PlanApprovalPrompt
        {...promptProps}
        {...(notice ? { unsentComments: notice } : {})}
      />
      {target && targetKey && (
        <UnsentCommentsSource
          key={targetKey}
          target={target}
          targetKey={targetKey}
          onReport={setReported}
        />
      )}
    </>
  );
}
