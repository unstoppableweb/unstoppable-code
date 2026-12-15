import { mkdir } from 'node:fs/promises';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  getDataDir,
  getMcpRemovalEvidenceDir,
  getMcpServersIndexFilePath,
  getMcpServerFilePath,
} from '../lib/paths';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { inspectRemovalInDaemon } from '../lib/daemon-mcp-curated-route';
import { McpConfigRepository, mcpConfigDisk } from './config-repository';
import { createMcpRemovalEvidenceHost } from './config-removal-disk';
import {
  assertMcpConfigAdmission,
  assertMcpRemovalEvidenceAdmission,
} from './config-writer-admission';

/** Single production config/index authority; root resolvers follow canonical relocation. */
export const mcpConfigRepository: McpConfigRepository = new McpConfigRepository(
  { index: getMcpServersIndexFilePath, server: getMcpServerFilePath },
  mcpConfigDisk,
  createMcpRemovalEvidenceHost({
    root: getMcpRemovalEvidenceDir,
    dataRoot: getDataDir,
    serverPath: getMcpServerFilePath,
    secureFiles: hostPlatformServices(
      createPlatformEndpointServices(hostPlatformOperatingSystem()),
    ).secureFiles,
    assertAdmission: () => {
      assertMcpConfigAdmission();
      assertMcpRemovalEvidenceAdmission();
    },
  }),
  async (paths, work) => {
    const dataRoot = getDataDir();
    await mkdir(dataRoot, { recursive: true });
    return withW5ProcessFileLocks(paths, { dataRoot, timeoutMs: 15_000 }, work);
  },
  {
    read: inspectRemovalInDaemon,
    // The in-memory epoch also changes on sign-out and back into the same account.
    owner: () => {
      const context = getWorkspaceContextService();
      return JSON.stringify([
        getDataDir(),
        context.accountEpoch(),
        context.getState().revision,
      ]);
    },
  },
);
