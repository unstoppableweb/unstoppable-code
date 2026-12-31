import { runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  ChatStateChangedEvent,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type {
  CoreChatPlanReviewListResult,
  CoreChatWaitingPlan,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlChatPlanReview } from '@canopy/protocol/remote-control/shell';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { projectRemoteControlPlanReview } from '../services/remote-control-plan-review';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import { daemonSession } from './daemon-chat-route';
import {
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

const OPERATION = 'core.chat.planReview.list';

export const DAEMON_PLAN_REVIEW_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

type ReadPlans = {
  readonly status: 'read';
  readonly plans: ReadonlyMap<string, CoreChatWaitingPlan>;
  readonly unreadable: ReadonlySet<string>;
};

export type DaemonWaitingPlans =
  | ReadPlans
  | {
      readonly status: 'unread';
      readonly permanent: boolean;
    };

export interface WaitingPlansOptions {
  readonly route?: () => AgentHostRoute;
  readonly session?: () => Promise<Pick<ElectronDaemonClient, 'query'>>;
}

type ScopeTarget = { readonly projectId: string; readonly worktreeId: string };

function daemonScope(target: ScopeTarget): {
  readonly workspaceId: string;
  readonly worktreeId: string;
} {
  return canonicalDaemonRoutedChatScope({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  });
}

async function readOnDaemon(
  target: ScopeTarget,
  { route, session = daemonSession }: WaitingPlansOptions,
): Promise<CoreChatPlanReviewListResult> {
  if (
    resolveDaemonChatRoute(DAEMON_PLAN_REVIEW_LIST_PLATFORMS, {
      ...(route && { route }),
    })() !== 'daemon'
  )
    throw daemonOnly(OPERATION);
  const scope = daemonScope(target);
  return runAgentHostRead({
    operation: OPERATION,
    daemon: async (attempt) => {
      const client = await session();
      attempt.markReached();
      return client.query('core.chat.planReview.list', { scope });
    },
  });
}

const PERMANENT_KINDS: ReadonlySet<string> = new Set([
  'capability_unavailable',
  'permission_denied',
  'invalid_argument',
  'not_found',
]);

async function readOnce(
  target: ScopeTarget,
  options: WaitingPlansOptions,
): Promise<DaemonWaitingPlans & { readonly kind?: string }> {
  try {
    const { plans, unreadable } = await readOnDaemon(target, options);
    return {
      status: 'read',
      plans: new Map(plans.map((plan) => [plan.chatId, plan])),
      unreadable: new Set(unreadable),
    };
  } catch (error) {
    const typed = typedChatDaemonError(error);
    const kind =
      typed instanceof CanopyOperationError ? typed.payload.kind : 'other';
    return { status: 'unread', permanent: PERMANENT_KINDS.has(kind), kind };
  }
}

export async function readDaemonWaitingPlans(
  target: ScopeTarget,
  options: WaitingPlansOptions = {},
): Promise<DaemonWaitingPlans> {
  let read = await readOnce(target, options);
  if (read.status === 'unread' && !read.permanent)
    read = await readOnce(target, options);
  if (read.status === 'read') return read;
  logMainProcessWarn(
    '[chat-summary] Could not read the waiting plans of a chat scope',
    { kind: read.kind, permanent: read.permanent },
  );
  return { status: 'unread', permanent: read.permanent };
}

const LAST_GOOD_SCOPES = 64;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000] as const;

const lastGood = new Map<string, ReadPlans>();
const retriesTaken = new Map<string, number>();

const keyOf = (target: ScopeTarget): string => {
  const { workspaceId, worktreeId } = daemonScope(target);
  return JSON.stringify([workspaceId, worktreeId]);
};

function keep<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > LAST_GOOD_SCOPES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export interface SummaryWaitingPlansOptions extends WaitingPlansOptions {
  readonly stale?: (source: 'daemon.retry', delayMs: number) => void;
}

export async function readWaitingPlansForSummary(
  target: ScopeTarget,
  {
    stale = requestDesktopSessionSnapshotInvalidation,
    ...options
  }: SummaryWaitingPlansOptions = {},
): Promise<DaemonWaitingPlans> {
  const key = keyOf(target);
  const read = await readDaemonWaitingPlans(target, options);
  if (read.status === 'read') {
    keep(lastGood, key, read);
    retriesTaken.delete(key);
    return read;
  }
  const taken = retriesTaken.get(key) ?? 0;
  if (read.permanent) retriesTaken.delete(key);
  else if (taken < RETRY_DELAYS_MS.length) {
    keep(retriesTaken, key, taken + 1);
    stale('daemon.retry', RETRY_DELAYS_MS[taken]);
  }
  return lastGood.get(key) ?? read;
}

export function forgetDaemonWaitingPlans(target: ScopeTarget): void {
  const key = keyOf(target);
  lastGood.delete(key);
  retriesTaken.delete(key);
}

export function resetDaemonWaitingPlansForTests(): void {
  lastGood.clear();
  retriesTaken.clear();
}

export interface DaemonPlanSummaryFields {
  planExitPending?: boolean;
  planReview?: RemoteControlChatPlanReview | null;
}

export function daemonPlanSummaryFields(
  waiting: DaemonWaitingPlans | undefined,
  tab: Pick<PersistedChatTab, 'id' | 'planMode'>,
  surface: string,
): DaemonPlanSummaryFields {
  if (!waiting || waiting.status !== 'read') return {};
  if (waiting.unreadable.has(tab.id))
    return { planExitPending: true, planReview: null };
  const plan = waiting.plans.get(tab.id);
  if (!plan) return { planExitPending: false, planReview: null };
  return {
    planExitPending: true,
    planReview: projectRemoteControlPlanReview(surface, {
      planMode: tab.planMode,
      pendingPlanExit: plan.pendingPlanExit,
      pendingPlanExitRequestId: plan.pendingPlanExitRequestId,
      trackedPlanId: plan.trackedPlanId,
      trackedPlanSource: plan.trackedPlanSource,
      trackedPlanReviewStatus: plan.trackedPlanReviewStatus,
      latestRevisionNumber: plan.latestRevisionNumber,
    }),
  };
}

const PLAN_FIELDS = [
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'planMode',
  'proposalMode',
] as const;

export function mayChangeWaitingPlan(event: ChatStateChangedEvent): boolean {
  return event.changes.some(
    (change) =>
      (change.type === 'tab.metadata_patched' &&
        PLAN_FIELDS.some((field) => field in change.patch)) ||
      (change.type === 'tab.upserted' && change.tab.kind !== 'file') ||
      change.type === 'tab.removed' ||
      (change.type === 'message.upserted' && change.message.role === 'user'),
  );
}

export function stalePlanSummariesOnChatEvent(
  event: ChatStateChangedEvent,
  stale: (
    source: 'chat.plan-review',
  ) => void = requestDesktopSessionSnapshotInvalidation,
): void {
  if (mayChangeWaitingPlan(event)) stale('chat.plan-review');
}
