import type { ThinkingLevel } from '@canopy/protocol/thinking';

export interface CursorModelEntry {
  id: string;
  rawModelId: string;
  label: string;
  supportedThinkingLevels?: ThinkingLevel[];
  catalogName?: string;
}
