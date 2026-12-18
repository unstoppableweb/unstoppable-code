import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import type {
  ProviderRateLimitSnapshot,
  ProviderUsageErrorInfo,
} from '@canopy/execution-engine/types/observability';
import type {
  AccountProxyConnection,
  AccountProxyErrorCode,
  AccountProxyRoutingStrategy,
} from '@canopy/protocol/preferences';
// Account proxy (CLIProxyAPI) contracts shared by main, preload, and the
// renderer. See docs/planning/2026-10-12-account-proxy/README.md.

export { ACCOUNT_PROXY_ROUTING_STRATEGIES } from '@canopy/protocol/preferences';
export type {
  AccountProxyConnection,
  AccountProxyConnectionKind,
  AccountProxyErrorCode,
  AccountProxyRoutingStrategy,
} from '@canopy/protocol/preferences';

/** The oldest CLIProxyAPI major version whose v8 management API we speak. */
export const ACCOUNT_PROXY_MIN_MAJOR_VERSION = 8;

export type AccountProxyAccountStatus =
  | 'active'
  | 'cooling'
  | 'error'
  | 'disabled'
  | 'refreshing'
  | 'pending'
  /** The proxy can no longer renew this sign-in; it needs a new one. */
  | 'sign-in-required';

export interface AccountProxyLimit {
  readonly id: 'five-hour' | 'weekly';
  /** 0–100. */
  readonly usedPercent: number;
  /** Epoch milliseconds, or null when the provider did not say. */
  readonly resetsAt: number | null;
}

/** A successful provider usage observation attached to a proxy account. */
export interface AccountProxyUsageSnapshot {
  readonly rateLimits: ProviderRateLimitSnapshot[];
  /** Non-secret plan type resolved from this credential's OAuth profile. */
  readonly planType?: string;
  readonly source: 'live' | 'passive';
  /** Time of an actual provider/proxy observation; never the poll time. */
  readonly lastUpdatedAt?: string;
  readonly errorInfo?: ProviderUsageErrorInfo;
  /** Epoch milliseconds before which a rate-limited read should not retry. */
  readonly retryAt?: number;
}

export interface AccountProxyAccount {
  /** CLIProxyAPI's `auth_index`, stable per credential. */
  readonly authIndex: string;
  /** `claude`, `codex`, `antigravity`, `kimi`, `xai`, `gemini`, and so on. */
  readonly provider: string;
  /** Email, label, or the configured group name. */
  readonly label: string;
  /**
   * `sign-in` accounts are credential files the proxy can turn off or remove.
   * `api-key` accounts come from the server's config file.
   */
  readonly source: 'sign-in' | 'api-key';
  /** Credential file name; present for `sign-in` accounts only. */
  readonly fileName: string | null;
  /** Subscription type from credential metadata or this account's OAuth profile. */
  readonly planType: string | null;
  readonly status: AccountProxyAccountStatus;
  /** The proxy's own status message, when it has one. */
  readonly statusMessage: string | null;
  /** Epoch milliseconds when a cooldown ends. */
  readonly availableAt: number | null;
  readonly limits: readonly AccountProxyLimit[];
  /** Detailed provider usage, if a live or passive observation is available. */
  readonly usage?: AccountProxyUsageSnapshot;
}

export interface AccountProxyError {
  readonly secureStorageFailure?: SecureStorageFailure;
  readonly code: AccountProxyErrorCode;
  readonly message: string;
}

export interface AccountProxyRouting {
  readonly strategy: AccountProxyRoutingStrategy;
  /** The server's own `routing.session-affinity`; null when unreadable. */
  readonly sessionAffinity: boolean | null;
}

/**
 * The proxy Canopy runs on this device (CAN-4023). `unsupported` where no
 * release is published for the platform.
 */
export type AccountProxyLocalPhase =
  | 'unsupported'
  | 'not-installed'
  | 'installing'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'error';

export interface AccountProxyLocalRuntime {
  readonly phase: AccountProxyLocalPhase;
  /** The pinned release this device runs; null where unsupported. */
  readonly version: string | null;
  /** Download progress while `phase` is `installing`. */
  readonly install: {
    readonly step: 'downloading' | 'verifying' | 'installing';
    readonly percent: number | null;
  } | null;
  /** The loopback port while running. */
  readonly port: number | null;
  /** Start the proxy when Canopy starts; on unless the user turned it off. */
  readonly startWithApp: boolean;
  /** Why the last start failed, while `phase` is `error`. */
  readonly message: string | null;
}

/** Providers an account can be signed in for from the settings. */
export type AccountProxySignInProvider = 'claude' | 'codex';

/** An account sign-in started from the settings, until it finishes. */
export interface AccountProxySignIn {
  readonly provider: AccountProxySignInProvider;
  /** The credential being renewed; retained if the sign-in is retried. */
  readonly authIndex?: string;
  /** `waiting` until the browser sign-in finishes; `failed` keeps why. */
  readonly phase: 'waiting' | 'failed';
  readonly message: string | null;
}

export type AccountProxySignInRequest =
  | {
      readonly action: 'start';
      readonly provider: AccountProxySignInProvider;
      /** Sign this existing account in again instead of adding one. */
      readonly authIndex?: string;
    }
  | { readonly action: 'reopen' }
  | { readonly action: 'cancel' };

export interface AccountProxyLocalControlRequest {
  readonly action: 'start' | 'stop' | 'restart';
}

export interface AccountProxyStatus {
  /** The flag is on and the user has not turned the proxy off. */
  readonly available: boolean;
  readonly connection: AccountProxyConnection | null;
  readonly state: 'not-configured' | 'needs-key' | 'connected' | 'error';
  readonly error: AccountProxyError | null;
  readonly version: string | null;
  readonly accounts: readonly AccountProxyAccount[];
  readonly routing: AccountProxyRouting | null;
  /** "Keep a chat on one account"; on unless the user turned it off. */
  readonly keepChatOnOneAccount: boolean;
  /** Which harnesses send their requests through the proxy on this device. */
  readonly routeClaude: boolean;
  readonly routeCodex: boolean;
  /** Epoch milliseconds of the last successful read. */
  readonly refreshedAt: number | null;
  /** The proxy on this device, whether or not it is the connection. */
  readonly local: AccountProxyLocalRuntime;
  /** An account sign-in in progress on the proxy on this device. */
  readonly signIn: AccountProxySignIn | null;
}

/** One account that served a session, from the proxy's trace headers. */
export interface AccountProxySessionAccount {
  /**
   * The connection the session's requests went through. `authIndex` names an
   * account on this connection only: another connection reuses the same ids
   * for other credentials. Absent from a remote host on a release before it
   * was reported (the channel is tunneled), when the connection is unknown.
   */
  readonly connectionId?: string;
  readonly authIndex: string;
  /** Null when the recorded connection's last account list did not name it. */
  readonly label: string | null;
  readonly provider: string | null;
  readonly requests: number;
  /** The account that served the session's latest request. */
  readonly current: boolean;
}

/** Identifies one chat for {@link AccountProxyApi.sessionAccounts}. */
export interface AccountProxyChatRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/**
 * An account pinned to one chat (CAN-10365). It names one credential on one
 * connection: `authIndex` is only meaningful on `connectionId`, and the
 * provider, source and label recorded with it let a credential replaced
 * under the same id be told apart instead of silently taking the pin.
 */
export interface AccountProxyChatPin {
  readonly connectionId: string;
  readonly authIndex: string;
  readonly provider: string;
  readonly source: 'sign-in' | 'api-key';
  readonly label: string;
  /** Epoch milliseconds. */
  readonly pinnedAt: number;
}

/** Why an account can't be pinned to a chat. */
export type AccountProxyPinBlocker =
  /** Turned off in the proxy. */
  | 'disabled'
  /** Its configured models don't include the model this chat uses. */
  | 'model'
  /** Another account shares its model prefix, so the proxy can't single it out. */
  | 'shared-prefix'
  /** An API key without its own model prefix; only its config can give it one. */
  | 'needs-prefix'
  /** The proxy requires prefixes and this sign-in has none. */
  | 'forced-prefix'
  /** Its routes couldn't be read. */
  | 'unknown'
  /**
   * Its prefix is the operator's, and another account whose prefix couldn't
   * be read might share it.
   */
  | 'unverified';

/** One configured account, as a pin choice for a chat. */
export interface AccountProxyPinOption {
  readonly authIndex: string;
  readonly blocker: AccountProxyPinBlocker | null;
  /** Why it can't be pinned, for its card; null when it can be. */
  readonly message: string | null;
}

/** Why a chat's pin can't serve its next request. */
export type AccountProxyPinProblemCode =
  /** The account is no longer on the proxy. */
  | 'removed'
  /** The id now names a different credential. */
  | 'replaced'
  | 'disabled'
  | 'signed-out'
  /** At its limit; the proxy may serve it again later. */
  | 'limited'
  /** The proxy no longer has a route to this account alone. */
  | 'route'
  /** The chat's pin is for another proxy connection. */
  | 'connection'
  /** The proxy couldn't be read to check the pinned account. */
  | 'unchecked';

export interface AccountProxyPinProblem {
  readonly code: AccountProxyPinProblemCode;
  readonly message: string;
  /** Epoch milliseconds when a limited account is back, when known. */
  readonly availableAt: number | null;
}

/** Why a chat can't use the device's own Claude sign-in now (CAN-10320). */
export type AccountProxyDirectBlocker =
  /** Claude reports no sign-in on this device. */
  | 'signed-out'
  /** The chat's organization requires its own AI gateway. */
  | 'organization-gateway'
  /** The chat's model has no route through a Claude sign-in. */
  | 'model';

/**
 * The chat's own Claude sign-in as a choice beside the proxy's accounts
 * (CAN-10320). Choosing it sends the chat's work to Claude directly instead
 * of through the proxy, for this chat only.
 */
export interface AccountProxyDirectChoice {
  /** The chat uses its Claude sign-in now. */
  readonly chosen: boolean;
  readonly blocker: AccountProxyDirectBlocker | null;
  /** Why it can't be used now, for its row; null when it can. */
  readonly message: string | null;
}

/**
 * A choice made while the chat's reply ran (CAN-10320). The reply keeps the
 * route it started on; this applies when it ends.
 */
export type AccountProxyPendingChatRoute =
  | { readonly kind: 'automatic' }
  | { readonly kind: 'direct' }
  | { readonly kind: 'pin'; readonly pin: AccountProxyChatPin };

/** A chat's pin and the accounts it can be pinned to. */
export interface AccountProxyChatPinView {
  readonly pin: AccountProxyChatPin | null;
  readonly problem: AccountProxyPinProblem | null;
  /**
   * Every configured account for the chat's harness, whether or not it has
   * served this chat, each with whether it can be pinned.
   */
  readonly options: readonly AccountProxyPinOption[];
  /** Why no account can be pinned now, such as an unreadable proxy. */
  readonly unavailable: string | null;
  /**
   * The Claude sign-in choice, for a Claude chat. Absent for Codex, and from
   * a host before CAN-10320, which can't take it.
   */
  readonly direct?: AccountProxyDirectChoice;
  /** A choice waiting for the running reply to end; absent or null if none. */
  readonly pending?: AccountProxyPendingChatRoute | null;
}

/** A chat and the harness and model its pin applies to. */
export interface AccountProxyChatPinRequest extends AccountProxyChatRequest {
  readonly harness: 'claude' | 'codex';
  /** The model the chat uses, for the accounts' model lists. */
  readonly model?: string;
}

export interface AccountProxySetChatPinRequest extends AccountProxyChatPinRequest {
  /** The account to pin, or null for Automatic or the Claude sign-in. */
  readonly authIndex: string | null;
  /**
   * With a null `authIndex`, use the device's own Claude sign-in for this
   * chat instead of the proxy (CAN-10320). Claude chats only.
   */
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

/**
 * A connect attempt. Failures keep the previous connection and return the
 * error for the field it belongs to, so the user can fix it in place.
 */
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
  /**
   * Run the proxy on this device: download it if needed, start it, and make
   * it the connection in place of any server.
   */
  setUpLocal(): Promise<AccountProxyConnectResult>;
  controlLocal(
    request: AccountProxyLocalControlRequest,
  ): Promise<AccountProxyStatus>;
  /**
   * Sign an account in through the proxy on this device: opens the
   * provider's page in the browser, and the status updates when it finishes.
   */
  signIn(request: AccountProxySignInRequest): Promise<AccountProxyStatus>;
  setAccountDisabled(
    request: AccountProxySetAccountDisabledRequest,
  ): Promise<AccountProxyStatus>;
  removeAccount(
    request: AccountProxyAccountRequest,
  ): Promise<AccountProxyStatus>;
  /** Change the proxy's own `routing.strategy` through its management API. */
  setRoutingStrategy(
    request: AccountProxySetRoutingStrategyRequest,
  ): Promise<AccountProxyStatus>;
  /** The accounts that served a chat's requests so far, on this device. */
  sessionAccounts(
    request: AccountProxyChatRequest,
  ): Promise<readonly AccountProxySessionAccount[]>;
  /** A chat's pinned account and the accounts it can be pinned to. */
  chatPin(
    request: AccountProxyChatPinRequest,
  ): Promise<AccountProxyChatPinView>;
  /** Pins an account to one chat, or returns it to Automatic with null. */
  setChatPin(
    request: AccountProxySetChatPinRequest,
  ): Promise<AccountProxyChatPinView>;
  onChanged(callback: (status: AccountProxyStatus) => void): () => void;
}
