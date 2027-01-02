import type {
  UsageBreakdownRow,
  UsageBreakdownRows,
  UsageMetricsResponse,
  UsageMetricsViewResponse,
} from '@canopy/desktop-shared/types';
import { pairedTaskOpen, pairedTaskRowOpen } from './paired-chat-access';

const rowOpen = (row: UsageBreakdownRow): boolean =>
  pairedTaskRowOpen(row) &&
  row.key.split(':').every((part) => pairedTaskOpen({ worktreeId: part }));

const openRows = (counted: UsageBreakdownRows): UsageBreakdownRows => ({
  ...counted,
  rows: counted.rows.filter(rowOpen),
});

export function pairedUsageMetricsView(
  view: UsageMetricsViewResponse,
): UsageMetricsViewResponse {
  return { ...view, rows: view.rows.filter(rowOpen) };
}

export function pairedUsageMetrics(
  metrics: UsageMetricsResponse,
): UsageMetricsResponse {
  const { chats, plans } = metrics;
  return {
    ...metrics,
    chats: {
      ...chats,
      turnCountsPerChat: openRows(chats.turnCountsPerChat),
      turnCountsPerWorktree: openRows(chats.turnCountsPerWorktree),
      turnDurationMs: openRows(chats.turnDurationMs),
      toolCallsPerTurn: openRows(chats.toolCallsPerTurn),
      toolCallsPerChat: openRows(chats.toolCallsPerChat),
      toolCallsPerWorktree: openRows(chats.toolCallsPerWorktree),
    },
    plans: {
      created: openRows(plans.created),
      updated: openRows(plans.updated),
      approved: openRows(plans.approved),
      createdPerWorktree: openRows(plans.createdPerWorktree),
      updatedPerWorktree: openRows(plans.updatedPerWorktree),
      approvedPerWorktree: openRows(plans.approvedPerWorktree),
    },
  };
}
