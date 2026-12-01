'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { useState, type ReactNode } from 'react';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import type { RemoteControlRunStatus } from './remote-control-types';
import { useBrandOptional } from '@/components/brand-provider';
import {
  runStatusGlyphState,
  statusBadgeTone,
  type BadgeTone,
  type StatusBadgeTone,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import { Button } from '@canopy/ui-shared/components';
import { StatusLabel } from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { LoadingSpinner } from '@canopy/ui-shared/primitives/LoadingSpinner';

interface RemoteControlPanelShellProps {
  title: string;
  description?: string;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  children: ReactNode;
  actions?: ReactNode;
  testId?: string;
}

export function RemoteControlPanelShell({
  title,
  description,
  visibleStatus,
  commandsDisabled,
  children,
  actions,
  testId,
}: RemoteControlPanelShellProps) {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const disconnectedHint = `${REMOTE_CONTROL_LABEL} is disconnected. Reconnect from ${brandDisplayName} to continue.`;
  const queuedHint = `Command queued until ${brandDisplayName} reconnects.`;
  return (
    <Surface
      as="section"
      variant="tinted-panel"
      extent="parent"
      className="flex flex-col"
      data-testid={testId ?? 'remote-control-panel'}
    >
      <Surface
        as="header"
        variant="quiet-panel"
        boundary="bottom"
        padding="panel-heading"
        gap="item"
        direction="row"
        className="items-start justify-between"
      >
        <div className="min-w-0">
          <Heading level={2} variant="title" truncate>
            {title}
          </Heading>
          {description && (
            <p className="mt-0.5 truncate text-xs fg-secondary">
              {description}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        )}
      </Surface>
      <div className="flex-1 overflow-auto p-4 text-s fg-primary">
        {children}
      </div>
      {visibleStatus !== 'active' && (
        <Surface
          as="footer"
          variant="quiet-panel"
          boundary="top"
          padding="section-default"
          aria-live="polite"
          data-testid="remote-control-panel-status-hint"
        >
          <span className="text-xs fg-secondary">
            {commandsDisabled ? disconnectedHint : queuedHint}
          </span>
        </Surface>
      )}
    </Surface>
  );
}

export function RemoteControlPanelEmptyHint({
  hydrating,
  syncingMessage,
  emptyMessage,
  testId,
}: {
  hydrating: boolean;
  syncingMessage: string;
  emptyMessage: string;
  testId?: string;
}): ReactNode {
  if (hydrating) {
    return (
      <p
        className="flex items-center gap-2 text-xs fg-secondary"
        data-testid={testId ?? 'remote-control-panel-syncing'}
        aria-live="polite"
      >
        <LoadingSpinner decorative sizePx={12} />
        <span>{syncingMessage}</span>
      </p>
    );
  }
  return (
    <p
      className="text-xs fg-secondary"
      data-testid={testId ?? 'remote-control-panel-empty'}
    >
      {emptyMessage}
    </p>
  );
}

interface RemoteControlCommandButtonResult {
  queuedWhileReconnecting?: boolean;
}

export function shouldShowQueuedNotice(input: {
  result: RemoteControlCommandButtonResult | void | undefined;
  visibleStatus: RemoteControlConnectionStatus;
}): boolean {
  const { result, visibleStatus } = input;
  if (visibleStatus === 'active') return false;
  if (!result || typeof result !== 'object') return false;
  return result.queuedWhileReconnecting === true;
}

interface RemoteControlCommandButtonProps {
  label: string;
  onClick: () =>
    | Promise<RemoteControlCommandButtonResult | void>
    | RemoteControlCommandButtonResult
    | void;
  commandsDisabled: boolean;
  visibleStatus: RemoteControlConnectionStatus;
  variant?: 'primary' | 'secondary';
  testId?: string;
}

export function RemoteControlCommandButton({
  label,
  onClick,
  commandsDisabled,
  visibleStatus,
  variant = 'primary',
  testId,
}: RemoteControlCommandButtonProps) {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<'queued' | 'failed' | null>(null);

  const handleClick = async (): Promise<void> => {
    setFeedback(null);
    setPending(true);
    try {
      const result = await onClick();
      if (
        shouldShowQueuedNotice({ result: result ?? undefined, visibleStatus })
      ) {
        setFeedback('queued');
      }
    } catch {
      setFeedback('failed');
    } finally {
      setPending(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-2">
      <Button
        variant={variant}
        size="compact"
        disabled={commandsDisabled || pending}
        onClick={() => {
          void handleClick();
        }}
        data-testid={testId}
      >
        {pending ? 'Sending…' : label}
      </Button>
      {feedback === 'queued' && (
        <span className="text-3xs fg-secondary">
          {`Queued until ${brandDisplayName} reconnects.`}
        </span>
      )}
      {feedback === 'failed' && (
        <StatusLabel size="3xs">
          {`Command failed in ${brandDisplayName}.`}
        </StatusLabel>
      )}
    </span>
  );
}

/**
 * A run status as the shared `Badge`: its tone, whether it is quiet, the
 * leading `StatusGlyph` state (if any) and the label.
 */
export function remoteControlRunStatusBadge(
  status: RemoteControlRunStatus | string | undefined,
): {
  tone: BadgeTone;
  muted: boolean;
  glyph: StatusGlyphState | null;
  label: string;
} {
  const badge = runStatusBadgeTone(status);
  return {
    tone: statusBadgeTone(badge.tone),
    muted: badge.muted,
    glyph: runStatusGlyphState(status),
    label: runStatusLabel(status),
  };
}

/**
 * Run status → the shared status-badge tone. Its leading glyph comes from
 * the shared status glyph map, so a running run is the neutral spinner on a
 * neutral badge, never the blue one. Queued work wears the quiet (muted)
 * neutral tint, as the shared pipeline-run rows render it: nothing needs the
 * user until it runs.
 */
function runStatusBadgeTone(
  status: RemoteControlRunStatus | string | undefined,
): {
  tone: StatusBadgeTone;
  muted: boolean;
} {
  switch (status) {
    case 'queued':
      return { tone: 'paused', muted: true };
    case 'completed':
    case 'success':
      return { tone: 'success', muted: false };
    case 'failed':
    case 'timed_out':
      return { tone: 'failed', muted: false };
    default:
      return { tone: 'neutral', muted: false };
  }
}

const RUN_STATUS_LABELS: Readonly<Record<string, string>> = {
  queued: 'Queued',
  running: 'Running',
  stopping: 'Stopping',
  paused: 'Paused',
  completed: 'Completed',
  success: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
};

function runStatusLabel(
  status: RemoteControlRunStatus | string | undefined,
): string {
  if (!status) return 'Unknown';
  return RUN_STATUS_LABELS[status] ?? status;
}
