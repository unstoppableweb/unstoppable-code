'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import {
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardLinkAction,
  ActivityCardNote,
  ActivityActionRow,
  ActivityCardShowMore,
  ActivityCardState,
  ActivityCardStopAction,
  ControlButton,
  StatusGlyph,
  useInActivityCard,
} from '@canopy/ui-shared/components';
import { CompletedRunSurface } from '@canopy/ui-shared/components';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  Stack,
  ActivityItemRow,
  AnsiOutput,
  Button,
  ConfirmDialog,
  Disclosure,
  ExecutionActionButton,
  HeaderActionButton,
  LoadingSpinner,
  RunConfirmationCard,
  RunningProcessCard,
  COMPACT_ACTIVITY_ITEM_CLASS_NAME,
  useActivityItemDensity,
} from '@canopy/ui-shared/components';
import {
  ExternalIcon,
  TerminalBorderedIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ChevronIcon } from '@canopy/ui-shared/icons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { formatDuration, type StatusGlyphState } from '@canopy/ui-shared/lib';
import { ScriptOutputModal } from './ScriptOutputModal';
import { Divider, EmptyStateRow, Surface } from '@canopy/ui-shared/components';
import { Notice } from '@canopy/ui-shared/primitives/Notice';

export type ScriptsSectionLifecycle = 'setup' | 'launch' | 'teardown';
export type ScriptsSectionTarget =
  | 'project'
  | 'workspace-root'
  | 'workspace-repo';
export type ScriptsSectionRunStatus =
  | 'running'
  | 'stopping'
  | 'success'
  | 'failed';

export interface ScriptsSectionScript {
  readonly scriptKey: string;
  readonly scriptName: string;
  readonly label: string;
  readonly displayName: string;
  readonly command: string;
  readonly lifecycle: string;
  readonly target: ScriptsSectionTarget;
  readonly repoId?: string;
  readonly repoName?: string;
  readonly interactive?: true;
}

export interface ScriptsSectionEntry {
  readonly script: ScriptsSectionScript;
  readonly confirmBeforeRun: boolean;
  readonly runDisabled: boolean;
}

export interface ScriptsSectionRun {
  readonly scriptKey: string;
  readonly label: string;
  readonly status: ScriptsSectionRunStatus;
  readonly outputLines: string[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly startedAt: number;
  readonly hasDevServerHits: boolean;
  readonly cancelable?: boolean;
  readonly startError?: string;
  readonly orphan?: ScriptsSectionRunOrphan;
  readonly lostFrom?: 'unrecorded';
}

export interface ScriptsSectionRunOrphan {
  readonly pid?: number;
  readonly identity: 'recorded' | 'unverifiable';
}

export type ScriptsSectionOrphanStopOutcome =
  | 'stopped'
  | 'still_running'
  | 'gone'
  | 'not_same'
  | 'unverifiable'
  | 'group_remains';

export interface ScriptsSectionOrphanGroupMember {
  readonly pid: number;
  readonly startIdentity: string;
  readonly startedAt: number;
  readonly command: string;
}

export interface ScriptsSectionOrphanGroup {
  readonly state: 'listed' | 'not_group' | 'unverifiable';
  readonly offerable: boolean;
  readonly members: readonly ScriptsSectionOrphanGroupMember[];
}

export interface ScriptsSectionOrphanGroupStop {
  readonly outcome: 'stopped' | 'still_running' | 'unverifiable';
  readonly members: readonly {
    readonly pid: number;
    readonly outcome:
      | 'stopped'
      | 'killed'
      | 'gone'
      | 'not_same'
      | 'still_running';
  }[];
}

export interface ScriptsSectionWorkspaceLifecycleGroup {
  readonly lifecycle: ScriptsSectionLifecycle;
  readonly entry: ScriptsSectionEntry;
  readonly before?: ScriptsSectionEntry;
  readonly children: ScriptsSectionEntry[];
  readonly after?: ScriptsSectionEntry;
}

export interface ScriptsSectionBodyProps {
  readonly separateLaunch?: boolean;
  readonly identityKey: string;
  readonly entries: readonly ScriptsSectionEntry[];
  readonly runs: Readonly<Record<string, ScriptsSectionRun>>;
  readonly onRun?: (entry: ScriptsSectionEntry) => Promise<void>;
  readonly onStop?: (scriptKey: string) => void | Promise<void>;
  readonly onStopOrphan?: (
    scriptKey: string,
    request: { readonly mode: 'stop' | 'force'; readonly confirmed: boolean },
  ) => Promise<ScriptsSectionOrphanStopOutcome>;
  readonly onListOrphanGroup?: (
    scriptKey: string,
  ) => Promise<ScriptsSectionOrphanGroup>;
  readonly onForceStopOrphanGroup?: (
    scriptKey: string,
    members: readonly ScriptsSectionOrphanGroupMember[],
  ) => Promise<ScriptsSectionOrphanGroupStop>;
  readonly onRemoveRun?: (scriptKey: string) => Promise<void>;
  readonly renderSourceInfoButton?: (
    entry: ScriptsSectionEntry,
    label: string,
  ) => ReactNode;
  readonly renderWorkspaceLifecycleInfoButton?: (
    group: ScriptsSectionWorkspaceLifecycleGroup,
  ) => ReactNode;
  readonly renderDevServerControl?: (
    run: ScriptsSectionRun,
    compact: boolean,
  ) => ReactNode;
  readonly renderOutputModal?: (
    run: ScriptsSectionRun,
    onClose: () => void,
    onStop?: () => void,
  ) => ReactNode;
  readonly renderLiveOutput?: (
    scriptKey: string,
    renderLines: (lines: readonly string[]) => ReactNode,
  ) => ReactNode;
  readonly groupWorkspaceLifecycles?: boolean;
}

interface RepoGroup {
  readonly repoId: string;
  readonly repoName: string;
  readonly entries: ScriptsSectionEntry[];
}

type ScriptRow =
  | { readonly kind: 'entry'; readonly entry: ScriptsSectionEntry }
  | {
      readonly kind: 'workspace-lifecycle';
      readonly group: ScriptsSectionWorkspaceLifecycleGroup;
    }
  | { readonly kind: 'repo-group'; readonly group: RepoGroup };

function isActive(status: ScriptsSectionRunStatus): boolean {
  return status === 'running' || status === 'stopping';
}

function isLifecycleName(value: string): value is ScriptsSectionLifecycle {
  return value === 'setup' || value === 'launch' || value === 'teardown';
}

function isWorkspaceLifecycleEntry(entry: ScriptsSectionEntry): boolean {
  return (
    entry.script.target === 'workspace-root' &&
    isLifecycleName(entry.script.scriptName) &&
    entry.script.scriptKey === `workspace-${entry.script.scriptName}`
  );
}

function rootLifecycle(
  entry: ScriptsSectionEntry,
): ScriptsSectionLifecycle | null {
  if (entry.script.target !== 'workspace-root') {
    return null;
  }
  const prefix = entry.script.scriptName.startsWith('before-')
    ? 'before-'
    : entry.script.scriptName.startsWith('after-')
      ? 'after-'
      : null;
  if (prefix === null) {
    return null;
  }
  const lifecycle = entry.script.scriptName.slice(prefix.length);
  return isLifecycleName(lifecycle) ? lifecycle : null;
}

function buildRows(
  entries: readonly ScriptsSectionEntry[],
  groupWorkspaceLifecycles: boolean,
): ScriptRow[] {
  const lifecycleGroups = new Map<
    ScriptsSectionLifecycle,
    ScriptsSectionWorkspaceLifecycleGroup
  >();
  for (const entry of entries) {
    if (
      !groupWorkspaceLifecycles ||
      !isWorkspaceLifecycleEntry(entry) ||
      !isLifecycleName(entry.script.scriptName)
    ) {
      continue;
    }
    const lifecycle = entry.script.scriptName;
    lifecycleGroups.set(lifecycle, {
      lifecycle,
      entry,
      before: entries.find(
        (candidate) =>
          candidate.script.target === 'workspace-root' &&
          candidate.script.scriptName === `before-${lifecycle}`,
      ),
      children: entries.filter(
        (candidate) =>
          candidate.script.target === 'workspace-repo' &&
          candidate.script.scriptName === lifecycle,
      ),
      after: entries.find(
        (candidate) =>
          candidate.script.target === 'workspace-root' &&
          candidate.script.scriptName === `after-${lifecycle}`,
      ),
    });
  }

  const rows: ScriptRow[] = [];
  const repoGroups = new Map<string, RepoGroup>();
  for (const entry of entries) {
    if (groupWorkspaceLifecycles && isWorkspaceLifecycleEntry(entry)) {
      if (isLifecycleName(entry.script.scriptName)) {
        const group = lifecycleGroups.get(entry.script.scriptName);
        if (group) {
          rows.push({ kind: 'workspace-lifecycle', group });
        }
      }
      continue;
    }
    const lifecycle = rootLifecycle(entry);
    if (lifecycle !== null && lifecycleGroups.has(lifecycle)) {
      continue;
    }
    if (entry.script.target !== 'workspace-repo' || !entry.script.repoId) {
      rows.push({ kind: 'entry', entry });
      continue;
    }
    const existing = repoGroups.get(entry.script.repoId);
    if (existing) {
      existing.entries.push(entry);
      continue;
    }
    const group: RepoGroup = {
      repoId: entry.script.repoId,
      repoName: entry.script.repoName ?? entry.script.repoId,
      entries: [entry],
    };
    repoGroups.set(entry.script.repoId, group);
    rows.push({ kind: 'repo-group', group });
  }

  return rows.map((row) =>
    row.kind === 'repo-group' && row.group.entries.length === 1
      ? { kind: 'entry', entry: row.group.entries[0] }
      : row,
  );
}

function toggle<TValue extends string>(
  previous: Set<TValue>,
  value: TValue,
): Set<TValue> {
  const next = new Set(previous);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}

export function ScriptsSectionBody({
  separateLaunch = false,
  identityKey,
  entries,
  runs,
  onRun,
  onStop,
  onStopOrphan,
  onListOrphanGroup,
  onForceStopOrphanGroup,
  onRemoveRun,
  renderSourceInfoButton,
  renderWorkspaceLifecycleInfoButton,
  renderDevServerControl,
  renderOutputModal = (run, onClose, onStop): JSX.Element => (
    <ScriptOutputModal run={run} onClose={onClose} onStop={onStop} />
  ),
  renderLiveOutput,
  groupWorkspaceLifecycles = true,
}: ScriptsSectionBodyProps): JSX.Element {
  const compact = useActivityItemDensity() === 'compact';
  const inCard = useInActivityCard();
  const [setupExpanded, setSetupExpanded] = useState(false);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enlargedKey, setEnlargedKey] = useState<string | null>(null);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [expandedRepos, setExpandedRepos] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedLifecycles, setExpandedLifecycles] = useState<
    Set<ScriptsSectionLifecycle>
  >(() => new Set());
  const [confirmingOrphan, setConfirmingOrphan] = useState<{
    readonly scriptKey: string;
    readonly mode: 'stop' | 'force';
  } | null>(null);
  const [forceOffered, setForceOffered] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [groupOffered, setGroupOffered] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [confirmingGroup, setConfirmingGroup] = useState<{
    readonly scriptKey: string;
    readonly members: readonly ScriptsSectionOrphanGroupMember[];
  } | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<ReactNode>(null);
  const groupStoppable =
    onListOrphanGroup !== undefined && onForceStopOrphanGroup !== undefined;

  const pendingRuns = useRef(new Set<string>());
  useEffect((): void => {
    setConfirmingKey(null);
    setError(null);
    setEnlargedKey(null);
    setConfirmingOrphan(null);
    setForceOffered(new Set());
    setGroupOffered(new Set());
    setConfirmingGroup(null);
    setRemovingKey(null);
    setBusyKey(null);
    setNotice(null);
    pendingRuns.current.clear();
  }, [identityKey]);

  useEffect((): void => {
    for (const entry of entries) {
      const run = runs[entry.script.scriptKey];
      if (entry.runDisabled || (run !== undefined && isActive(run.status))) {
        pendingRuns.current.delete(`${identityKey}/${entry.script.scriptKey}`);
      }
    }
  }, [entries, runs, identityKey]);
  const runButtons = useRef(new Map<string, HTMLButtonElement>());
  const [returnFocusKey, setReturnFocusKey] = useState<string | null>(null);
  useEffect((): void => {
    if (returnFocusKey === null) return;
    runButtons.current.get(returnFocusKey)?.focus();
    setReturnFocusKey(null);
  }, [returnFocusKey]);
  const runButtonRef =
    (scriptKey: string) =>
    (button: HTMLButtonElement | null): void => {
      if (button) runButtons.current.set(scriptKey, button);
      else runButtons.current.delete(scriptKey);
    };
  const runEntry = (entry: ScriptsSectionEntry): void => {
    if (onRun === undefined) return;
    const key = `${identityKey}/${entry.script.scriptKey}`;
    if (pendingRuns.current.has(key)) return;
    pendingRuns.current.add(key);
    setConfirmingKey(null);
    setError(null);
    void onRun(entry)
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error ? cause.message : 'Script execution failed',
        );
      })
      .finally((): void => {
        pendingRuns.current.delete(key);
      });
  };
  const completedRuns = Object.entries(runs).filter(
    ([, run]) => !isActive(run.status),
  );
  const stopRun = (scriptKey: string): void => {
    if (onStop === undefined) return;
    setError(null);
    const failed = (cause: unknown): void => {
      setError(
        cause instanceof Error ? cause.message : 'Script could not be stopped',
      );
    };
    try {
      void Promise.resolve(onStop(scriptKey)).catch(failed);
    } catch (cause) {
      failed(cause);
    }
  };
  const stopOrphan = (
    scriptKey: string,
    run: ScriptsSectionRun,
    mode: 'stop' | 'force',
    confirmed: boolean,
  ): void => {
    if (onStopOrphan === undefined || run.orphan === undefined) return;
    setError(null);
    setNotice(null);
    setBusyKey(scriptKey);
    void onStopOrphan(scriptKey, { mode, confirmed })
      .then((outcome): void => {
        setConfirmingOrphan(null);
        const offered = new Set(forceOffered);
        offered.delete(scriptKey);
        if (
          outcome === 'still_running' &&
          run.orphan?.identity === 'unverifiable'
        )
          offered.add(scriptKey);
        setForceOffered(offered);
        const grouped = new Set(groupOffered);
        grouped.delete(scriptKey);
        if (outcome === 'group_remains' && groupStoppable)
          grouped.add(scriptKey);
        setGroupOffered(grouped);
        setNotice(orphanStopNotice(outcome, run.orphan, groupStoppable));
      })
      .catch((cause: unknown): void => {
        setConfirmingOrphan(null);
        setError(
          cause instanceof Error
            ? cause.message
            : 'The process could not be stopped',
        );
      })
      .finally((): void => setBusyKey(null));
  };
  const requestGroupStop = (
    scriptKey: string,
    run: ScriptsSectionRun,
  ): void => {
    if (onListOrphanGroup === undefined) return;
    setError(null);
    setNotice(null);
    setBusyKey(scriptKey);
    let handedToStop = false;
    void onListOrphanGroup(scriptKey)
      .then((group): void => {
        if (group.state === 'listed' && group.members.length === 0) {
          handedToStop = true;
          stopOrphan(scriptKey, run, 'stop', false);
          return;
        }
        if (group.state === 'listed' && group.offerable) {
          setConfirmingGroup({ scriptKey, members: group.members });
          return;
        }
        const grouped = new Set(groupOffered);
        grouped.delete(scriptKey);
        setGroupOffered(grouped);
        setNotice(
          group.state === 'listed'
            ? unprovenGroupNotice(group.members)
            : 'The app can’t read this run’s processes, so nothing was stopped.',
        );
      })
      .catch((cause: unknown): void => {
        setError(
          cause instanceof Error
            ? cause.message
            : 'The processes could not be read',
        );
      })
      .finally((): void => {
        if (!handedToStop) setBusyKey(null);
      });
  };
  const forceStopGroup = (
    scriptKey: string,
    members: readonly ScriptsSectionOrphanGroupMember[],
  ): void => {
    if (onForceStopOrphanGroup === undefined) return;
    setError(null);
    setNotice(null);
    setBusyKey(scriptKey);
    void onForceStopOrphanGroup(scriptKey, members)
      .then((result): void => {
        setConfirmingGroup(null);
        if (result.outcome === 'stopped') {
          const grouped = new Set(groupOffered);
          grouped.delete(scriptKey);
          setGroupOffered(grouped);
        }
        setNotice(groupStopNotice(result));
      })
      .catch((cause: unknown): void => {
        setConfirmingGroup(null);
        setError(
          cause instanceof Error
            ? cause.message
            : 'The processes could not be stopped',
        );
      })
      .finally((): void => setBusyKey(null));
  };
  const requestOrphanStop = (
    scriptKey: string,
    run: ScriptsSectionRun,
  ): void => {
    if (run.orphan === undefined) return;
    if (groupOffered.has(scriptKey)) {
      requestGroupStop(scriptKey, run);
      return;
    }
    const mode = forceOffered.has(scriptKey) ? 'force' : 'stop';
    if (run.orphan.identity === 'recorded' && mode === 'stop') {
      stopOrphan(scriptKey, run, 'stop', false);
      return;
    }
    setConfirmingOrphan({ scriptKey, mode });
  };
  const removeRun = (scriptKey: string): void => {
    if (onRemoveRun === undefined) return;
    setError(null);
    setNotice(null);
    setBusyKey(scriptKey);
    void onRemoveRun(scriptKey)
      .then((): void => setRemovingKey(null))
      .catch((cause: unknown): void => {
        setRemovingKey(null);
        setError(
          cause instanceof Error
            ? cause.message
            : 'The run could not be removed',
        );
      })
      .finally((): void => setBusyKey(null));
  };
  const rows = buildRows(entries, groupWorkspaceLifecycles);

  const renderRunConfirmation = (
    entry: ScriptsSectionEntry,
    label: string,
  ): JSX.Element => (
    <RunConfirmationCard
      prompt={
        <>
          Run <span className="font-medium">{label}</span>?
        </>
      }
      details={
        entry.script.command ? (
          <Surface variant="sunken" corner="8" className="overflow-hidden">
            <CodeBlock
              variant="command"
              inset="compact"
              size="2xs"
              wrap="words"
              tone="secondary"
              replay="block"
              className="max-h-20"
            >
              {entry.script.command}
            </CodeBlock>
          </Surface>
        ) : undefined
      }
      onConfirm={(): void => runEntry(entry)}
      onCancel={(): void => {
        setConfirmingKey(null);
        setReturnFocusKey(entry.script.scriptKey);
      }}
    />
  );

  const dialogs = (
    <>
      {enlargedKey !== null &&
        runs[enlargedKey] !== undefined &&
        renderOutputModal(
          runs[enlargedKey],
          (): void => setEnlargedKey(null),
          isActive(runs[enlargedKey].status) &&
            runs[enlargedKey].orphan === undefined &&
            (runs[enlargedKey].cancelable !== false ||
              runs[enlargedKey].status === 'stopping') &&
            onStop
            ? (): void => stopRun(enlargedKey)
            : undefined,
        )}
      {confirmingOrphan !== null &&
        runs[confirmingOrphan.scriptKey]?.orphan !== undefined && (
          <OrphanStopDialog
            run={runs[confirmingOrphan.scriptKey]}
            mode={confirmingOrphan.mode}
            busy={busyKey === confirmingOrphan.scriptKey}
            onConfirm={(): void =>
              stopOrphan(
                confirmingOrphan.scriptKey,
                runs[confirmingOrphan.scriptKey],
                confirmingOrphan.mode,
                true,
              )
            }
            onCancel={(): void => setConfirmingOrphan(null)}
          />
        )}
      {confirmingGroup !== null &&
        runs[confirmingGroup.scriptKey]?.orphan !== undefined && (
          <OrphanGroupStopDialog
            members={confirmingGroup.members}
            busy={busyKey === confirmingGroup.scriptKey}
            onConfirm={(): void =>
              forceStopGroup(confirmingGroup.scriptKey, confirmingGroup.members)
            }
            onCancel={(): void => setConfirmingGroup(null)}
          />
        )}
      {removingKey !== null && runs[removingKey] !== undefined && (
        <ConfirmDialog
          title={`Remove run “${runs[removingKey].label}”?`}
          message="Its output will be deleted. If its process is still running, it keeps running."
          confirmLabel="Remove run"
          busyLabel="Removing…"
          busy={busyKey === removingKey}
          destructive
          dataTestId="activity-scripts-remove-run-dialog"
          onConfirm={(): void => removeRun(removingKey)}
          onCancel={(): void => setRemovingKey(null)}
        />
      )}
    </>
  );

  if (inCard) {
    const cardEntry = (
      entry: ScriptsSectionEntry,
      label: string,
    ): JSX.Element => {
      const key = entry.script.scriptKey;
      const run = runs[key];
      if (run !== undefined && isActive(run.status) && run.orphan) {
        const busy = busyKey === key;
        const force = forceOffered.has(key) || groupOffered.has(key);
        return (
          <ActivityCardItem
            key={key}
            testId="activity-scripts-entry"
            icon={<StatusGlyph state="needs-you" />}
            label={
              run.orphan.pid !== undefined
                ? `${run.label} · Process ${run.orphan.pid}`
                : run.label
            }
            title={`${run.label} is still running from before a restart`}
            onClick={(): void => setEnlargedKey(key)}
            actions={
              onStopOrphan ? (
                <ActivityCardStopAction
                  label={busy ? 'Stopping…' : force ? 'Force stop' : 'Stop'}
                  disabled={busy}
                  testId="activity-scripts-stop-orphan"
                  onClick={(): void => requestOrphanStop(key, run)}
                />
              ) : undefined
            }
          >
            <ActivityCardState tone="warning">Orphan</ActivityCardState>
          </ActivityCardItem>
        );
      }
      if (run !== undefined && isActive(run.status)) {
        const stopping = run.status === 'stopping';
        return (
          <ActivityCardItem
            key={key}
            testId="activity-scripts-entry"
            icon={<StatusGlyph state="running" />}
            label={label}
            title={label}
            onClick={
              entry.script.interactive
                ? undefined
                : (): void => setEnlargedKey(key)
            }
            actions={
              <>
                {!stopping && run.hasDevServerHits && renderDevServerControl
                  ? renderDevServerControl(run, true)
                  : null}
                {onStop && (run.cancelable !== false || stopping) ? (
                  <ActivityCardStopAction
                    label={stopping ? 'Stopping…' : `Stop ${label}`}
                    disabled={stopping}
                    testId="activity-scripts-stop"
                    onClick={(): void => stopRun(key)}
                  />
                ) : null}
              </>
            }
          />
        );
      }
      const icon = entry.script.interactive ? (
        <TerminalBorderedIcon />
      ) : (
        <TerminalIcon />
      );
      return onRun ? (
        <ActivityActionRow
          key={key}
          testId="activity-scripts-entry"
          icon={icon}
          label={label}
          title={label}
          disabled={entry.runDisabled}
          onClick={(): void =>
            entry.confirmBeforeRun ? setConfirmingKey(key) : runEntry(entry)
          }
        />
      ) : (
        <ActivityCardItem
          key={key}
          testId="activity-scripts-entry"
          icon={icon}
          label={label}
        />
      );
    };
    const isRunning = (entry: ScriptsSectionEntry): boolean => {
      const run = runs[entry.script.scriptKey];
      return run !== undefined && isActive(run.status);
    };
    const mainItems: JSX.Element[] = [];
    const setupItems: JSX.Element[] = [];
    const place = (entry: ScriptsSectionEntry, label: string): void => {
      if (
        separateLaunch &&
        entry.script.scriptName === 'launch' &&
        !isRunning(entry)
      )
        return;
      (isRunning(entry) ? mainItems : setupItems).push(cardEntry(entry, label));
    };
    for (const row of rows) {
      if (row.kind === 'entry') {
        if (
          separateLaunch &&
          row.entry.script.scriptName === 'launch' &&
          !isRunning(row.entry)
        )
          continue;
        mainItems.push(cardEntry(row.entry, row.entry.script.label));
      } else if (row.kind === 'workspace-lifecycle') {
        place(row.group.entry, row.group.entry.script.label);
        for (const detail of [row.group.before, row.group.after]) {
          if (detail !== undefined) place(detail, detail.script.displayName);
        }
      } else {
        for (const entry of row.group.entries) {
          place(entry, `${row.group.repoName} · ${entry.script.displayName}`);
        }
      }
    }
    const completedItems = completedRuns.map(([scriptKey, run]) => {
      const stopped =
        run.status === 'failed' &&
        run.exitCode === null &&
        !run.timedOut &&
        !run.startError;
      const glyph: StatusGlyphState =
        run.status === 'success'
          ? 'done'
          : run.lostFrom === 'unrecorded' || run.timedOut || stopped
            ? 'cancelled'
            : 'failed';
      const state =
        run.status === 'success'
          ? formatDuration(run.durationMs)
          : run.lostFrom === 'unrecorded'
            ? 'May still be running'
            : run.startError
              ? 'Failed to start'
              : run.timedOut
                ? 'Timed out'
                : run.exitCode === null
                  ? 'Stopped'
                  : `Exit ${run.exitCode}`;
      const test =
        separateLaunch &&
        entries.find(
          ({ script }) =>
            script.scriptKey === scriptKey && script.scriptName === 'test',
        );
      const ResultRow = test ? ActivityActionRow : ActivityCardItem;
      return (
        <ResultRow
          key={`completed-${run.label}-${run.startedAt}`}
          testId="activity-scripts-completed-run"
          icon={<StatusGlyph state={glyph} />}
          label={
            test
              ? test.script.repoName
                ? `${test.script.repoName} · Test results`
                : 'Test results'
              : run.label
          }
          title={
            run.lostFrom === 'unrecorded'
              ? `${run.label}: started by an earlier version, may still be running`
              : run.label
          }
          onClick={(): void => setEnlargedKey(scriptKey)}
          actions={
            run.lostFrom === 'unrecorded' && onRemoveRun ? (
              <ActivityCardLinkAction
                disabled={busyKey === scriptKey}
                testId="activity-scripts-remove-run"
                onClick={(): void => setRemovingKey(scriptKey)}
              >
                Remove
              </ActivityCardLinkAction>
            ) : undefined
          }
        >
          <ActivityCardState
            tone={run.lostFrom === 'unrecorded' ? 'warning' : 'quiet'}
          >
            {state}
          </ActivityCardState>
        </ResultRow>
      );
    });
    const confirming = entries.find(
      (entry) => entry.script.scriptKey === confirmingKey,
    );
    return (
      <div className="flex flex-col" data-testid="activity-scripts-body">
        {!separateLaunch &&
          mainItems.length === 0 &&
          setupItems.length === 0 &&
          completedItems.length === 0 && (
            <ActivityCardNote testId="activity-scripts-empty">
              No scripts to show.
            </ActivityCardNote>
          )}
        {mainItems}
        {setupItems.length > 0 &&
          (setupExpanded ? (
            setupItems
          ) : (
            <ActivityCardShowMore
              testId="activity-scripts-setup-toggle"
              onClick={(): void => setSetupExpanded(true)}
            >
              Project setup scripts
            </ActivityCardShowMore>
          ))}
        {error !== null && (
          <ActivityCardNote tone="warning">{error}</ActivityCardNote>
        )}
        {notice !== null && (
          <ActivityCardNote testId="activity-scripts-orphan-notice">
            {notice}
          </ActivityCardNote>
        )}
        {completedItems.length > 0 && (
          <div className="contents" data-testid="activity-scripts-completed">
            <ActivityCardGroup>Completed</ActivityCardGroup>
            {completedItems}
          </div>
        )}
        {confirming !== undefined && (
          <ConfirmDialog
            title={`Run ${confirming.script.label}?`}
            message={confirming.script.command ? 'It runs:' : ''}
            confirmLabel="Run"
            dataTestId="activity-scripts-run-confirm"
            onConfirm={(): void => runEntry(confirming)}
            onCancel={(): void => setConfirmingKey(null)}
          >
            {confirming.script.command ? (
              <Surface variant="sunken" corner="8" className="overflow-hidden">
                <CodeBlock
                  variant="command"
                  inset="compact"
                  size="2xs"
                  wrap="words"
                  tone="secondary"
                  replay="block"
                  className="max-h-20"
                >
                  {confirming.script.command}
                </CodeBlock>
              </Surface>
            ) : null}
          </ConfirmDialog>
        )}
        {dialogs}
      </div>
    );
  }

  const renderOutputTail = (lines: readonly string[]): JSX.Element => (
    <AnsiOutput
      lines={lines}
      variant="tail"
      maxRenderLines={12}
      truncateLines
    />
  );
  const liveOutput = (scriptKey: string, run: ScriptsSectionRun): ReactNode =>
    renderLiveOutput
      ? renderLiveOutput(scriptKey, renderOutputTail)
      : renderOutputTail(run.outputLines);

  const renderEntry = (
    entry: ScriptsSectionEntry,
    labelOverride?: string,
  ): JSX.Element => {
    const key = entry.script.scriptKey;
    const run = runs[key];
    const label = labelOverride ?? entry.script.label;
    if (run !== undefined && isActive(run.status) && run.orphan) {
      const busy = busyKey === key;
      const force = forceOffered.has(key) || groupOffered.has(key);
      return (
        <RunningProcessCard
          key={key}
          dataTestId="activity-scripts-entry"
          stopDataTestId="activity-scripts-stop-orphan"
          statusContent={
            <>
              {run.label} · Still running from before a restart
              {run.orphan.pid !== undefined
                ? ` · Process ${run.orphan.pid}`
                : ''}
            </>
          }
          stopLabel={busy ? 'Stopping…' : force ? 'Force stop' : 'Stop'}
          stopDisabled={busy}
          onStop={
            onStopOrphan ? (): void => requestOrphanStop(key, run) : undefined
          }
          spinner={<LoadingSpinner />}
          enlargeButton={
            <Button
              type="button"
              variant="ghost"
              size="compact"
              iconOnly
              onClick={(): void => setEnlargedKey(key)}
              aria-label={`Enlarge ${label} output`}
            >
              <ExternalIcon size={14} />
            </Button>
          }
          body={liveOutput(key, run)}
        />
      );
    }
    if (run !== undefined && isActive(run.status)) {
      const stopping = run.status === 'stopping';
      return (
        <RunningProcessCard
          key={key}
          dataTestId="activity-scripts-entry"
          stopDataTestId="activity-scripts-stop"
          statusContent={
            <>
              {stopping
                ? `Stopping ${run.label}…`
                : entry.script.interactive
                  ? `${run.label} · Running in terminal`
                  : run.label}
            </>
          }
          stopLabel={stopping ? 'Stopping…' : 'Stop'}
          stopDisabled={stopping}
          onStop={
            onStop && (run.cancelable !== false || stopping)
              ? (): void => stopRun(key)
              : undefined
          }
          spinner={<LoadingSpinner />}
          enlargeButton={
            !entry.script.interactive ? (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                iconOnly
                onClick={(): void => setEnlargedKey(key)}
                aria-label={`Enlarge ${label} output`}
              >
                <ExternalIcon size={14} />
              </Button>
            ) : undefined
          }
          actionSlot={
            !stopping && run.hasDevServerHits && renderDevServerControl
              ? renderDevServerControl(run, true)
              : undefined
          }
          body={entry.script.interactive ? undefined : liveOutput(key, run)}
        />
      );
    }
    if (confirmingKey === key) {
      return (
        <div key={key} data-testid="activity-scripts-entry">
          {renderRunConfirmation(entry, label)}
        </div>
      );
    }
    return (
      <ActivityItemRow
        key={key}
        label={label}
        dataTestId="activity-scripts-entry"
      >
        {!isWorkspaceLifecycleEntry(entry) &&
          renderSourceInfoButton &&
          renderSourceInfoButton(entry, label)}
        {onRun && (
          <ExecutionActionButton
            label="Run"
            ariaLabel={
              entry.script.interactive
                ? `Run ${label} in terminal`
                : `Run ${label}`
            }
            variant="default"
            onClick={(): void =>
              entry.confirmBeforeRun ? setConfirmingKey(key) : runEntry(entry)
            }
            disabled={entry.runDisabled}
            dataTestId="activity-scripts-run"
            buttonRef={runButtonRef(key)}
            icon={
              entry.script.interactive ? (
                <TerminalBorderedIcon
                  size="sm"
                  data-testid="interactive-script-icon"
                  aria-hidden="true"
                />
              ) : (
                <TerminalIcon
                  size="sm"
                  data-testid="default-script-icon"
                  aria-hidden="true"
                />
              )
            }
          />
        )}
      </ActivityItemRow>
    );
  };

  return (
    <div className="flex flex-col gap-3" data-testid="activity-scripts-body">
      {rows.length === 0 && completedRuns.length === 0 && (
        <EmptyStateRow
          testId="activity-scripts-empty"
          title="No scripts to show."
        />
      )}
      <div
        className={compact ? 'flex flex-col gap-0' : 'flex flex-col gap-1.5'}
      >
        {rows.map((row) => {
          if (row.kind === 'entry') {
            return renderEntry(row.entry);
          }
          if (row.kind === 'workspace-lifecycle') {
            const { group } = row;
            const details = [group.before, group.after].filter(
              (entry): entry is ScriptsSectionEntry => entry !== undefined,
            );
            const running = group.entry.runDisabled;
            const expanded =
              details.length > 0 &&
              (expandedLifecycles.has(group.lifecycle) || running);
            return (
              <BoxUnlessCompact
                key={group.entry.script.scriptKey}
                compact={compact}
              >
                <div
                  className="group text-xs"
                  data-testid="activity-scripts-entry"
                >
                  {confirmingKey === group.entry.script.scriptKey ? (
                    renderRunConfirmation(group.entry, group.entry.script.label)
                  ) : (
                    <div
                      className={
                        compact
                          ? `flex ${COMPACT_ACTIVITY_ITEM_CLASS_NAME}`
                          : 'flex items-center gap-2 px-2.5 py-2'
                      }
                    >
                      {details.length > 0 && (
                        <HeaderActionButton
                          iconOnly
                          onClick={(): void =>
                            setExpandedLifecycles((previous) =>
                              toggle(previous, group.lifecycle),
                            )
                          }
                          aria-expanded={expanded}
                          aria-label={`Project ${group.lifecycle} scripts`}
                          className="-my-1.5"
                        >
                          <ChevronIcon open={expanded} />
                        </HeaderActionButton>
                      )}
                      <span
                        className={`min-w-0 flex-1 truncate ${compact ? 'fg-primary' : 'font-medium fg-primary/80'}`}
                      >
                        {group.entry.script.label}
                      </span>
                      {renderWorkspaceLifecycleInfoButton?.(group)}
                      {onRun && (
                        <ExecutionActionButton
                          label="Run"
                          ariaLabel={`Run ${group.entry.script.label}`}
                          variant="default"
                          onClick={(): void =>
                            group.entry.confirmBeforeRun
                              ? setConfirmingKey(group.entry.script.scriptKey)
                              : runEntry(group.entry)
                          }
                          disabled={group.entry.runDisabled}
                          dataTestId="activity-scripts-run"
                          buttonRef={runButtonRef(group.entry.script.scriptKey)}
                        />
                      )}
                    </div>
                  )}
                  {expanded && (
                    <>
                      {compact ? null : <Divider />}
                      <div
                        className={
                          compact ? 'pl-4' : 'flex flex-col gap-1 px-2.5 py-2'
                        }
                      >
                        {details.map((entry) =>
                          renderEntry(entry, entry.script.displayName),
                        )}
                      </div>
                    </>
                  )}
                </div>
              </BoxUnlessCompact>
            );
          }
          const { group } = row;
          const running = group.entries.some((entry) => {
            const run = runs[entry.script.scriptKey];
            return run !== undefined && isActive(run.status);
          });
          const expanded = expandedRepos.has(group.repoId) || running;
          return (
            <Stack gap="tight" key={`repo-group-${group.repoId}`}>
              <ControlButton
                onClick={(): void =>
                  setExpandedRepos((previous) => toggle(previous, group.repoId))
                }
                aria-expanded={expanded}
                presentation="disclosure-inline"
                appearance={{ extent: 'fill' }}
                data-testid="activity-scripts-repo-toggle"
              >
                <ChevronIcon open={expanded} />
                <span
                  className="min-w-0 flex-1 truncate"
                  title={group.repoName}
                >
                  {group.repoName}
                </span>
                <span className="text-2xs font-normal fg-tertiary tabular-nums">
                  {group.entries.length} scripts
                </span>
              </ControlButton>
              {expanded && (
                <div className="pl-4 flex flex-col gap-1">
                  {group.entries.map((entry) =>
                    renderEntry(entry, entry.script.displayName),
                  )}
                </div>
              )}
            </Stack>
          );
        })}
      </div>
      {error !== null && (
        <div>
          <Notice errorSource="scripts-section-body" intent="destructive">
            {error}
          </Notice>
        </div>
      )}
      {notice !== null && (
        <div data-testid="activity-scripts-orphan-notice">
          <Notice role="status">{notice}</Notice>
        </div>
      )}
      {completedRuns.length > 0 && (
        <Disclosure
          label={`Completed (${completedRuns.length})`}
          open={completedExpanded}
          onOpenChange={setCompletedExpanded}
          dataTestId="activity-scripts-completed"
          toggleTestId="activity-scripts-completed-toggle"
        >
          {completedRuns.map(([scriptKey, run]) => {
            const stopped =
              run.status === 'failed' &&
              run.exitCode === null &&
              !run.timedOut &&
              !run.startError;
            const failed = run.status === 'failed' && !stopped;
            const status =
              run.status === 'success'
                ? 'Success'
                : run.lostFrom === 'unrecorded'
                  ? 'Started by an earlier version, may still be running'
                  : run.startError
                    ? 'Failed to start'
                    : run.timedOut
                      ? 'Timed out'
                      : run.exitCode === null
                        ? 'Stopped'
                        : `Exit ${run.exitCode}`;
            const color = failed
              ? 'fg-destructive-strong'
              : stopped
                ? 'fg-secondary'
                : 'fg-success-strong';
            return (
              <CompletedRunSurface
                key={`completed-${run.label}-${run.startedAt}`}
                tone={failed ? 'failed' : 'neutral'}
                stack
              >
                <div className="flex items-center justify-between">
                  <div className="flex min-w-0 items-center gap-2">
                    {
                      <HeaderActionButton
                        iconOnly
                        onClick={(): void => setEnlargedKey(scriptKey)}
                        aria-label={`Enlarge ${run.label} output`}
                        className="-my-1.5"
                      >
                        <ExternalIcon size={14} />
                      </HeaderActionButton>
                    }
                    <span
                      className={`min-w-0 truncate font-medium ${color}`}
                      title={run.label}
                    >
                      {run.label}
                    </span>
                  </div>
                  <span className="text-3xs tabular-nums fg-secondary">
                    {run.lostFrom === 'unrecorded'
                      ? status
                      : `${status} · ${Math.round(run.durationMs / 1000)}s`}
                  </span>
                </div>
                {run.lostFrom === 'unrecorded' && onRemoveRun && (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="secondary"
                      size="compact"
                      disabled={busyKey === scriptKey}
                      onClick={(): void => setRemovingKey(scriptKey)}
                      data-testid="activity-scripts-remove-run"
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </CompletedRunSurface>
            );
          })}
        </Disclosure>
      )}
      {dialogs}
    </div>
  );
}

function orphanStopNotice(
  outcome: ScriptsSectionOrphanStopOutcome,
  orphan: ScriptsSectionRunOrphan | undefined,
  groupStoppable: boolean,
): string | null {
  const process =
    orphan?.pid !== undefined ? `Process ${orphan.pid}` : 'The process';
  switch (outcome) {
    case 'stopped':
    case 'gone':
      return null;
    case 'still_running':
      return orphan?.identity === 'unverifiable'
        ? `${process} is still running. You can force stop it.`
        : `${process} is still running.`;
    case 'not_same':
      return 'This script’s process already ended, and another program now uses its process number. Nothing was stopped.';
    case 'unverifiable':
      return 'The app can’t confirm this process belongs to the script, so nothing was stopped.';
    case 'group_remains':
      return groupStoppable
        ? 'The script’s main process has ended, but processes it started are still running. You can force stop them.'
        : 'The script’s main process has ended, but processes it started are still running.';
  }
}

function unprovenGroupNotice(
  members: readonly ScriptsSectionOrphanGroupMember[],
): ReactNode {
  const count =
    members.length === 1
      ? '1 process from this run is'
      : `${members.length} processes from this run are`;
  return (
    <>
      {count} still running, but the app can’t confirm they all belong to it, so
      it won’t stop them:{' '}
      {members.map((member, index) => (
        <span key={member.pid}>
          {index > 0 ? ', ' : ''}
          {member.pid} (
          <span className={REPLAY_BLOCK_CLASS}>{member.command}</span>)
        </span>
      ))}
      .
    </>
  );
}

function groupStopNotice(result: ScriptsSectionOrphanGroupStop): string | null {
  if (result.outcome === 'unverifiable')
    return 'The app can’t read this run’s processes, so nothing was stopped.';
  const skipped = result.members
    .filter((member) => member.outcome === 'not_same')
    .map((member) => member.pid);
  const skippedNote =
    skipped.length === 0
      ? ''
      : ` ${skipped.length === 1 ? 'Process' : 'Processes'} ${skipped.join(', ')} changed since they were listed, so ${skipped.length === 1 ? 'it wasn’t' : 'they weren’t'} stopped.`;
  if (result.outcome === 'stopped')
    return skippedNote === '' ? null : skippedNote.trim();
  return `Some of this run’s processes are still running.${skippedNote}`;
}

function OrphanStopDialog({
  run,
  mode,
  busy,
  onConfirm,
  onCancel,
}: {
  readonly run: ScriptsSectionRun;
  readonly mode: 'stop' | 'force';
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const pid = run.orphan?.pid;
  const target = pid !== undefined ? `process ${pid}` : 'this process';
  const force = mode === 'force';
  return (
    <ConfirmDialog
      title={force ? `Force stop ${target}?` : `Stop ${target}?`}
      message={
        force
          ? 'It didn’t stop when asked. Force stopping ends it at once, without letting it finish its work. The app can’t confirm it still belongs to this script.'
          : 'It started before the app restarted, and the app can’t confirm it still belongs to this script. If it doesn’t, another program will be stopped.'
      }
      confirmLabel={force ? 'Force stop process' : 'Stop process'}
      busyLabel="Stopping…"
      busy={busy}
      destructive
      dataTestId="activity-scripts-orphan-stop-dialog"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

function OrphanGroupStopDialog({
  members,
  busy,
  onConfirm,
  onCancel,
}: {
  readonly members: readonly ScriptsSectionOrphanGroupMember[];
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const many = members.length !== 1;
  return (
    <ConfirmDialog
      title={
        many
          ? `Force stop ${members.length} processes?`
          : 'Force stop 1 process?'
      }
      message={`The script’s main process has ended, but ${many ? 'these processes it started are' : 'this process it started is'} still running. Force stopping ends ${many ? 'them' : 'it'} without letting ${many ? 'them' : 'it'} finish. The app can’t verify ${many ? 'they belong' : 'it belongs'} to this script.`}
      confirmLabel={many ? 'Force stop processes' : 'Force stop process'}
      busyLabel="Stopping…"
      busy={busy}
      destructive
      dataTestId="activity-scripts-orphan-group-dialog"
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <ul
        className="flex flex-col gap-1 text-xs"
        data-testid="activity-scripts-orphan-group-members"
      >
        {members.map((member) => (
          <li key={member.pid} className="flex gap-2">
            <span className="tabular-nums fg-secondary">{member.pid}</span>
            <span className={`truncate font-mono ${REPLAY_BLOCK_CLASS}`}>
              {member.command}
            </span>
            <span className="ml-auto tabular-nums fg-secondary">
              Started {new Date(member.startedAt).toLocaleTimeString()}
            </span>
          </li>
        ))}
      </ul>
    </ConfirmDialog>
  );
}

function BoxUnlessCompact({
  compact,
  children,
}: {
  readonly compact: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return compact ? (
    <>{children}</>
  ) : (
    <Surface variant="subtle">{children}</Surface>
  );
}
