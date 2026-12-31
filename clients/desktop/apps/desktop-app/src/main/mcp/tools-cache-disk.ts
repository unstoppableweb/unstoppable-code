import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import type { McpServerToolsCacheFile } from '@canopy/execution-engine/types/mcp-servers';
import { getDataDir, getMcpServerToolsCacheFilePath } from '../lib/paths';

export async function withMcpToolsCacheLock<T>(
  work: () => Promise<T>,
): Promise<T> {
  const dataRoot = getDataDir();
  await mkdir(dataRoot, { recursive: true });
  return withW5ProcessFileLocks(
    [getMcpServerToolsCacheFilePath()],
    { dataRoot, timeoutMs: 15_000 },
    work,
  );
}

export async function writeMcpToolsCache(
  cache: McpServerToolsCacheFile,
): Promise<void> {
  const filePath = getMcpServerToolsCacheFilePath();
  const temporaryPath = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
  await mkdir(dirname(filePath), { recursive: true });
  try {
    await writeFile(temporaryPath, JSON.stringify(cache, null, 2), 'utf8');
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
