import { OPERATIONAL_STATUS_COLORS } from './operational-status-colors';

export type StatusGlyphState =
  | 'needs-you'
  | 'running'
  | 'queued'
  | 'ready'
  | 'done'
  | 'merged'
  | 'failed'
  | 'paused'
  | 'cancelled';

export const STATUS_GLYPH_STATES = [
  'needs-you',
  'running',
  'queued',
  'ready',
  'done',
  'merged',
  'failed',
  'paused',
  'cancelled',
] as const satisfies readonly StatusGlyphState[];

export type StatusGlyphShape =
  | 'spinner'
  | 'dot'
  | 'circle-help'
  | 'circle-dashed'
  | 'circle-check'
  | 'git-merge'
  | 'circle-x'
  | 'circle-pause'
  | 'circle-stop';

export interface StatusGlyphSpec {
  readonly shape: StatusGlyphShape;
  readonly ink: string;
  readonly label: string;
}

export const STATUS_GLYPHS: Readonly<
  Record<StatusGlyphState, StatusGlyphSpec>
> = {
  'needs-you': { shape: 'circle-help', ink: 'fg-warning', label: 'Needs you' },
  running: { shape: 'spinner', ink: '', label: 'Running' },
  queued: { shape: 'circle-dashed', ink: 'fg-tertiary', label: 'Queued' },
  ready: {
    shape: 'dot',
    ink: OPERATIONAL_STATUS_COLORS.unread.foreground,
    label: 'Ready to review',
  },
  done: {
    shape: 'circle-check',
    ink: OPERATIONAL_STATUS_COLORS.success.foreground,
    label: 'Done',
  },
  merged: {
    shape: 'git-merge',
    ink: OPERATIONAL_STATUS_COLORS.merged.foreground,
    label: 'Merged',
  },
  failed: {
    shape: 'circle-x',
    ink: OPERATIONAL_STATUS_COLORS.failed.foreground,
    label: 'Failed',
  },
  paused: {
    shape: 'circle-pause',
    ink: OPERATIONAL_STATUS_COLORS.paused.foreground,
    label: 'Paused',
  },
  cancelled: { shape: 'circle-stop', ink: 'fg-tertiary', label: 'Cancelled' },
};

export function runStatusGlyphState(
  status: string | undefined,
  inputRequested = false,
): StatusGlyphState | null {
  if (status === 'paused' && inputRequested) return 'needs-you';
  switch (status) {
    case 'pending':
    case 'queued':
    case 'waiting_for_capacity':
      return 'queued';
    case 'running':
    case 'restarting':
    case 'stopping':
      return 'running';
    case 'paused':
      return 'paused';
    case 'success':
    case 'succeeded':
    case 'completed':
      return 'done';
    case 'failure':
    case 'failed':
    case 'timed_out':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'skipped':
      return 'cancelled';
    default:
      return null;
  }
}
