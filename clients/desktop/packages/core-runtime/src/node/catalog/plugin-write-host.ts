import type { CanopyHandlerContext } from '../../runtime/types';
import type {
  CatalogPluginCodexCompatPrepareParams,
  CatalogPluginCodexCompatResult,
  CatalogPluginCodexCompatSetDisabledParams,
  CatalogPluginHarnessRecordsUpdateResult,
  CatalogPluginInstallBuiltInParams,
  CatalogPluginInstallBuiltInResult,
  CatalogPluginInstallExternalResult,
  CatalogPluginInstallForHarnessesParams,
  CatalogPluginInstallForHarnessesResult,
  CatalogPluginMarketplaceAddParams,
  CatalogPluginMarketplaceAddResult,
  CatalogPluginMarketplaceRefreshParams,
  CatalogPluginMarketplaceRefreshResult,
  CatalogPluginMarketplaceRemoveParams,
  CatalogPluginMarketplaceRemoveResult,
  CatalogPluginMarketplaceUpdateParams,
  CatalogPluginMarketplaceUpdateResult,
  CatalogPluginRetryHarnessInstallResult,
  CatalogRecommendedPluginsApplyResult,
  PluginHarnessRecordChange,
  PluginWriteHarnessItemRef,
} from '@canopy/protocol/canopy-core';

/**
 * The originating caller of a plugin write (CAN-9911), resolved by the
 * handlers from the validated wire origin. An external import can run
 * in main without a window or paired device. It carries no grants. A
 * host maps `kind` to its own policy (a window acts as this computer's user, a
 * remote device under its pairing) and never widens authority from it.
 */
export type PluginWriteOriginatingCaller =
  | {
      readonly kind: 'main';
      readonly strict: boolean;
      readonly principalId: string;
      readonly clientInstanceId: string;
      readonly authorityId: string;
    }
  | {
      readonly kind: 'window';
      readonly principalId: string;
      readonly clientInstanceId: string;
      readonly authorityId: string;
    }
  | {
      readonly kind: 'remoteDevice';
      /** `remote-device:<deviceId>`, as main's bridge caller names it. */
      readonly principalId: string;
      readonly clientInstanceId: string;
      readonly authorityId: string;
      readonly deviceId: string;
    };

export interface PluginWriteExternalInstallHostRequest {
  readonly marketplaceId: string;
  readonly pluginName: string;
  readonly sourceUrl: string;
  readonly remote: boolean;
  readonly asCompanion?: boolean;
  readonly disableRedirects?: boolean;
  readonly origin: PluginWriteOriginatingCaller;
}

type PluginWriteHarness =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'opencode';

export interface PluginWriteRetryHarnessHostRequest {
  readonly item: PluginWriteHarnessItemRef;
  readonly harness: PluginWriteHarness;
  /** True only for local callers; remote callers never restore/fetch plugin sources. */
  readonly restore: boolean;
  /** The harnesses a native copy serves instead (CAN-9832 fix 2), from main. */
  readonly companionServed?: readonly PluginWriteHarness[];
  /** When the caller's Try again began (CAN-9911). */
  readonly startedAt?: string;
  readonly origin: PluginWriteOriginatingCaller;
}

/** One change to the per-harness install records (CAN-9911). */
export interface PluginWriteHarnessRecordsHostRequest {
  readonly change: PluginHarnessRecordChange;
}

export type PluginWriteInstallForHarnessesHostRequest = Omit<
  CatalogPluginInstallForHarnessesParams,
  '_meta' | 'origin'
> & { readonly origin: PluginWriteOriginatingCaller };

export interface PluginWriteRecommendedApplyHostRequest {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly repoId?: string;
  readonly selectedKeys: readonly string[];
  readonly optOutKeys: readonly string[];
  readonly clearOptOutKeys: readonly string[];
  readonly origin: PluginWriteOriginatingCaller;
}

/**
 * The operation a marketplace write belongs to (CAN-9911 T06): its
 * idempotency key, which keys its progress frames, and the caller principal
 * that may subscribe to them.
 */
export interface PluginWriteOperationRef {
  readonly operationId: string;
  readonly scope: string;
}

/**
 * Host port behind the 11 `core.catalog.*` plugin and marketplace write
 * operations (CAN-3166 S9). The core-runtime handlers enforce wire validation,
 * security invariants (protected marketplaces, SSRF/stored-source gate,
 * redirect disabling, credential redaction, harness/stand-in validation,
 * remote restore restriction, scope ID validation), serialized execution, and
 * keyed idempotency before delegating single-writer effects to this port.
 *
 * Contract for an attached host (W5): each method performs the same effects as
 * Electron main's in-process path. The per-harness install records are the
 * host's alone (CAN-9911): after an install, update or refresh Electron main
 * sends their release and resync as `updateHarnessRecords` changes, and it
 * re-applies served harness-install decoration and inventory refreshes after
 * a routed success; the host must not rely on progress events, which the
 * daemon route does not forward.
 *
 * The port is operation-scoped (CAN-9911 T06 D2): a host attaches only the
 * methods it implements, and the handlers decline every other operation with
 * `hostUnattached` before any effect.
 *
 * The session caller is always main's proven peer. The caller-dependent
 * writes (external install, harness install and retry, recommended apply)
 * therefore pass `origin`: the window or paired device main resolved from the
 * IPC sender, checked by the handlers against the session and `remote`
 * (CAN-9911). A host attributes those effects to `origin`, not the session.
 */
export interface CoreCatalogPluginWriteHost {
  addMarketplace(
    request: Pick<CatalogPluginMarketplaceAddParams, 'repo' | 'fromShare'> & {
      readonly operation?: PluginWriteOperationRef;
    },
  ): Promise<CatalogPluginMarketplaceAddResult>;

  removeMarketplace(
    request: Pick<CatalogPluginMarketplaceRemoveParams, 'id' | 'providers'> & {
      readonly operation?: PluginWriteOperationRef;
    },
  ): Promise<CatalogPluginMarketplaceRemoveResult>;

  updateMarketplace(
    request: Pick<CatalogPluginMarketplaceUpdateParams, 'id'> & {
      readonly operation?: PluginWriteOperationRef;
    },
  ): Promise<CatalogPluginMarketplaceUpdateResult>;

  refreshMarketplaces(
    request: Pick<
      CatalogPluginMarketplaceRefreshParams,
      'providerUpdates' | 'includeCodexOfficialStatus'
    > & { readonly operation?: PluginWriteOperationRef },
  ): Promise<CatalogPluginMarketplaceRefreshResult>;

  /** Reads the external source URL recorded in this computer's marketplace cache. */
  readStoredPluginSource(
    marketplaceId: string,
    pluginName: string,
  ): Promise<string | undefined>;

  /** Optional host-specific credential-free URL projector for remote-source checks. */
  credentialFreeGitUrl?(rawUrl: string): string;

  /** Optional host-specific error scrubber for remote install errors. */
  scrubRemoteErrorText?(errorText: string, storedUrl: string): string;

  /** Optional warning sink for failed credentialed remote installs. */
  logRemoteCredentialedFailure?(details: {
    readonly marketplaceId: string;
    readonly pluginName: string;
    readonly reason: string;
    readonly error: string;
  }): void;

  installExternalPlugin(
    request: PluginWriteExternalInstallHostRequest,
  ): Promise<CatalogPluginInstallExternalResult>;

  installBuiltInPlugin(
    request: Pick<
      CatalogPluginInstallBuiltInParams,
      'marketplaceId' | 'pluginName' | 'providers'
    >,
  ): Promise<CatalogPluginInstallBuiltInResult>;

  installForHarnesses(
    request: PluginWriteInstallForHarnessesHostRequest,
  ): Promise<CatalogPluginInstallForHarnessesResult>;

  retryHarnessInstall(
    request: PluginWriteRetryHarnessHostRequest,
  ): Promise<CatalogPluginRetryHarnessInstallResult>;

  /**
   * CAN-9911: every other write to the per-harness install records (resync
   * after an update, companion links, the end of an uninstall). The host
   * that attaches `installForHarnesses` attaches this too: it is the records'
   * one writer. Optional: a host without it declines the operation
   * `hostUnattached`, as for any operation it does not attach.
   */
  updateHarnessRecords?(
    request: PluginWriteHarnessRecordsHostRequest,
  ): Promise<CatalogPluginHarnessRecordsUpdateResult>;

  setCodexCompatDisabled(
    request: Pick<
      CatalogPluginCodexCompatSetDisabledParams,
      'marketplaceId' | 'pluginName' | 'disabled'
    >,
  ): Promise<CatalogPluginCodexCompatResult>;

  prepareCodexCompatibility(
    request: Pick<
      CatalogPluginCodexCompatPrepareParams,
      'marketplaceId' | 'pluginName'
    >,
  ): Promise<CatalogPluginCodexCompatResult>;

  applyRecommendedPlugins(
    request: PluginWriteRecommendedApplyHostRequest,
    context: CanopyHandlerContext,
  ): Promise<CatalogRecommendedPluginsApplyResult>;
}
