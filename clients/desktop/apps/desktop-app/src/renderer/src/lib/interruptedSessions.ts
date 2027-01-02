import type {
  AccountChangeResumeReason,
  AgentProviderType,
  AgentUsageOverview,
  ScheduledActivity,
  UsageLimitedChatTarget,
  UsageLimitedSessionGroup,
  UsageLimitedSessionItem,
  UsageLimitedSessionTarget,
} from '@canopy/desktop-shared/types';
import {
  EMPTY_RESUME_READINESS_SUMMARY,
  sessionResumeReadiness,
  summarizeResumeReadiness,
  type ResumeReadinessSummary,
  type SessionResumeReadiness,
} from '@/lib/usage-limit/resume-availability';
import { hasPendingUsageLimitResume } from './scheduledUsageLimitResume';

export type InterruptedSessionEntry =
  | {
      readonly key: string;
      readonly kind: 'chat';
      readonly title: string;
      readonly workspaceId?: string;
      readonly workspaceName: string;
      readonly target: UsageLimitedChatTarget;
      readonly worktreeName: string;
      readonly readiness: SessionResumeReadiness;
    }
  | {
      readonly key: string;
      readonly kind: 'pipeline';
      readonly title: string;
      readonly workspaceId?: string;
      readonly workspaceName: string;
      readonly executionId: string;
      readonly readiness: SessionResumeReadiness;
    };

export interface InterruptedSessionsSummary {
  count: number;
  readiness: ResumeReadinessSummary;
  signature: string;
  sessions: readonly InterruptedSessionEntry[];
}

export const EMPTY_INTERRUPTED_SESSIONS: InterruptedSessionsSummary = {
  count: 0,
  readiness: EMPTY_RESUME_READINESS_SUMMARY,
  signature: '',
  sessions: [],
};

export function interruptedSessionKey(
  session: UsageLimitedSessionItem | UsageLimitedSessionTarget,
): string {
  return session.kind === 'chat'
    ? `chat:${session.projectId}/${session.worktreeId}/${session.chatId}`
    : `pipeline:${session.executionId}/${JSON.stringify([...session.statusReasonIds].sort())}`;
}

export async function resolveInterruptedSessionProviders(
  groups: UsageLimitedSessionGroup[],
): Promise<UsageLimitedSessionGroup[]> {
  const resolved = await Promise.all(
    groups.map(async (group) => ({
      ...group,
      sessions: (
        await Promise.all(
          group.sessions.map(async (session) => {
            if (session.kind === 'chat' || session.statusReasonIds.length < 2)
              return [session];
            try {
              const result = await window.pipelines.getExecution(
                session.executionId,
              );
              if (!result.success || !result.data)
                throw new Error('Pipeline interruption unavailable');
              const reasons = result.data.status_reasons ?? [];
              const byProvider = new Map<
                AgentProviderType | undefined,
                string[]
              >();
              for (const id of session.statusReasonIds) {
                const reason = reasons.find((candidate) => candidate.id === id);
                if (!reason && result.data.shutdown_checkpoint?.id !== id) {
                  throw new Error('Pipeline interruption unavailable');
                }
                const provider = reason?.provider;
                const ids = byProvider.get(provider) ?? [];
                ids.push(id);
                byProvider.set(provider, ids);
              }
              if (byProvider.size < 2) return [session];
              return Array.from(byProvider, ([provider, statusReasonIds]) => {
                const scopedReasons = reasons.filter((reason) =>
                  statusReasonIds.includes(reason.id),
                );
                const resumeReasons = scopedReasons.map(
                  (reason): AccountChangeResumeReason =>
                    reason.kind === 'provider_authentication_required'
                      ? 'authentication'
                      : reason.kind === 'provider_sign_in'
                        ? 'provider_sign_in'
                        : reason.kind === 'app_shutdown' ||
                            reason.kind === 'core_lost'
                          ? 'app_shutdown'
                          : 'usage_limit',
                );
                if (
                  result.data?.shutdown_checkpoint &&
                  statusReasonIds.includes(result.data.shutdown_checkpoint.id)
                ) {
                  resumeReasons.push('app_shutdown');
                }
                const resetTimes = scopedReasons
                  .map((reason) =>
                    reason.resets_at ? Date.parse(reason.resets_at) : NaN,
                  )
                  .filter(Number.isFinite);
                return {
                  ...session,
                  provider,
                  statusReasonIds,
                  resumeReasons: Array.from(new Set(resumeReasons)),
                  resetsAt:
                    resetTimes.length > 0 ? Math.max(...resetTimes) : undefined,
                  pausedStepCount:
                    scopedReasons.length > 0
                      ? new Set(
                          scopedReasons.map((reason) =>
                            reason.source
                              ? `${reason.source.job_id}.${reason.source.step_id}`
                              : reason.id,
                          ),
                        ).size
                      : session.pausedStepCount,
                  modelLabels: Array.from(
                    new Set(
                      scopedReasons.flatMap((reason) =>
                        reason.model ? [reason.model] : [],
                      ),
                    ),
                  ),
                };
              });
            } catch {
              return [];
            }
          }),
        )
      ).flat(),
    })),
  );
  return resolved.filter((group) => group.sessions.length > 0);
}

export function excludeScheduledResumeSessions(
  groups: UsageLimitedSessionGroup[],
  activities: readonly ScheduledActivity[],
  now: number,
  retainKeys?: ReadonlySet<string>,
): UsageLimitedSessionGroup[] {
  return groups
    .map((group) => ({
      ...group,
      sessions: group.sessions.filter(
        (session) =>
          session.kind !== 'chat' ||
          retainKeys?.has(interruptedSessionKey(session)) === true ||
          !hasPendingUsageLimitResume(
            activities,
            {
              workspaceId: session.projectId,
              worktreeId: session.worktreeId,
              chatId: session.chatId,
            },
            now,
          ),
      ),
    }))
    .filter((group) => group.sessions.length > 0);
}

export function summarizeInterruptedSessions(
  groups: UsageLimitedSessionGroup[],
  usage?: AgentUsageOverview,
  nowMs: number = Date.now(),
): InterruptedSessionsSummary {
  const entries = new Map<string, InterruptedSessionEntry>();
  for (const group of groups) {
    for (const session of group.sessions) {
      const key = interruptedSessionKey(session);
      entries.set(
        key,
        interruptedSessionEntry(
          key,
          session,
          group,
          sessionResumeReadiness(session, usage, nowMs),
        ),
      );
    }
  }
  if (entries.size === 0) {
    return EMPTY_INTERRUPTED_SESSIONS;
  }
  const sessions = Array.from(entries.values()).sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  const signature = sessions
    .map(({ key, readiness }) =>
      readiness.state === 'waiting' ? `${key}\twaiting` : key,
    )
    .sort()
    .join('\n');
  return {
    count: entries.size,
    readiness: summarizeResumeReadiness(
      sessions.map(({ key, kind, readiness }) => ({ key, kind, readiness })),
    ),
    signature,
    sessions,
  };
}

function interruptedSessionEntry(
  key: string,
  session: UsageLimitedSessionItem,
  group: UsageLimitedSessionGroup,
  readiness: SessionResumeReadiness,
): InterruptedSessionEntry {
  const workspace = {
    ...(group.workspaceId !== undefined
      ? { workspaceId: group.workspaceId }
      : {}),
    workspaceName: group.workspaceName,
  };
  return session.kind === 'chat'
    ? {
        key,
        kind: 'chat',
        title: session.chatTitle,
        ...workspace,
        target: {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          chatId: session.chatId,
        },
        worktreeName: session.worktreeName,
        readiness,
      }
    : {
        key,
        kind: 'pipeline',
        title: session.pipelineName,
        ...workspace,
        executionId: session.executionId,
        readiness,
      };
}

export function shouldShowInterruptedSessionsBanner(
  summary: InterruptedSessionsSummary,
  dismissedSignature: string | null,
): boolean {
  return summary.count > 0 && summary.signature !== dismissedSignature;
}
