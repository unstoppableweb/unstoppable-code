import { z } from 'zod';
import {
  PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT,
  PAIRED_TASK_OUTPUT_BYTE_LIMIT,
  parseWorkflowRunReply,
} from '@canopy/protocol/remote-control/workflow-run-reply';
import type {
  ActivityLiveBgTasksChatState,
  ActivityReadTaskOutputResponse,
  ActivityReadWorkflowAgentTranscriptResponse,
  TrackedPlanData,
  TrackedPlanListEntry,
  TrackedPlanListWithSkippedResult,
  WorkflowRunState,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import type {
  LiveBgTasksChatRead,
  LiveBgTasksRead,
} from '../../liveBackgroundTaskStore';
import { qualifyPairedId } from './translate';

type ActivityLiveBgTask = ActivityLiveBgTasksChatState['liveTasks'][number];

const TEXT_LIMIT = 512;
const LIST_LIMIT = 200;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const isPairedLocalChatId = (id: string): boolean =>
  /^[^:/]{1,256}$/.test(id);

export const text = (value: unknown): string | null =>
  typeof value === 'string' ? value.slice(0, TEXT_LIMIT) : null;

const LIVE_TASK_TEXT_FIELDS = [
  'toolUseId',
  'description',
  'taskType',
  'workflowName',
  'phase',
  'summary',
] as const;

function pairedLiveTask(value: unknown): ActivityLiveBgTask[] {
  if (!isRecord(value)) return [];
  const taskId = text(value.taskId);
  if (taskId === null) return [];
  const task: ActivityLiveBgTask = { taskId };
  for (const field of LIVE_TASK_TEXT_FIELDS) {
    const fieldText = text(value[field]);
    if (fieldText !== null) task[field] = fieldText;
  }
  const { status, runId } = value;
  if (status === 'pending' || status === 'running' || status === 'paused')
    task.status = status;
  if (typeof runId === 'string' && /^wf_[A-Za-z0-9_-]{1,128}$/.test(runId))
    task.runId = runId;
  return [task];
}

export function pairedLiveChatState(
  value: unknown,
): LiveBgTasksChatRead | null {
  if (
    !isRecord(value) ||
    typeof value.sessionActive !== 'boolean' ||
    !Array.isArray(value.liveTasks)
  )
    return null;
  return {
    sessionActive: value.sessionActive,
    liveTasks: value.liveTasks.slice(0, LIST_LIMIT).flatMap(pairedLiveTask),
    ...(value.liveTasks.length >= LIST_LIMIT ? { truncated: true } : {}),
  };
}

const SUMMARY_TEXT_LIMIT = 4_000;
const SUMMARY_LIST_LIMIT = 50;

export const prose = (value: unknown): string | null =>
  typeof value === 'string' ? value.slice(0, SUMMARY_TEXT_LIMIT) : null;

export const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export function pairedWorktreeSummary(
  value: unknown,
): WorktreeSummaryData | null {
  if (!isRecord(value) || !Array.isArray(value.highlights)) return null;
  const title = text(value.title);
  const description = prose(value.description);
  const generatedAt = text(value.generatedAt);
  const lastFullRefreshAt = text(value.lastFullRefreshAt);
  const turnCountAtGeneration = count(value.turnCountAtGeneration);
  const lastFullRefreshTurnCount = count(value.lastFullRefreshTurnCount);
  if (
    title === null ||
    description === null ||
    generatedAt === null ||
    lastFullRefreshAt === null ||
    turnCountAtGeneration === null ||
    lastFullRefreshTurnCount === null
  )
    return null;
  const summary: WorktreeSummaryData = {
    title,
    description,
    highlights: value.highlights
      .slice(0, SUMMARY_LIST_LIMIT)
      .flatMap((highlight) => prose(highlight) ?? []),
    generatedAt,
    turnCountAtGeneration,
    lastFullRefreshAt,
    lastFullRefreshTurnCount,
  };
  if (Array.isArray(value.repos))
    summary.repos = value.repos.slice(0, SUMMARY_LIST_LIMIT).flatMap((repo) => {
      if (!isRecord(repo)) return [];
      const name = text(repo.name);
      const repoDescription = prose(repo.description);
      return name === null || repoDescription === null
        ? []
        : [{ name, description: repoDescription }];
    });
  return summary;
}

const PLAN_LIMIT = 50;
const PLAN_CONTENT_LIMIT = 64_000;
const PLAN_SOURCES: ReadonlySet<unknown> = new Set<TrackedPlanData['source']>([
  'copilot',
  'antigravity',
  'opencode',
  'cursor',
  'claude',
  'codex',
  'ollama',
  'pipeline',
  'imported',
  'detected',
]);
const PLAN_REVIEW_STATUSES: ReadonlySet<unknown> = new Set<
  TrackedPlanData['reviewStatus']
>(['pending', 'approved', 'dismissed']);
const isPlanSource = (value: unknown): value is TrackedPlanData['source'] =>
  PLAN_SOURCES.has(value);
const isPlanReviewStatus = (
  value: unknown,
): value is TrackedPlanData['reviewStatus'] => PLAN_REVIEW_STATUSES.has(value);

export type PairedTrackedPlan = TrackedPlanListEntry & {
  readonly contentOmitted?: true;
};

function pairedTrackedPlan(
  deviceId: string,
  scope: { readonly projectId: string; readonly worktreeId: string },
  value: unknown,
): PairedTrackedPlan | null {
  if (
    !isRecord(value) ||
    value.projectId !== scope.projectId ||
    value.worktreeId !== scope.worktreeId ||
    typeof value.id !== 'string' ||
    !isPairedLocalChatId(value.id) ||
    typeof value.content !== 'string' ||
    !isPlanSource(value.source) ||
    !isPlanReviewStatus(value.reviewStatus)
  )
    return null;
  const title = text(value.title);
  const createdAt = text(value.createdAt);
  const updatedAt = text(value.updatedAt);
  const latestRevisionNumber = count(value.latestRevisionNumber);
  if (
    title === null ||
    createdAt === null ||
    updatedAt === null ||
    latestRevisionNumber === null
  )
    return null;
  const omitted = value.content.length > PLAN_CONTENT_LIMIT;
  const plan: PairedTrackedPlan = {
    id: qualifyPairedId(deviceId, value.id),
    projectId: qualifyPairedId(deviceId, scope.projectId),
    worktreeId: qualifyPairedId(deviceId, scope.worktreeId),
    source: value.source,
    title,
    content: omitted ? '' : value.content,
    reviewStatus: value.reviewStatus,
    createdAt,
    updatedAt,
    latestRevisionNumber,
    revisions: [],
    linkedExecutionIds: [],
    ...(omitted ? { contentOmitted: true as const } : {}),
  };
  const approvedAt = text(value.approvedAt);
  if (approvedAt !== null) plan.approvedAt = approvedAt;
  const dismissedAt = text(value.dismissedAt);
  if (dismissedAt !== null) plan.dismissedAt = dismissedAt;
  if (value.hidden === true) plan.hidden = true;
  if (
    typeof value.latestProposalRequestId === 'string' &&
    isPairedLocalChatId(value.latestProposalRequestId)
  )
    plan.latestProposalRequestId = qualifyPairedId(
      deviceId,
      value.latestProposalRequestId,
    );
  if (
    typeof value.proposalChatId === 'string' &&
    isPairedLocalChatId(value.proposalChatId)
  )
    plan.proposalChatId = qualifyPairedId(deviceId, value.proposalChatId);
  return plan;
}

export function pairedTrackedPlans(
  deviceId: string,
  scope: { readonly projectId: string; readonly worktreeId: string },
  value: unknown,
): TrackedPlanListWithSkippedResult | null {
  if (!Array.isArray(value)) return null;
  const plans: PairedTrackedPlan[] = [];
  for (const entry of value) {
    if (plans.length === PLAN_LIMIT) break;
    const plan = pairedTrackedPlan(deviceId, scope, entry);
    if (plan !== null) plans.push(plan);
  }
  const skipped = value.length - plans.length;
  return skipped > 0 ? { plans, skipped } : { plans };
}

export function pairedLiveBgTasks(
  deviceId: string,
  value: unknown,
): LiveBgTasksRead | null {
  if (!isRecord(value) || !isRecord(value.chats)) return null;
  const entries = Object.entries(value.chats);
  const chats: Record<string, LiveBgTasksChatRead> = {};
  for (const [chatId, state] of entries.slice(0, LIST_LIMIT)) {
    const parsed = pairedLiveChatState(state);
    if (parsed !== null && isPairedLocalChatId(chatId))
      chats[qualifyPairedId(deviceId, chatId)] = parsed;
  }
  return {
    chats,
    ...(entries.length >= LIST_LIMIT ? { truncatedChats: true } : {}),
  };
}

const AGENT_TRANSCRIPT_LINE_LIMIT = 20_000;
const pairedAgentTranscriptSchema = z.object({
  lines: z
    .array(z.string())
    .max(AGENT_TRANSCRIPT_LINE_LIMIT)
    .refine(
      (lines) =>
        lines.reduce((sum, line) => sum + line.length, 0) <=
        PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT,
    ),
  truncated: z.boolean().optional(),
  tooLarge: z.literal(true).optional(),
  initialPrompt: z
    .string()
    .transform((value) => value.slice(0, SUMMARY_TEXT_LIMIT))
    .optional(),
});

export function pairedWorkflowAgentTranscript(
  value: unknown,
): ActivityReadWorkflowAgentTranscriptResponse {
  const parsed = pairedAgentTranscriptSchema.safeParse(value);
  return parsed.success ? parsed.data : { lines: [] };
}

const TASK_OUTPUT_LINE_LIMIT = 2_000;
const TASK_OUTPUT_BYTE_LIMIT = PAIRED_TASK_OUTPUT_BYTE_LIMIT;
const utf8 = new TextEncoder();

function withinOutputBytes(lines: readonly string[]): boolean {
  let bytes = 0;
  for (const line of lines) {
    if (line.length > TASK_OUTPUT_BYTE_LIMIT) return false;
    bytes += utf8.encode(line).length;
    if (bytes > TASK_OUTPUT_BYTE_LIMIT) return false;
  }
  return true;
}
const byteOffset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const pairedTaskOutputSchema = z.union([
  z.object({
    status: z.literal('ok'),
    lines: z
      .array(z.string())
      .max(TASK_OUTPUT_LINE_LIMIT)
      .refine(withinOutputBytes),
    nextOffset: byteOffset,
    reset: z.boolean(),
    truncated: z.boolean(),
    done: z.boolean(),
    generation: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .optional(),
  }),
  z.object({ status: z.literal('not_found') }),
]);

export function pairedTaskOutput(
  value: unknown,
): ActivityReadTaskOutputResponse {
  const parsed = pairedTaskOutputSchema.safeParse(value);
  return parsed.success ? parsed.data : { status: 'not_found' };
}

export function pairedWorkflowRun(value: unknown): WorkflowRunState | null {
  return parseWorkflowRunReply(value);
}
