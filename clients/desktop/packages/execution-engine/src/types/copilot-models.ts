import type { ThinkingLevel } from '@canopy/protocol/thinking';

export interface CopilotModelEntry {
  id: string;
  rawModelId: string;
  label: string;
  contextWindow?: number;
  supportsVision: boolean;
  supportedThinkingLevels: ThinkingLevel[];
}
