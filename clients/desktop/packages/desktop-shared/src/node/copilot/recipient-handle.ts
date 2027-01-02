import type { CopilotAccount } from '../../types/copilot-connection';
import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type {
  CopilotTurnRequest,
  CopilotTurnResult,
} from '@canopy/copilot-recipient/turn-driver';

export interface CopilotQuotaResult {
  quotaSnapshots: Record<
    string,
    | {
        remainingPercentage: number;
        isUnlimitedEntitlement: boolean;
        resetDate?: string;
      }
    | undefined
  >;
}

export interface CopilotRecipientHandle {
  readonly account: CopilotAccount | null;
  readonly generation: number;
  runTurn(request: CopilotTurnRequest): Promise<CopilotTurnResult>;
  listModels(signal: AbortSignal): Promise<CopilotModelEntry[]>;
  getQuota(signal: AbortSignal): Promise<CopilotQuotaResult>;
  close(): Promise<void>;
}
