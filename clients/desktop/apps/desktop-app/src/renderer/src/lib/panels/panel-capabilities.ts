import type { PanelKind } from '@canopy/protocol';

export function canPanelKindPopOut(kind: PanelKind): boolean {
  return kind !== 'browser' && kind !== 'bot-work';
}
