import { CanopyClientError } from '@canopy/core-client';
import {
  hashCodexHomePath,
  resolveCodexHomeFromEnvironment,
} from '@canopy/core-platform/codex-home';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import {
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
  type CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonNotOfferedError,
  daemonUnavailableError,
  selectDaemonMcpCurated,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's MCP harness install records, staging (CAN-9911 T14) and
 * provider connector read on the daemon (CAN-3166 S14). macOS, Linux, and
 * Windows route all eight ops over
 * main's proven peer; an unreachable or latched daemon, or another data root
 * (compared as real paths, then by device and inode; case is never folded by
 * name), throws `unavailable` with no in-process call: `retry: same_request`
 * for the reads, `never` for the instructions (never replayed). A daemon that
 * doesn't offer the operation throws `capability_unavailable` with
 * `retry: never`. None carries an operation code, so main's dispatcher passes
 * them through unchanged.
 */
type HarnessInstallQueries = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS
>;
type HarnessInstallInstructions = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS
>;

export const DAEMON_MCP_HARNESS_INSTALL_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_MCP_HARNESS_INSTALL_MUTATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function selectDaemonMcpHarnessInstalls(mutation = false): boolean {
  return selectDaemonMcpCurated(
    mutation
      ? DAEMON_MCP_HARNESS_INSTALL_MUTATION_PLATFORMS
      : DAEMON_MCP_HARNESS_INSTALL_READ_PLATFORMS,
  );
}

/** Writes are instructions that are never replayed, so their retry is `never`. */
function unavailableError(write: boolean): CanopyOperationError {
  return daemonUnavailableError(write ? 'never' : 'same_request');
}

type McpHarnessInstallFallbackCode =
  | 'codex_home_differs'
  | 'data_root_mismatch'
  | 'daemon_unreachable';

function noteFallback(
  operation: string,
  code: McpHarnessInstallFallbackCode,
  reason: string,
): void {
  logMainProcessWarn('MCP harness install operation unavailable', {
    operation,
    code,
    reason,
  });
}

function withoutMeta<T extends { readonly _meta?: unknown }>(
  params: T,
): Omit<T, '_meta'> {
  const { _meta, ...rest } = params;
  void _meta;
  return rest;
}

const owner = new AbortController();

/** Thrown when the daemon connection drops after a call was sent. */
export class McpHarnessInstallUnconfirmedError extends Error {
  constructor(write = true) {
    super(
      write
        ? "The app's background service stopped before it confirmed this change. Reopen this connection and try again."
        : "The app's background service stopped before it finished this request. Try again.",
    );
    this.name = 'McpHarnessInstallUnconfirmedError';
  }
}

/** The setup stage: nothing has been sent when this resolves or throws. */
async function acquireSession(
  operation: string,
  write: boolean,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('mcp_harness_installs', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback(operation, 'data_root_mismatch', 'another data root spelling');
    throw unavailableError(write);
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-harness-installs',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [MCP_HARNESS_INSTALL_GRANT, MCP_PROVIDER_CONNECTOR_READ_GRANT],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    throw daemonNotOfferedError();
  }
  return session;
}

async function sendToSession<T>(
  session: ElectronDaemonClient,
  call: (session: ElectronDaemonClient) => Promise<T>,
  write: boolean,
): Promise<T> {
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(wrapped) !== null)
      throw new McpHarnessInstallUnconfirmedError(write);
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    )
      throw new CanopyOperationError(wrapped.payload);
    throw wrapped;
  }
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  mutation = false,
  write = mutation,
): Promise<T> {
  if (!selectDaemonMcpHarnessInstalls(mutation)) throw unavailableError(write);
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation, write);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('mcp_harness_installs', reason);
      noteFallback(operation, 'daemon_unreachable', reason);
      throw unavailableError(write);
    }
    throw error;
  }
  return sendToSession(session, call, write);
}

const OP_LIST = 'core.catalog.mcpServer.harnessInstall.list' as const;
const OP_CONNECTORS = 'core.catalog.providerConnector.list' as const;
const OP_INSTALL = 'core.catalog.mcpServer.harnessInstall.install' as const;
const OP_RETRY = 'core.catalog.mcpServer.harnessInstall.retry' as const;
const OP_RESYNC = 'core.catalog.mcpServer.harnessInstall.resync' as const;
const OP_FORGET = 'core.catalog.mcpServer.harnessInstall.forget' as const;
const OP_STAGE = 'core.catalog.mcpServer.harnessInstall.stage' as const;
const OP_COMMIT = 'core.catalog.mcpServer.harnessInstall.commit' as const;

function codexHomeMismatchError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE,
    message:
      'The background service is configured with a different Codex home.',
    retry: { kind: 'never' },
  });
}

async function mainCodexHomeHash(): Promise<string | null> {
  const observed = getObservedCanonicalCodexHome();
  const home = observed ?? resolveCodexHomeFromEnvironment();
  return home === null ? null : hashCodexHomePath(home);
}

async function isDefaultCodexHome(codexHomeHash: string): Promise<boolean> {
  const defaultHome = resolveCodexHomeFromEnvironment({ environment: {} });
  if (defaultHome === null) return false;
  return codexHomeHash === (await hashCodexHomePath(defaultHome));
}

/** The handlers with every call routed to the daemon. */
export function withDaemonMcpHarnessInstalls(): {
  queries: HarnessInstallQueries;
  instructions: HarnessInstallInstructions;
} {
  return {
    queries: {
      [OP_LIST]: () =>
        runOnDaemon(OP_LIST, (s) => s.query(OP_LIST, {}), true, false),
      [OP_CONNECTORS]: async (p) => {
        const codexHomeHash = await mainCodexHomeHash();
        if (codexHomeHash === null) {
          noteFallback(
            OP_CONNECTORS,
            'codex_home_differs',
            'ambiguous Codex home',
          );
          throw codexHomeMismatchError();
        }
        try {
          return await runOnDaemon(OP_CONNECTORS, (s) =>
            s.query(OP_CONNECTORS, { catalog: p.catalog, codexHomeHash }),
          );
        } catch (error) {
          if (error instanceof CanopyOperationError) {
            if (
              error.payload.code === MCP_PROVIDER_CONNECTOR_HOME_MISMATCH_CODE
            ) {
              noteFallback(
                OP_CONNECTORS,
                'codex_home_differs',
                'daemon Codex home differs from desktop',
              );
            } else if (
              error.payload.kind === 'invalid_argument' &&
              error.payload.code === undefined
            ) {
              // Older daemons serve providerConnector.list@1 without
              // `codexHomeHash` in their strict request schema and always read
              // the default home. Retry without the hash only when desktop is
              // also on the default home; otherwise decline as a mismatch.
              if (await isDefaultCodexHome(codexHomeHash)) {
                return await runOnDaemon(OP_CONNECTORS, (s) =>
                  s.query(OP_CONNECTORS, { catalog: p.catalog }),
                );
              }
              noteFallback(
                OP_CONNECTORS,
                'codex_home_differs',
                'daemon does not support Codex home verification',
              );
              throw codexHomeMismatchError();
            }
          }
          throw error;
        }
      },
    },
    instructions: {
      [OP_INSTALL]: (p) =>
        runOnDaemon(
          OP_INSTALL,
          (s) => s.instruction(OP_INSTALL, withoutMeta(p)),
          true,
        ),
      [OP_RETRY]: (p) =>
        runOnDaemon(
          OP_RETRY,
          (s) => s.instruction(OP_RETRY, withoutMeta(p)),
          true,
        ),
      [OP_RESYNC]: (p) =>
        runOnDaemon(
          OP_RESYNC,
          (s) => s.instruction(OP_RESYNC, withoutMeta(p)),
          true,
        ),
      // CAN-9911 T14: staging runs only on the daemon; never in process.
      [OP_STAGE]: (p) =>
        runOnDaemon(
          OP_STAGE,
          (s) => s.instruction(OP_STAGE, withoutMeta(p)),
          true,
        ),
      [OP_COMMIT]: (p) =>
        runOnDaemon(
          OP_COMMIT,
          (s) => s.instruction(OP_COMMIT, { lease: p.lease }),
          true,
        ),
      [OP_FORGET]: (p) =>
        runOnDaemon(
          OP_FORGET,
          (s) => s.instruction(OP_FORGET, { serverId: p.serverId }),
          true,
        ),
    },
  };
}
