import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type { CopilotAccount } from '@canopy/protocol/preferences';
import type {
  HarnessCopilotRepair,
  HarnessCopilotRepairCheck,
  HarnessCopilotRepairFailure,
  HarnessCopilotRepairOutcome,
} from '@canopy/protocol/remote-control/harness-setup';

export type { CopilotAccount } from '@canopy/protocol/preferences';

export interface CopilotConnectionStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  version: string;
  phase:
    | 'idle'
    | 'downloading'
    | 'verifying'
    | 'installing'
    | 'authorizing'
    | 'checking'
    | 'connected';
  percent?: number;
  archiveBytes?: number;
  account?: CopilotAccount | null;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: string;
}

export interface CopilotAccountUsage {
  account: CopilotAccount;
  limits: Array<{
    id: string;
    label: string;
    usedPercent?: number;
    resetsAt?: string;
    unlimited: boolean;
  }>;
}

export const COPILOT_SERVICE_REPAIRS = [
  'restart-background-service',
  'take-over-background-service',
] as const satisfies readonly HarnessCopilotRepair[];
export type CopilotServiceRepair = HarnessCopilotRepair;
export type CopilotServiceRepairFailure = HarnessCopilotRepairFailure;
export type CopilotServiceRepairOutcome = HarnessCopilotRepairOutcome;
export type CopilotServiceRepairCheck = HarnessCopilotRepairCheck;

export interface CopilotConnectionApi {
  status(): Promise<CopilotConnectionStatus>;
  connect(): Promise<CopilotConnectionStatus>;
  cancel(): Promise<void>;
  disconnect(): Promise<void>;
  account(): Promise<CopilotAccount | null>;
  changeAccount(): Promise<CopilotConnectionStatus>;
  listModels(): Promise<CopilotModelEntry[]>;
  repairCheck(repair: CopilotServiceRepair): Promise<CopilotServiceRepairCheck>;
  repair(repair: CopilotServiceRepair): Promise<CopilotServiceRepairOutcome>;
  onProgress(callback: (status: CopilotConnectionStatus) => void): () => void;
}
