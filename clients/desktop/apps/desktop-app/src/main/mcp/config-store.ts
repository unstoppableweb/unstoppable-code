import { mkdir } from 'node:fs/promises';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  getDataDir,
  getMcpServersIndexFilePath,
  getMcpServerFilePath,
} from '../lib/paths';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { inspectRemovalInDaemon } from '../lib/daemon-mcp-curated-route';
import { McpConfigRepository, mcpConfigDisk } from './config-repository';
import { createMcpRemovalSourceReader } from './config-removal-source';

/** Main's one config/index reader (core-daemon writes); root resolvers follow canonical relocation. */
export const mcpConfigRepository: McpConfigRepository = new McpConfigRepository(
  { index: getMcpServersIndexFilePath, server: getMcpServerFilePath },
  mcpConfigDisk,
  createMcpRemovalSourceReader(getMcpServerFilePath),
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
