import type {
  PlanDisplayStatusKind,
  StatusGlyphState,
} from '@canopy/ui-shared/lib';

/**
 * A tracked plan's status as the Activity card's leading glyph: waiting
 * plans are queued, a plan being built runs, and a built one is done.
 */
export function planCardStatusGlyph(
  kind: PlanDisplayStatusKind,
): StatusGlyphState {
  switch (kind) {
    case 'implementing':
      return 'running';
    case 'implemented':
      return 'done';
    case 'dismissed':
      return 'cancelled';
    case 'pending':
    case 'approved':
    case 'unknown':
      return 'queued';
  }
}
