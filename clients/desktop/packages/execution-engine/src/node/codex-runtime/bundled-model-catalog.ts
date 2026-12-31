import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  getBundledCodexBinaryPath,
  getEnhancedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';

const execFileAsync = promisify(execFile);
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

async function loadCodexModelCatalog(
  args: readonly string[],
  signal: AbortSignal,
): Promise<unknown> {
  const { stdout } = await execFileAsync(
    getBundledCodexBinaryPath(),
    ['debug', 'models', ...args],
    {
      encoding: 'utf8',
      env: getEnhancedEnv({
        includeCanopySecrets: false,
        environment: false,
      }),
      timeout: CATALOG_TIMEOUT_MS,
      maxBuffer: CATALOG_MAX_BUFFER_BYTES,
      signal,
    },
  );
  const parsed: unknown = JSON.parse(stdout);
  return parsed;
}

export function loadBundledCodexModelCatalog(
  signal: AbortSignal,
): Promise<unknown> {
  return loadCodexModelCatalog(['--bundled'], signal);
}

export function loadAccountCodexModelCatalog(
  signal: AbortSignal,
): Promise<unknown> {
  return loadCodexModelCatalog([], signal);
}
