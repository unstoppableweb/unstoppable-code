import type { TrackedPlanSource } from '@canopy/desktop-shared/types';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import type {
  ContentPanelOpenResult,
  ContentPanelOrigin,
} from '@/lib/panels/chat-panel-sync';
import { isPlanPanelScope } from '@/lib/panels/plan-panel-identity';
import {
  openPlanPanel,
  planPanelOriginForWorktree,
} from '@/lib/panels/plan-panel-open';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { useActivityStore } from '@/stores/activityStore';
import { waitForWorktreeHydration } from '@/stores/chat/hydration';
import { useChatStore } from '@/stores/chatStore';
import {
  chatFailurePlace,
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  createTrackedPlan,
  getTrackedPlan,
} from '@/client/desktop-plan-client';
import { useProjectsStore } from '@/stores/projectsStore';

export interface TrackedPlanRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
}

export interface OpenTrackedPlanOptions {
  readonly navigate?: boolean;
  readonly origin?: ContentPanelOrigin;
  readonly reportFailure?: boolean;
}

export type OpenTrackedPlanResult =
  | ContentPanelOpenResult
  | { readonly status: 'worktree-unavailable' };

export interface PendingPlanExitRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly source: TrackedPlanSource;
  readonly content: string;
}

const UNAVAILABLE: OpenTrackedPlanResult = { status: 'unavailable' };
const FAILED: OpenTrackedPlanResult = { status: 'failed' };
const WORKTREE_UNAVAILABLE: OpenTrackedPlanResult = {
  status: 'worktree-unavailable',
};

const UNAVAILABLE_MESSAGE = 'This plan is no longer available.';
const FAILED_MESSAGE = "Couldn't open the plan. Try again.";
const WORKTREE_UNAVAILABLE_MESSAGE =
  "Couldn't open the plan. Its worktree is no longer available.";

function worktreeKeyOf(ref: TrackedPlanRef): string {
  return `${ref.projectId}/${ref.worktreeId}`;
}

function isOwnerOnScreen(ref: TrackedPlanRef): boolean {
  const selected = useChatStore.getState().selectedWorktree;
  return (
    useNavigationStore.getState().activePage === 'main' &&
    selected?.projectId === ref.projectId &&
    selected.worktreeId === ref.worktreeId
  );
}

function canNavigateToOwner(ref: TrackedPlanRef): boolean {
  const { projects, hasHydratedProjects } = useProjectsStore.getState();
  return canNavigateToWorktreeFromSidebarItems(
    projects,
    ref.projectId,
    ref.worktreeId,
    hasHydratedProjects,
  );
}

async function bringUpOwningWorktree(ref: TrackedPlanRef): Promise<boolean> {
  if (isOwnerOnScreen(ref)) {
    dismissPageLikeViewers();
    return true;
  }
  if (!canNavigateToOwner(ref)) return false;
  dismissPageLikeViewers();
  useNavigationStore.getState().navigate('main');
  await useChatStore
    .getState()
    .loadTabsForTarget(ref.projectId, ref.worktreeId);
  await waitForWorktreeHydration(worktreeKeyOf(ref));
  useChatStore.getState().selectWorktree(ref.projectId, ref.worktreeId);
  return true;
}

async function openWithoutReporting(
  ref: TrackedPlanRef,
  options: OpenTrackedPlanOptions,
): Promise<OpenTrackedPlanResult> {
  if (!isPlanPanelScope(ref.projectId)) return UNAVAILABLE;
  try {
    if (options.navigate !== false && !(await bringUpOwningWorktree(ref))) {
      return WORKTREE_UNAVAILABLE;
    }
    const origin =
      options.origin ?? planPanelOriginForWorktree(worktreeKeyOf(ref));
    return await openPlanPanel(
      { projectId: ref.projectId, worktreeId: ref.worktreeId },
      ref.planId,
      origin === undefined ? {} : { origin },
    );
  } catch {
    return FAILED;
  }
}

function failureMessage(result: OpenTrackedPlanResult): string | null {
  switch (result.status) {
    case 'unavailable':
      return UNAVAILABLE_MESSAGE;
    case 'failed':
      return FAILED_MESSAGE;
    case 'worktree-unavailable':
      return WORKTREE_UNAVAILABLE_MESSAGE;
    default:
      return null;
  }
}

function reportOpenFailure(
  ref: TrackedPlanRef,
  options: OpenTrackedPlanOptions,
  result: OpenTrackedPlanResult,
): void {
  const message = failureMessage(result);
  if (message === null) return;
  const chatId = options.origin?.chatTabId;
  raiseActionFailure(
    chatId === undefined
      ? worktreeFailurePlace(ref)
      : chatFailurePlace({ ...ref, chatId }),
    {
      source: 'plan-open',
      message,
      ...(result.status === 'failed'
        ? {
            retry: (): Promise<OpenTrackedPlanResult> =>
              openTrackedPlan(ref, options),
          }
        : {}),
    },
  );
}

export async function openTrackedPlan(
  ref: TrackedPlanRef,
  options: OpenTrackedPlanOptions = {},
): Promise<OpenTrackedPlanResult> {
  const result = await openWithoutReporting(ref, options);
  if (options.reportFailure !== false) reportOpenFailure(ref, options, result);
  return result;
}

export async function openPendingPlanExit(
  exit: PendingPlanExitRef,
  planId: string,
): Promise<OpenTrackedPlanResult> {
  const { projectId, worktreeId } = exit;
  const plan =
    (await getTrackedPlan({ projectId, worktreeId, planId })) ??
    (await createTrackedPlan({
      projectId,
      worktreeId,
      id: planId,
      source: exit.source,
      content: exit.content,
      reviewStatus: 'pending',
      chatId: exit.chatId,
    }));
  useActivityStore.getState().commitTrackedPlanUpdate(plan);
  return openTrackedPlan(
    { projectId, worktreeId, planId: plan.id },
    { navigate: false, origin: { chatTabId: exit.chatId } },
  );
}
