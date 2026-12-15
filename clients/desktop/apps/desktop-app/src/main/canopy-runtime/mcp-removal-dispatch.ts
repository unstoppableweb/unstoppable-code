import { CanopyOperationError } from '@canopy/core-runtime';
import {
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  MCP_REMOVAL_GRANT,
  MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
  type CanopyCallerDescriptor,
  type CatalogProviderConnectorListResult,
  type ProviderConnectorCatalogEntry,
} from '@canopy/protocol/canopy-core';
import type { McpServerHarnessInstalls } from '@canopy/protocol/mcp-servers';
import type {
  McpRemovalCandidatesResult,
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
  InspectMcpRemovalRequest,
  InspectMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import {
  McpHarnessInstallsNewerError,
  type McpHarnessInstallRecords,
  type McpHarnessStagingOnCore,
} from '../mcp/harness-installs';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { withMcpRemovalAdmission } from './mcp-removal-admission';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-mcp-removal',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.catalog.read', MCP_REMOVAL_GRANT],
};

/** Explicit local-user repair or saved approved repair only; never ordinary-delete fallback. */
export function forceMcpRemovalThroughCore(
  request: ForceMcpRemovalRequest,
  validateCurrent?: () => Promise<void>,
): Promise<ForceMcpRemovalResult> {
  const dispatch = (): Promise<ForceMcpRemovalResult> =>
    getDesktopCanopyRuntime().instruction(
      'core.catalog.mcpServer.removal.force',
      request,
      { caller },
    );
  return validateCurrent
    ? withMcpRemovalAdmission(validateCurrent, dispatch)
    : dispatch();
}

export function inspectMcpRemovalThroughCore(
  request: InspectMcpRemovalRequest,
): Promise<InspectMcpRemovalResult> {
  return getDesktopCanopyRuntime().query(
    'core.catalog.mcpServer.removal.inspect',
    request,
    { caller },
  );
}

export function listMcpRemovalCandidatesThroughCore(): Promise<McpRemovalCandidatesResult> {
  return getDesktopCanopyRuntime().query(
    'core.catalog.mcpServer.removal.candidates',
    {},
    { caller },
  );
}

/** Main's own caller for S14 harness-install and provider-connector ops. */
const MCP_HARNESS_INSTALL_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:mcp-harness-installs',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [MCP_HARNESS_INSTALL_GRANT, MCP_PROVIDER_CONNECTOR_READ_GRANT],
};

function unwrapMcpHarnessInstallError(error: unknown): never {
  if (!(error instanceof CanopyOperationError)) throw error;
  if (error.runtimeCause instanceof Error) throw error.runtimeCause;
  if (error.payload.code === 'core.catalog.mcpServer.harnessInstallsNewer')
    throw new McpHarnessInstallsNewerError();
  if (error.payload.code === MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE)
    throw error;
  // The route's fail-closed answers keep their kind and retry for the caller.
  if (
    error.payload.kind === 'unavailable' ||
    error.payload.kind === 'capability_unavailable'
  )
    throw error;
  throw new Error(error.payload.message);
}

/** The install record writer, on the core (CAN-3166 S14). */
export const mcpHarnessInstallRecordsThroughCore: McpHarnessInstallRecords = {
  list: () =>
    getDesktopCanopyRuntime()
      .query(
        'core.catalog.mcpServer.harnessInstall.list',
        {},
        { caller: MCP_HARNESS_INSTALL_CALLER },
      )
      .then(
        ({ records }): Record<string, McpServerHarnessInstalls> => records,
        unwrapMcpHarnessInstallError,
      ),
  install: (request) =>
    getDesktopCanopyRuntime()
      .instruction('core.catalog.mcpServer.harnessInstall.install', request, {
        caller: MCP_HARNESS_INSTALL_CALLER,
      })
      .then(({ record }) => record, unwrapMcpHarnessInstallError),
  retry: (request) =>
    getDesktopCanopyRuntime()
      .instruction('core.catalog.mcpServer.harnessInstall.retry', request, {
        caller: MCP_HARNESS_INSTALL_CALLER,
      })
      .then(({ record }) => {
        // The core answers a retry with the record it wrote or a refusal.
        if (record === null) throw new Error('This server was removed.');
        return record;
      }, unwrapMcpHarnessInstallError),
  resync: (request) =>
    getDesktopCanopyRuntime()
      .instruction('core.catalog.mcpServer.harnessInstall.resync', request, {
        caller: MCP_HARNESS_INSTALL_CALLER,
      })
      .then(({ record }) => record, unwrapMcpHarnessInstallError),
  forget: (serverId) =>
    getDesktopCanopyRuntime()
      .instruction(
        'core.catalog.mcpServer.harnessInstall.forget',
        { serverId },
        { caller: MCP_HARNESS_INSTALL_CALLER },
      )
      .then(({ removed }) => removed, unwrapMcpHarnessInstallError),
};

/**
 * Preserve lease refusals and typed availability errors from the daemon.
 */
export const mcpHarnessStagingThroughCore: McpHarnessStagingOnCore = {
  stage: (request) =>
    getDesktopCanopyRuntime()
      .instruction('core.catalog.mcpServer.harnessInstall.stage', request, {
        caller: MCP_HARNESS_INSTALL_CALLER,
      })
      .then((result) => result, unwrapMcpHarnessInstallError),
  commit: (lease) =>
    getDesktopCanopyRuntime()
      .instruction(
        'core.catalog.mcpServer.harnessInstall.commit',
        { lease },
        { caller: MCP_HARNESS_INSTALL_CALLER },
      )
      .then(({ record }) => record, unwrapMcpHarnessInstallError),
};

/** The served catalog's filter and Codex's directory, on the core (CAN-3166 S14). */
export function listProviderConnectorsThroughCore(
  catalog: readonly ProviderConnectorCatalogEntry[],
): Promise<CatalogProviderConnectorListResult> {
  return getDesktopCanopyRuntime()
    .query(
      'core.catalog.providerConnector.list',
      { catalog: [...catalog] },
      { caller: MCP_HARNESS_INSTALL_CALLER },
    )
    .then((result) => result, unwrapMcpHarnessInstallError);
}
