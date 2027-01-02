import {
  MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
  type CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  type CatalogProviderConnectorListResult,
  type ProviderConnectorCatalogEntry,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import {
  McpHarnessInstallRemovedError,
  McpHarnessInstallsNewerError,
  commitMcpHarnessInstall,
  commitMcpHarnessResync,
  commitMcpHarnessRetry,
  forgetMcpHarnessInstallRecord,
  sanitizeMcpHarnessInstallRecord,
  type McpHarnessInstallRecordPort,
} from './mcp-harness-install';
import {
  CodexHomeMismatchError,
  listAdvertisedCodexProviderConnectors,
} from './provider-connectors-codex';
import {
  McpHarnessStageLeaseRefusedError,
  claimMcpHarnessStageLease,
  stageMcpHarnesses,
  type McpHarnessStageLeases,
  type McpHarnessStagingPort,
} from './mcp-harness-staging';

export interface CoreMcpHarnessInstallHost {
  readonly records: McpHarnessInstallRecordPort;
  readonly listProviderConnectors?: (
    catalog: readonly ProviderConnectorCatalogEntry[],
    options?: { readonly codexHomeHash?: string },
  ) => Promise<CatalogProviderConnectorListResult>;
  readonly staging?: {
    readonly port: McpHarnessStagingPort;
    readonly leases: McpHarnessStageLeases;
  };
}

function asOperationError(error: unknown): unknown {
  if (error instanceof McpHarnessStageLeaseRefusedError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.catalog.mcpServer.harnessStageLeaseRefused',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof McpHarnessInstallRemovedError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.catalog.mcpServer.harnessInstallRemoved',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof McpHarnessInstallsNewerError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.catalog.mcpServer.harnessInstallsNewer',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof CodexHomeMismatchError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof TypeError)
    return new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.catalog.mcpServer.harnessInstallInvalid',
      message: error.message,
      retry: { kind: 'never' },
    });
  return error;
}

function withoutMeta<T extends { readonly _meta?: unknown }>(
  params: T,
): Omit<T, '_meta'> {
  const { _meta, ...rest } = params;
  void _meta;
  return rest;
}

async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asOperationError(error);
  }
}

function requireStaging(
  host: CoreMcpHarnessInstallHost,
): NonNullable<CoreMcpHarnessInstallHost['staging']> {
  if (host.staging !== undefined) return host.staging;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'MCP harness staging runs on the background service only.',
    retry: { kind: 'never' },
  });
}

function untilSettledOrCancelled(
  settled: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(canopyCancelledError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(canopyCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    settled.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

export function createCoreMcpHarnessInstallHandlers(
  host: CoreMcpHarnessInstallHost,
): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS
  >;
} {
  const { records } = host;
  const listProviderConnectors =
    host.listProviderConnectors ?? listAdvertisedCodexProviderConnectors;
  return {
    queries: {
      'core.catalog.mcpServer.harnessInstall.list': async (
        { afterLease },
        { signal },
      ) => {
        if (afterLease !== undefined)
          await untilSettledOrCancelled(
            requireStaging(host).leases.whenSettled(afterLease),
            signal,
          );
        const raw = await records.store.read();
        const sanitized: typeof raw = {};
        for (const [id, record] of Object.entries(raw)) {
          sanitized[id] = sanitizeMcpHarnessInstallRecord(record);
        }
        return { records: sanitized };
      },
      'core.catalog.providerConnector.list': ({ catalog, codexHomeHash }) =>
        refusing(() =>
          listProviderConnectors(
            catalog,
            codexHomeHash === undefined ? undefined : { codexHomeHash },
          ),
        ),
    },
    instructions: {
      'core.catalog.mcpServer.harnessInstall.install': (params) =>
        refusing(async () => {
          const record = await commitMcpHarnessInstall(
            records,
            withoutMeta(params),
          );
          return {
            record:
              record === null ? null : sanitizeMcpHarnessInstallRecord(record),
          };
        }),
      'core.catalog.mcpServer.harnessInstall.retry': (params) =>
        refusing(async () => ({
          record: sanitizeMcpHarnessInstallRecord(
            await commitMcpHarnessRetry(records, withoutMeta(params)),
          ),
        })),
      'core.catalog.mcpServer.harnessInstall.resync': (params) =>
        refusing(async () => {
          const record = await commitMcpHarnessResync(
            records,
            withoutMeta(params),
          );
          return {
            record:
              record === undefined
                ? null
                : sanitizeMcpHarnessInstallRecord(record),
          };
        }),
      'core.catalog.mcpServer.harnessInstall.stage': (params) =>
        refusing(async () => {
          const staging = requireStaging(host);
          return stageMcpHarnesses(
            staging.port,
            staging.leases,
            withoutMeta(params),
          );
        }),
      'core.catalog.mcpServer.harnessInstall.commit': ({ lease }) =>
        refusing(async () => {
          const staging = requireStaging(host);
          const claimed = claimMcpHarnessStageLease(
            staging.port,
            staging.leases,
            lease,
          );
          try {
            return await staging.port.withConfigurationFence(async () => {
              const { commit, assertStaged } = await claimed.admit();
              const fence = { precondition: assertStaged };
              if (commit.kind === 'retry')
                return {
                  record: sanitizeMcpHarnessInstallRecord(
                    await commitMcpHarnessRetry(records, commit.params, fence),
                  ),
                };
              const record = await commitMcpHarnessInstall(
                records,
                commit.params,
                fence,
              );
              return {
                record:
                  record === null
                    ? null
                    : sanitizeMcpHarnessInstallRecord(record),
              };
            });
          } finally {
            claimed.settled();
          }
        }),
      'core.catalog.mcpServer.harnessInstall.forget': ({ serverId }) =>
        refusing(async () => ({
          removed: await forgetMcpHarnessInstallRecord(records.store, serverId),
        })),
    },
  };
}
