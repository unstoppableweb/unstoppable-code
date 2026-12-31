import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import type {
  ProviderRateLimitSnapshot,
  ProviderUsageErrorInfo,
} from '@canopy/execution-engine/types/observability';
import type {
  AccountProxyConnection,
  AccountProxyErrorCode,
  AccountProxyLocalRuntime,
  AccountProxyRoutingStrategy,
} from '@canopy/protocol/preferences';

export { ACCOUNT_PROXY_ROUTING_STRATEGIES } from '@canopy/protocol/preferences';
export type {
  AccountProxyConnection,
  AccountProxyConnectionKind,
  AccountProxyErrorCode,
  AccountProxyLocalPhase,
  AccountProxyLocalRuntime,
  AccountProxyRoutingStrategy,
} from '@canopy/protocol/preferences';

export const ACCOUNT_PROXY_MIN_MAJOR_VERSION = 8;

export type AccountProxyAccountStatus =
  | 'active'
  | 'cooling'
  | 'error'
  | 'disabled'
  | 'refreshing'
  | 'pending'
  | 'sign-in-required';

export interface AccountProxyLimit {
  readonly id: 'five-hour' | 'weekly';
  readonly usedPercent: number;
  readonly resetsAt: number | null;
}

export interface AccountProxyUsageSnapshot {
  readonly rateLimits: ProviderRateLimitSnapshot[];
  readonly planType?: string;
  readonly source: 'live' | 'passive';
  readonly lastUpdatedAt?: string;
  readonly errorInfo?: ProviderUsageErrorInfo;
  readonly retryAt?: number;
}

export interface AccountProxyAccount {
  readonly authIndex: string;
  readonly provider: string;
  readonly label: string;
  readonly source: 'sign-in' | 'api-key';
  readonly fileName: string | null;
  readonly planType: string | null;
  readonly status: AccountProxyAccountStatus;
  readonly statusMessage: string | null;
  readonly availableAt: number | null;
  readonly limits: readonly AccountProxyLimit[];
  readonly usage?: AccountProxyUsageSnapshot;
}

export interface AccountProxyError {
  readonly secureStorageFailure?: SecureStorageFailure;
  readonly code: AccountProxyErrorCode;
  readonly message: string;
}

export interface AccountProxyRouting {
  readonly strategy: AccountProxyRoutingStrategy;
  readonly sessionAffinity: boolean | null;
}

export type AccountProxySignInProvider = 'claude' | 'codex';

export interface AccountProxySignIn {
  readonly provider: AccountProxySignInProvider;
  readonly authIndex?: string;
  readonly phase: 'waiting' | 'failed';
  readonly message: string | null;
}

export type AccountProxySignInRequest =
  | {
      readonly action: 'start';
      readonly provider: AccountProxySignInProvider;
      readonly authIndex?: string;
    }
  | { readonly action: 'reopen' }
  | { readonly action: 'cancel' };

export interface AccountProxyLocalControlRequest {
  readonly action: 'start' | 'stop' | 'restart';
}

export interface AccountProxyStatus {
  readonly available: boolean;
  readonly connection: AccountProxyConnection | null;
  readonly state: 'not-configured' | 'needs-key' | 'connected' | 'error';
  readonly error: AccountProxyError | null;
  readonly version: string | null;
  readonly accounts: readonly AccountProxyAccount[];
  readonly routing: AccountProxyRouting | null;
  readonly keepChatOnOneAccount: boolean;
  readonly routeClaude: boolean;
  readonly routeCodex: boolean;
  readonly refreshedAt: number | null;
  readonly local: AccountProxyLocalRuntime;
  readonly signIn: AccountProxySignIn | null;
}

export interface AccountProxySessionAccount {
  readonly connectionId?: string;
  readonly authIndex: string;
  readonly label: string | null;
  readonly provider: string | null;
  readonly requests: number;
  readonly current: boolean;
}

export interface AccountProxyChatRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface AccountProxyChatPin {
  readonly connectionId: string;
  readonly authIndex: string;
  readonly provider: string;
  readonly source: 'sign-in' | 'api-key';
  readonly label: string;
  readonly pinnedAt: number;
}

export type AccountProxyPinBlocker =
  | 'disabled'
  | 'model'
  | 'shared-prefix'
  | 'needs-prefix'
  | 'forced-prefix'
  | 'unknown'
  | 'unverified';

export interface AccountProxyPinOption {
  readonly authIndex: string;
  readonly blocker: AccountProxyPinBlocker | null;
  readonly message: string | null;
}

export type AccountProxyPinProblemCode =
  | 'removed'
  | 'replaced'
  | 'disabled'
  | 'signed-out'
  | 'limited'
  | 'route'
  | 'connection'
  | 'unchecked';

export interface AccountProxyPinProblem {
  readonly code: AccountProxyPinProblemCode;
  readonly message: string;
  readonly availableAt: number | null;
}

export type AccountProxyDirectBlocker =
  | 'signed-out'
  | 'organization-gateway'
  | 'model';

export interface AccountProxyDirectChoice {
  readonly chosen: boolean;
  readonly blocker: AccountProxyDirectBlocker | null;
  readonly message: string | null;
}

export type AccountProxyPendingChatRoute =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'pin'; readonly pin: AccountProxyChatPin };

export interface AccountProxyChatPinView {
  readonly pin: AccountProxyChatPin | null;
  readonly problem: AccountProxyPinProblem | null;
  readonly options: readonly AccountProxyPinOption[];
  readonly unavailable: string | null;
  readonly direct?: AccountProxyDirectChoice;
  readonly pending?: AccountProxyPendingChatRoute | null;
}

export interface AccountProxyChatPinRequest extends AccountProxyChatRequest {
  readonly harness: 'claude' | 'codex';
  readonly model?: string;
}

export interface AccountProxySetChatPinRequest extends AccountProxyChatPinRequest {
  readonly authIndex: string | null;
  readonly direct?: boolean;
}

export interface AccountProxyConnectRequest {
  readonly url: string;
  readonly managementKey: string;
}

export interface AccountProxyAccountRequest {
  readonly authIndex: string;
}

export interface AccountProxySetAccountDisabledRequest extends AccountProxyAccountRequest {
  readonly disabled: boolean;
}

export interface AccountProxySetRoutingStrategyRequest {
  readonly strategy: AccountProxyRoutingStrategy;
}

export type AccountProxyConnectResult =
  | { readonly ok: true; readonly status: AccountProxyStatus }
  | { readonly ok: false; readonly error: AccountProxyError };

export interface AccountProxyApi {
  status(options?: {
    readonly refresh?: boolean;
    readonly refreshUsage?: boolean;
  }): Promise<AccountProxyStatus>;
  connect(
    request: AccountProxyConnectRequest,
  ): Promise<AccountProxyConnectResult>;
  disconnect(): Promise<AccountProxyStatus>;
  setUpLocal(): Promise<AccountProxyConnectResult>;
  controlLocal(
    request: AccountProxyLocalControlRequest,
  ): Promise<AccountProxyStatus>;
  signIn(request: AccountProxySignInRequest): Promise<AccountProxyStatus>;
  setAccountDisabled(
    request: AccountProxySetAccountDisabledRequest,
  ): Promise<AccountProxyStatus>;
  removeAccount(
    request: AccountProxyAccountRequest,
  ): Promise<AccountProxyStatus>;
  setRoutingStrategy(
    request: AccountProxySetRoutingStrategyRequest,
  ): Promise<AccountProxyStatus>;
  sessionAccounts(
    request: AccountProxyChatRequest,
  ): Promise<readonly AccountProxySessionAccount[]>;
  chatPin(
    request: AccountProxyChatPinRequest,
  ): Promise<AccountProxyChatPinView>;
  setChatPin(
    request: AccountProxySetChatPinRequest,
  ): Promise<AccountProxyChatPinView>;
  onChanged(callback: (status: AccountProxyStatus) => void): () => void;
}
