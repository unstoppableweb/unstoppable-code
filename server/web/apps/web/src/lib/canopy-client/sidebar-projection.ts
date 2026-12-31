import type {
  DotTone,
  PipelineStatusPopoverEntry,
  TerminalPopoverRow,
} from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib';
import {
  resolveTerminalRowLabel,
  type TerminalActivityEntry,
  type TerminalRowLabelSources,
} from '@canopy/app-state/terminal';
import type {
  RemoteControlSessionShellState,
  RemoteControlWorktreeEntity,
  RemoteControlWorktreeTerminalStatus,
} from '@/components/remote-control/remote-control-types';
import { webTerminalWorktreeKey } from '@/components/remote-control/terminal/use-web-terminal-selection-host';

type TerminalRowState = 'active' | 'failed' | 'success' | 'paused';

const TERMINAL_ROW_DOT_TONE: Readonly<Record<TerminalRowState, DotTone>> = {
  active: 'working',
  failed: 'danger',
  success: 'unread',
  paused: 'filter',
};

function pipelineStatus(
  status: RemoteControlSessionShellState['pipelineRuns'][number]['status'],
): PipelineStatusPopoverEntry['status'] {
  if (status === 'queued') return 'pending';
  if (status === 'running') return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'completed' || status === 'success') return 'success';
  if (status === 'failed' || status === 'timed_out') return 'failure';
  if (status === 'cancelled') return 'cancelled';
  return 'pending';
}

export function buildPipelinePopoverEntries(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
  workspaceLocalId: string,
): PipelineStatusPopoverEntry[] {
  return state.pipelineRuns
    .filter(
      (run) =>
        run.worktreeLocalId === worktreeLocalId &&
        run.workspaceLocalId === workspaceLocalId,
    )
    .map((run) => ({
      id: run.localId,
      name: run.pipelineName,
      status: pipelineStatus(run.status),
      startedAt: run.startedAt,
      completedAt: run.finishedAt,
      runningJobs: run.jobs
        ?.filter(
          (job) => job.status === 'running' || job.status === 'restarting',
        )
        .map((job) => job.name),
      failedJobs: run.jobs
        ?.filter(
          (job) =>
            job.status === 'failure' ||
            job.status === 'failed' ||
            job.status === 'timed_out',
        )
        .map((job) => job.name),
    }))
    .sort((first, second) =>
      (second.startedAt ?? '').localeCompare(first.startedAt ?? ''),
    )
    .slice(0, 5);
}

export function buildTerminalPopoverRows(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
): TerminalPopoverRow[] {
  return state.terminalSessions
    .filter((session) => session.worktreeLocalId === worktreeLocalId)
    .map((session) => {
      const failed =
        (session.exitCode != null && session.exitCode > 0) ||
        session.signal != null;
      const state: TerminalRowState = session.running
        ? 'active'
        : failed
          ? 'failed'
          : session.exitCode === 0
            ? 'success'
            : 'paused';
      return {
        terminalId: session.terminalLocalId,
        label: session.title?.trim() || 'TERMINAL',
        statusText: session.running
          ? 'running'
          : (session.signal?.toLowerCase() ??
            (session.exitCode != null
              ? `exit ${String(session.exitCode)}`
              : 'idle')),
        statusClass: OPERATIONAL_STATUS_COLORS[state].foreground,
        dotTone: TERMINAL_ROW_DOT_TONE[state],
      };
    })
    .sort((first, second) => first.label.localeCompare(second.label));
}

export interface CloudTerminalStatusSets {
  readonly running: ReadonlySet<string>;
  readonly unseenFailure: ReadonlySet<string>;
  readonly unseen: ReadonlySet<string>;
}

function cloudTerminalStatus(
  worktreeKey: string,
  sets: CloudTerminalStatusSets,
): RemoteControlWorktreeTerminalStatus | undefined {
  if (sets.running.has(worktreeKey)) return 'running';
  if (sets.unseenFailure.has(worktreeKey)) return 'unseen-failure';
  if (sets.unseen.has(worktreeKey)) return 'unseen';
  return undefined;
}

function withTerminalStatus(
  worktree: RemoteControlWorktreeEntity,
  status: RemoteControlWorktreeTerminalStatus | undefined,
): RemoteControlWorktreeEntity {
  if (status !== undefined) return { ...worktree, terminalStatus: status };
  const next = { ...worktree };
  delete next.terminalStatus;
  return next;
}

export function applyCloudTerminalStatus(
  state: RemoteControlSessionShellState,
  sets: CloudTerminalStatusSets,
): RemoteControlSessionShellState {
  let changed = false;
  const worktrees = state.worktrees.map((worktree) => {
    if (worktree.backend !== 'cloud') return worktree;
    const status = cloudTerminalStatus(
      webTerminalWorktreeKey(worktree.workspaceLocalId, worktree.localId),
      sets,
    );
    if (worktree.terminalStatus === status) return worktree;
    changed = true;
    return withTerminalStatus(worktree, status);
  });
  return changed ? { ...state, worktrees } : state;
}

export interface CloudTerminalPopoverInput {
  readonly entries: Readonly<Record<string, TerminalActivityEntry>> | undefined;
  readonly terminalIds: readonly string[];
  readonly labels: TerminalRowLabelSources;
}

function cloudTerminalRowStatus(entry: TerminalActivityEntry | undefined): {
  readonly text: string;
  readonly state: TerminalRowState;
} {
  if (entry?.running === true) {
    return {
      text: entry.processName ?? 'running',
      state: 'active',
    };
  }
  if (
    entry !== undefined &&
    typeof entry.exitCode === 'number' &&
    entry.exitCode !== 0 &&
    entry.interruptedByUser !== true
  ) {
    return {
      text: `exit ${String(entry.exitCode)}`,
      state: 'failed',
    };
  }
  return { text: 'idle', state: 'paused' };
}

export function buildCloudTerminalPopoverRows(
  input: CloudTerminalPopoverInput,
): TerminalPopoverRow[] {
  const entries = input.entries ?? {};
  const terminalIds = new Set([...input.terminalIds, ...Object.keys(entries)]);
  return Array.from(terminalIds, (terminalId): TerminalPopoverRow => {
    const entry = entries[terminalId];
    const status = cloudTerminalRowStatus(entry);
    return {
      terminalId,
      label: resolveTerminalRowLabel(
        terminalId,
        entry?.groupId ?? null,
        input.labels,
      ),
      statusText: status.text,
      statusClass: OPERATIONAL_STATUS_COLORS[status.state].foreground,
      dotTone: TERMINAL_ROW_DOT_TONE[status.state],
    };
  }).sort(
    (first, second) =>
      first.label.localeCompare(second.label) ||
      first.terminalId.localeCompare(second.terminalId),
  );
}
