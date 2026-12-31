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

const DAEMON_MCP_HARNESS_INSTALL_FILE = join(
  'mcp-servers',
  'harness-installs.json',
);

const daemonDisk: HarnessInstallStoreDisk = createHarnessInstallNodeDisk({
  ensurePrivateLockDirectory,
  withOwnerLockFile,
  flushDirectory,
});

export function createDaemonMcpHarnessInstalls(options: {
  dataRoot: string;
  disk?: HarnessInstallStoreDisk;
  environment?: Readonly<Record<string, string | undefined>>;
  os?: NodeJS.Platform;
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
