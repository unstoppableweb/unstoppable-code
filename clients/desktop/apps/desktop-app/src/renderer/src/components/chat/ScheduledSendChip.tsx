import { Button, ControlButton } from '@canopy/ui-shared/components';
import { ScheduledSendCapsule } from '@canopy/ui-shared/components/chat';
import type { JSX } from 'react';
import {
  CloseMediumIcon,
  ScheduleIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { HoverCard } from '@canopy/ui-shared/components';
import {
  formatScheduledSendCompactLabel,
  formatScheduledSendFullLabel,
  formatScheduledSendLabel,
} from '@/lib/scheduledSendLabel';

export interface ScheduledSendChipProps {
  readonly runAt: string;
  readonly error: string | null;
  readonly editable: boolean;
  readonly compact?: boolean;
  readonly onEdit: () => void;
  readonly onClear: () => void;
  readonly now?: Date;
}

export function ScheduledSendControl({
  runAt,
  error,
  editable,
  compact = false,
  onEdit,
  onClear,
  now,
}: ScheduledSendChipProps): JSX.Element {
  const date = new Date(runAt);
  const tooltip =
    error ??
    (editable
      ? `Sends ${formatScheduledSendFullLabel(date)}. Click to change.`
      : 'Clear this schedule to send with Cursor');
  return (
    <ScheduledSendCapsule failed={error !== null}>
      <HoverCard
        surfaceClassName="w-max max-w-72"
        surfacePadding="relaxed"
        content={<span className="text-xs fg-primary">{tooltip}</span>}
      >
        <ControlButton
          type="button"
          onClick={onEdit}
          disabled={!editable}
          data-testid="chat-input-scheduled-send-pill"
          aria-label={
            error === null
              ? `Scheduled send, ${formatScheduledSendFullLabel(date)}`
              : `Scheduled send failed: ${error}`
          }
          presentation="composer-toolbar-chip"
          appearance={{ variant: 'capsule', ink: 'inherit' }}
        >
          <ScheduleIcon size="sm" className="shrink-0" />
          {error !== null
            ? compact
              ? null
              : "Couldn't schedule"
            : compact
              ? formatScheduledSendCompactLabel(date, now)
              : formatScheduledSendLabel(date, now)}
        </ControlButton>
      </HoverCard>
      <Button
        variant="ghost"
        size="md"
        iconOnly
        ink="inherit"
        touchArea="grown"
        onClick={onClear}
        aria-label="Clear scheduled send"
        data-testid="chat-input-scheduled-send-clear"
      >
        <CloseMediumIcon size="sm" aria-hidden />
      </Button>
    </ScheduledSendCapsule>
  );
}
