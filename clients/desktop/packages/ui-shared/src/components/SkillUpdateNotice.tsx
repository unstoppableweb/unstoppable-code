import type { JSX } from 'react';
import { RefreshIcon } from '../icons/AppIcons';
import { formatRelativeTime } from '../lib/format-relative-time';
import type { SkillUpdateAction } from '../lib/skill-update-action';
import { useMinuteClock } from '../lib/useMinuteClock';
import type { DetailMoreMenuItem } from './DetailMoreMenu';
import { RefreshSpinner } from './RefreshSpinner';
import { Notice, NoticeButton } from '../primitives/Notice';
import {
  DetailVersionUpdateFact,
  type DetailUpdateState,
  type DetailVersionUpdate,
} from './CapabilityDetailLayout';

export interface SkillUpdateNoticeProps {
  action: SkillUpdateAction | undefined;
  onRemove?: () => void;
}

export function SkillUpdateNotice({
  action,
  onRemove,
}: SkillUpdateNoticeProps): JSX.Element | null {
  if (!action) return null;

  if (action.status === 'blocked') {
    if (!action.updateAvailable) return null;
    return (
      <Notice
        title="Update available"
        data-testid="skill-update-notice"
        data-state="blocked"
      >
        {action.reason}
      </Notice>
    );
  }

  const { error } = action;
  if (error?.kind === 'missing-source') {
    return (
      <Notice
        intent="attention"
        title="This skill is no longer in its source"
        data-testid="skill-update-notice"
        data-state="missing-source"
        actions={
          onRemove ? (
            <NoticeButton
              onClick={onRemove}
              data-testid="skill-update-notice-remove"
            >
              Remove
            </NoticeButton>
          ) : undefined
        }
      >
        You can keep using this copy or remove it.
      </Notice>
    );
  }
  if (error) {
    const checkFailed = error.kind === 'check-failed';
    return (
      <Notice
        errorSource="skill-update-notice"
        errorRecordingDisabled={
          error.kind === 'update-failed' && error.recorded === true
        }
        intent="destructive"
        title={
          checkFailed
            ? 'Couldn’t check for updates'
            : 'Couldn’t update this skill'
        }
        data-testid="skill-update-notice"
        data-state={error.kind}
        detail={error.detail}
        actions={
          <NoticeButton
            onClick={checkFailed ? action.onCheck : action.onApply}
            disabled={action.pending !== 'none'}
            data-testid="skill-update-notice-retry"
          >
            Try again
          </NoticeButton>
        }
      >
        {null}
      </Notice>
    );
  }

  if (action.pending === 'applying') {
    return (
      <Notice
        icon={<RefreshSpinner spinning size="sm" tone="secondary" />}
        data-testid="skill-update-notice"
        data-state="applying"
      >
        Updating to the latest version…
      </Notice>
    );
  }

  if (!action.updateAvailable) return null;
  return (
    <Notice
      title="Update available"
      data-testid="skill-update-notice"
      data-state="available"
      actions={
        <NoticeButton
          variant="primary"
          onClick={action.onApply}
          disabled={action.pending !== 'none'}
          data-testid="skill-read-detail-apply-update"
        >
          Update
        </NoticeButton>
      }
    >
      A newer version of this skill is ready to install.
    </Notice>
  );
}

export interface SkillUpdateStatusProps {
  action: SkillUpdateAction | undefined;
}

function checkedAgo(checkedAt: number, now: number): string {
  const age =
    now - checkedAt < 60_000 ? 'just now' : formatRelativeTime(checkedAt, now);
  return `Checked ${age}`;
}

export function hasSkillUpdateStatus(
  action: SkillUpdateAction | undefined,
): boolean {
  if (action?.status !== 'ready') return false;
  if (action.pending === 'checking') return true;
  return (
    !action.updateAvailable &&
    action.error === undefined &&
    action.checkedAt !== undefined
  );
}

export function SkillUpdateStatus({
  action,
}: SkillUpdateStatusProps): JSX.Element | null {
  const now = useMinuteClock();
  if (action?.status !== 'ready' || !hasSkillUpdateStatus(action)) return null;
  if (action.pending === 'checking') {
    return (
      <span
        className="inline-flex items-center gap-1.5"
        role="status"
        data-testid="skill-update-status"
        data-state="checking"
      >
        <RefreshSpinner spinning size="sm" />
        Checking for updates…
      </span>
    );
  }
  const checkedAt = action.checkedAt ?? now;
  return (
    <span
      className="inline-flex items-center gap-1.5"
      role="status"
      data-testid="skill-update-status"
      data-state="up-to-date"
    >
      Up to date
      <span aria-hidden="true">·</span>
      Checked{' '}
      {now - checkedAt < 60_000
        ? 'just now'
        : formatRelativeTime(checkedAt, now)}
    </span>
  );
}

export function skillUpdateMenuItem(
  action: SkillUpdateAction | undefined,
): DetailMoreMenuItem | null {
  if (!action) return null;
  if (action.status === 'blocked') {
    return {
      id: 'check-updates',
      label: 'Check for updates',
      icon: <RefreshIcon />,
      testId: 'skill-read-detail-check-updates',
      onSelect: (): void => {},
      disabled: true,
      reason: action.reason,
    };
  }
  return {
    id: 'check-updates',
    label: 'Check for updates',
    icon: <RefreshIcon />,
    testId: 'skill-read-detail-check-updates',
    onSelect: action.onCheck,
    disabled: action.pending !== 'none',
  };
}

export function SkillVersionFact({
  action,
  version,
  onRemove,
  refreshError,
  onShareUpdate,
  sourceChanged,
}: {
  readonly action: SkillUpdateAction | undefined;
  readonly version?: string;
  readonly onRemove?: () => void;
  readonly refreshError?: string;
  readonly onShareUpdate?: () => void;
  readonly sourceChanged?: boolean;
}): JSX.Element {
  const now = useMinuteClock();
  const ready = action?.status === 'ready' ? action : undefined;
  const error = ready?.error;
  const missing = error?.kind === 'missing-source';
  const failure = ((): DetailVersionUpdate['failure'] => {
    if (refreshError) return { text: refreshError };
    if (!ready || !error) return undefined;
    const label = missing
      ? 'No longer in its source'
      : error.kind === 'check-failed'
        ? 'Couldn’t check for updates'
        : 'Couldn’t update this skill';
    const run = missing
      ? onRemove
      : error.kind === 'check-failed'
        ? ready.onCheck
        : ready.onApply;
    return {
      text: label,
      ...(error.kind !== 'missing-source' && error.detail
        ? { detail: error.detail }
        : {}),
      tone: missing ? 'attention' : 'failed',
      ...(run
        ? {
            retry: {
              label: missing ? 'Remove' : 'Try again',
              run,
              disabled: ready.pending !== 'none',
            },
          }
        : {}),
    };
  })();
  const available =
    onShareUpdate !== undefined ||
    sourceChanged === true ||
    (action !== undefined && action.updateAvailable && !missing);
  const state: DetailUpdateState =
    ready?.pending === 'applying'
      ? 'applying'
      : ready?.pending === 'checking'
        ? 'checking'
        : available
          ? 'available'
          : hasSkillUpdateStatus(ready)
            ? 'current'
            : 'unknown';
  const checkedAt =
    state === 'current' && !failure ? ready?.checkedAt : undefined;
  return (
    <DetailVersionUpdateFact
      update={{
        version,
        versionReplay: 'block',
        state,
        ...(checkedAt !== undefined
          ? { checked: checkedAgo(checkedAt, now) }
          : {}),
        ...(onShareUpdate || ready
          ? {
              run:
                onShareUpdate ??
                (sourceChanged && !action?.updateAvailable
                  ? undefined
                  : ready?.onApply),
              check: ready?.onCheck,
            }
          : {}),
        ...(action?.status === 'blocked' && !onShareUpdate
          ? { note: action.reason }
          : {}),
        ...(failure ? { failure } : {}),
      }}
      testId="skill-version-fact"
    />
  );
}
