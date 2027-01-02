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
  readonly automatic?: true;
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
  readonly restore: boolean;
  readonly companionServed?: readonly PluginWriteHarness[];
  readonly startedAt?: string;
  readonly origin: PluginWriteOriginatingCaller;
}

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

export interface PluginWriteOperationRef {
  readonly operationId: string;
  readonly scope: string;
}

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

  readStoredPluginSource(
    marketplaceId: string,
    pluginName: string,
  ): Promise<string | undefined>;

  credentialFreeGitUrl?(rawUrl: string): string;

  scrubRemoteErrorText?(errorText: string, storedUrl: string): string;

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
