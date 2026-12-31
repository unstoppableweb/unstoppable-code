import { join } from 'node:path';
import {
  hashCodexHomePath,
  resolveCodexHomeFromEnvironment,
} from '@canopy/core-platform/codex-home';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { createHarnessInstallNodeDisk } from '@canopy/core-runtime/node/catalog/harness-install-node-disk';
import type { HarnessInstallStoreDisk } from '@canopy/core-runtime/node/catalog/harness-install-record-store';
import { createMcpHarnessInstallRecordStore } from '@canopy/core-runtime/node/catalog/mcp-harness-install';
import { createCoreMcpHarnessInstallHandlers } from '@canopy/core-runtime/node/catalog/mcp-harness-install-handlers';
import {
  createMcpHarnessStageLeases,
  type McpHarnessStagingPort,
} from '@canopy/core-runtime/node/catalog/mcp-harness-staging';
import {
  CodexHomeMismatchError,
  listAdvertisedCodexProviderConnectors,
} from '@canopy/core-runtime/node/catalog/provider-connectors-codex';
import {
  CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

import { createDaemonMcpHarnessStagingPort } from './mcp-harness-staging-port';
/*
 * CAN-3166 S14: the daemon is the one writer of
 * `<data>/mcp-servers/harness-installs.json`, the MCP install records of one
 * Add for every harness, and keeps the removal marks every commit checks.
 * Since CAN-9911 T14 it also stages Claude, Codex, Cursor and OpenCode itself
 * (stage + commit, a single-use lease bound to the server file); main stages
 * only Copilot and keeps the account fence between the two steps. Nothing
 * here reads a credential or an environment value. Every write holds the
 * record file's cross-process lock (CAN-9911), so another daemon or CLI host
 * on the same data root cannot
 * interleave with it. It also filters the served catalog's provider connectors
 * and reads Codex's on-disk app directory; Claude's list stays with main,
 * whose spawn environment carries values only main injects.
 */

const DAEMON_MCP_HARNESS_INSTALL_FILE = join(
  'mcp-servers',
  'harness-installs.json',
);

/** The shared record disk over this host's owner lock and folder flush. */
const daemonDisk: HarnessInstallStoreDisk = createHarnessInstallNodeDisk({
  ensurePrivateLockDirectory,
  withOwnerLockFile,
  flushDirectory,
});

export function createDaemonMcpHarnessInstalls(options: {
  dataRoot: string;
  disk?: HarnessInstallStoreDisk;
  /** Snapshot of the daemon's environment; defaults to `process.env`. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Platform path semantics for Codex home resolution; defaults to `process.platform`. */
  os?: NodeJS.Platform;
  /** Staging over this data root; defaults to the daemon's own port. */
  stagingPort?: McpHarnessStagingPort;
}): RuntimeModule {
  const path = join(options.dataRoot, DAEMON_MCP_HARNESS_INSTALL_FILE);
  const handlers = createCoreMcpHarnessInstallHandlers({
    records: {
      store: createMcpHarnessInstallRecordStore(
        () => path,
        options.disk ?? daemonDisk,
      ),
      now: () => new Date().toISOString(),
    },
    staging: {
      port:
        options.stagingPort ??
        createDaemonMcpHarnessStagingPort({ dataRoot: options.dataRoot }),
      leases: createMcpHarnessStageLeases(),
    },
    listProviderConnectors: async (catalog, request) => {
      const resolvedHome = resolveCodexHomeFromEnvironment({
        ...(options.environment !== undefined && {
          environment: options.environment,
        }),
        ...(options.os !== undefined && { os: options.os }),
      });
      if (request?.codexHomeHash !== undefined) {
        if (
          resolvedHome === null ||
          (await hashCodexHomePath(resolvedHome, options.os)) !==
            request.codexHomeHash
        ) {
          throw new CodexHomeMismatchError();
        }
      }
      return listAdvertisedCodexProviderConnectors(catalog, {
        codexHome: resolvedHome,
      });
    },
  });
  return defineRuntimeModule({
    name: 'core.catalog.mcpServer.harnessInstall',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_HARNESS_INSTALL_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
