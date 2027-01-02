import type { OrchestratorInstructionsDraft } from '@canopy/protocol/remote-control/shell';

export interface OrchestratorRetentionSettings {
  readonly archiveRetentionDays?: number | null;
  readonly autoArchiveDays?: number | null;
}

export interface OrchestratorSettingsDraftClient {
  loadInstructions(): Promise<OrchestratorInstructionsDraft>;
  loadRetention(): Promise<OrchestratorRetentionSettings>;
  saveInstructions(draft: OrchestratorInstructionsDraft): Promise<string>;
  saveRetention(
    patch: OrchestratorRetentionSettings,
  ): Promise<OrchestratorRetentionSettings>;
}
