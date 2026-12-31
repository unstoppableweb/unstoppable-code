import type { JSX } from 'react';
import type { SubagentStatus } from '@canopy/agent-transcript';
import { OPERATIONAL_STATUS_COLORS } from '../../../../lib/operational-status-colors';
import type { StatusGlyphState } from '../../../../lib/status-glyph';
import {
  StatusGlyph,
  type StatusGlyphSize,
} from '../../../../primitives/StatusGlyph';

const STATUS_INK: Readonly<Record<SubagentStatus, string>> = {
  running: 'fg-secondary',
  starting: 'fg-secondary',
  queued: OPERATIONAL_STATUS_COLORS.paused.foreground,
  approval: 'fg-warning',
  idle: 'fg-tertiary',
  completed: OPERATIONAL_STATUS_COLORS.success.foreground,
  interrupted: 'fg-tertiary',
  failed: OPERATIONAL_STATUS_COLORS.failed.foreground,
  cancelled: 'fg-tertiary',
  'stopped-by-parent': 'fg-tertiary',
};

export function subagentStatusInk(status: SubagentStatus): string {
  return STATUS_INK[status];
}

const GLYPH_STATE: Readonly<Record<SubagentStatus, StatusGlyphState>> = {
  running: 'running',
  starting: 'running',
  queued: 'queued',
  approval: 'needs-you',
  idle: 'paused',
  completed: 'done',
  failed: 'failed',
  interrupted: 'cancelled',
  cancelled: 'cancelled',
  'stopped-by-parent': 'cancelled',
};

function glyphSize(size: number): StatusGlyphSize {
  if (size <= 12) return 12;
  return size <= 16 ? 14 : 20;
}

export interface SubagentStatusGlyphProps {
  readonly status: SubagentStatus;
  readonly size?: number;
  readonly spinnerSize?: number;
}

export function SubagentStatusGlyph({
  status,
  size = 12,
  spinnerSize = size,
}: SubagentStatusGlyphProps): JSX.Element {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center"
      data-status={status}
    >
      <StatusGlyph
        state={GLYPH_STATE[status]}
        size={glyphSize(size)}
        spinnerSize={spinnerSize}
      />
    </span>
  );
}
