import { memo, type JSX, type ReactNode } from 'react';
import { InfoIcon, RevertIcon, TimeFliesIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Notice } from '../../primitives/Notice';
import { Surface } from '../../primitives/Surface';
import { TranscriptEventMarker } from './TranscriptEventRow';

/**
 * Transcript markers that say where a chat came from or what changed it: a
 * hook or automation start, a rebase or pull request workflow, a rollback, a
 * Claude Code sync warning. Pure display from plain data, so the desktop and
 * a web Remote Control chat draw them the same (CAN-9201).
 */

function markerTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * The "Chat initiated by … hook" banner. `hookControl` replaces the plain hook
 * name, for a host that can open the hook (the desktop's Hooks link); without
 * it the name is plain text.
 */
export const ChatHookStartedBanner = memo(function ChatHookStartedBanner({
  hookName,
  timestamp,
  hookControl,
}: {
  readonly hookName: string;
  readonly timestamp: number;
  readonly hookControl?: ReactNode;
}): JSX.Element {
  return (
    <Surface variant="subtle" corner="16" data-testid="chat-hook-info-banner">
      <div className="flex items-center gap-2 px-3 py-1.5 text-xs fg-secondary">
        <InfoIcon size="sm" className="flex-shrink-0" />
        <span>
          Chat initiated by {hookControl ?? <strong>{hookName}</strong>} hook at{' '}
          {markerTime(timestamp)}
        </span>
      </div>
    </Surface>
  );
});

/** A chat an automation started. */
export function ChatAutomationStartedMarker({
  activityName,
  timestamp,
}: {
  readonly activityName?: string;
  readonly timestamp: number;
}): JSX.Element {
  return (
    <TranscriptEventMarker
      icon={<TimeFliesIcon size="sm" />}
      dataTestId="chat-automation-info"
    >
      {activityName ? `Started by ${activityName}` : 'Started by a schedule'} ·{' '}
      {markerTime(timestamp)}
    </TranscriptEventMarker>
  );
}

/** A fork whose latest Claude Code terminal output couldn't be synced. */
export function ClaudeTerminalSyncWarningNotice({
  message,
}: {
  readonly message?: string;
}): JSX.Element {
  return (
    <Notice
      role="none"
      intent="attention"
      title="Couldn't sync from Claude Code"
    >
      {message ??
        'This fork is still usable, but it may be missing the latest terminal output.'}
    </Notice>
  );
}

/** Files rolled back to an earlier turn. */
export function ChatRevertMarker({
  fileCount,
  timestamp,
}: {
  readonly fileCount: number;
  readonly timestamp: number;
}): JSX.Element {
  return (
    <TranscriptEventMarker icon={<RevertIcon size="sm" />}>
      Rolled back {fileCount} {fileCount === 1 ? 'file' : 'files'} ·{' '}
      {markerTime(timestamp)}
    </TranscriptEventMarker>
  );
}

/** A chat started to resolve rebase or stash-pop conflicts. */
export function ChatRebaseResolutionMarker({
  kind,
  repoName,
  branchName,
  timestamp,
}: {
  readonly kind: 'rebase_conflict' | 'stash_pop_conflict';
  readonly repoName: string;
  readonly branchName: string;
  readonly timestamp: number;
}): JSX.Element {
  const context =
    kind === 'rebase_conflict' ? 'rebase conflicts' : 'stash-pop conflicts';
  return (
    <TranscriptEventMarker icon={<InfoIcon size="sm" />}>
      Started to resolve {context} in{' '}
      <span className={REPLAY_BLOCK_CLASS}>
        {repoName} · {branchName}
      </span>{' '}
      · {markerTime(timestamp)}
    </TranscriptEventMarker>
  );
}

/**
 * Banner copy for a chat a GitHub action started. A marker persisted by a
 * newer build can carry a kind this build does not know, so the fallback stays
 * neutral instead of claiming a specific cause.
 */
function pullRequestWorkflowCopy(
  kind: string,
  target: string,
): { source: string; description: string } {
  switch (kind) {
    case 'merge_conflict':
      return {
        source: 'Merge conflict resolution',
        description: `GitHub reported merge conflicts for ${target}. An agent will resolve the conflicts, then commit and push the merge.`,
      };
    case 'review_comment_triage':
      return {
        source: 'Review comment triage',
        description: `GitHub reported unresolved review comments on ${target}. An agent will triage them and get your approval before addressing.`,
      };
    case 'ci_check_fix':
      return {
        source: 'CI check fix',
        description: `GitHub reported failing CI checks on ${target}. An agent will diagnose the failures and push fixes.`,
      };
    case 'merge_queue':
      return {
        source: 'Merge queue',
        description: `The base branch for ${target} uses a merge queue. This chat can add the pull request to the queue, watch it, and help resolve failures.`,
      };
    default:
      return {
        source: 'GitHub',
        description: `An agent will work on ${target}.`,
      };
  }
}

/** A chat a GitHub pull request workflow started. */
export function ChatPullRequestWorkflowMarker({
  kind,
  repoName,
  branchName,
  timestamp,
}: {
  readonly kind: string;
  readonly repoName?: string;
  readonly branchName?: string;
  readonly timestamp: number;
}): JSX.Element {
  const target =
    repoName && branchName
      ? `${repoName} (branch "${branchName}")`
      : (repoName ?? 'this pull request');
  const { source, description } = pullRequestWorkflowCopy(kind, target);
  return (
    <TranscriptEventMarker icon={<InfoIcon size="sm" />}>
      <span title={description} className={REPLAY_BLOCK_CLASS}>
        Started by {source}
      </span>{' '}
      · {markerTime(timestamp)}
    </TranscriptEventMarker>
  );
}
