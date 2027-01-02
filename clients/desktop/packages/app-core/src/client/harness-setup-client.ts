import type {
  HarnessAntigravityRuntimeStatus,
  HarnessCodexLoginState,
  HarnessCopilotAccount,
  HarnessCopilotRepair,
  HarnessCopilotRepairCheck,
  HarnessCopilotRepairOutcome,
  HarnessCopilotStatus,
  HarnessCursorAccount,
  HarnessCursorAccountIntent,
  HarnessCursorStatus,
  HarnessOpenCodeStatus,
  HarnessProviderAuthStatus,
  HarnessSignInExit,
  HarnessSignInOutput,
  HarnessSignInProvider,
  HarnessSignInSession,
} from '@canopy/protocol/remote-control/harness-setup';
import type { Unsubscribe } from '../events/domain-events';

export interface HarnessManagedRuntimeClient<Status> {
  status(): Promise<Status>;
  connect(): Promise<Status>;
  cancel(): Promise<void>;
  disconnect(): Promise<void>;
  onProgress(listener: (status: Status) => void): Unsubscribe;
}

export interface HarnessCopilotRepairClient {
  check(repair: HarnessCopilotRepair): Promise<HarnessCopilotRepairCheck>;
  run(repair: HarnessCopilotRepair): Promise<HarnessCopilotRepairOutcome>;
}

export interface HarnessSetupClient {
  readonly antigravity: {
    status(): Promise<HarnessAntigravityRuntimeStatus>;
    install(operationId: string): Promise<HarnessAntigravityRuntimeStatus>;
    cancel(operationId: string): Promise<void>;
    onProgress(
      listener: (status: HarnessAntigravityRuntimeStatus) => void,
    ): Unsubscribe;
  };
  readonly cursor: HarnessManagedRuntimeClient<HarnessCursorStatus> & {
    account(): Promise<HarnessCursorAccount | null>;
    changeAccount(
      intent: HarnessCursorAccountIntent,
    ): Promise<HarnessCursorStatus>;
  };
  readonly copilot: HarnessManagedRuntimeClient<HarnessCopilotStatus> & {
    account(): Promise<HarnessCopilotAccount | null>;
    changeAccount(): Promise<HarnessCopilotStatus>;
    readonly repairs?: HarnessCopilotRepairClient;
  };
  readonly opencode: HarnessManagedRuntimeClient<HarnessOpenCodeStatus>;
  readonly providerAuth: {
    status(
      provider: 'claude' | 'codex',
      options?: { readonly forceRefresh?: boolean },
    ): Promise<HarnessProviderAuthStatus>;
  };
  readonly codexLogin: {
    startDeviceCode(request: {
      readonly confirmPause: boolean;
    }): Promise<HarnessCodexLoginState>;
    cancel(): Promise<HarnessCodexLoginState>;
    retryVerification(): Promise<HarnessCodexLoginState>;
    onState(listener: (state: HarnessCodexLoginState) => void): Unsubscribe;
  };
  readonly signIn: {
    start(provider: HarnessSignInProvider): Promise<HarnessSignInSession>;
    submitLine(sessionId: string, line: string): Promise<void>;
    stop(sessionId: string): Promise<void>;
    onOutput(listener: (output: HarnessSignInOutput) => void): Unsubscribe;
    onExit(listener: (exit: HarnessSignInExit) => void): Unsubscribe;
  };
}
