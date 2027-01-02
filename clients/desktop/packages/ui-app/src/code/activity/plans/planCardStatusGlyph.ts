import type {
  PlanDisplayStatusKind,
  StatusGlyphState,
} from '@canopy/ui-shared/lib';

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
