import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PreferencesData } from '@canopy/desktop-shared/types';

const CHECK_TIMEOUT_MS = 10_000;

export interface ClaudePluginCheck {
  readonly folder: string;
  readonly configDir: string;
  readonly admissions: PreferencesData['claudeModAdmissions'];
  readonly modsDisabled: boolean;
}

export async function readClaudePluginsLeftOut(
  check: ClaudePluginCheck,
): Promise<string[]> {
  const worker = new Worker(join(__dirname, 'claude-plugin-check-worker.js'), {
    workerData: check,
    execArgv: [],
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string[]>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('The plugin check timed out.')),
        CHECK_TIMEOUT_MS,
      );
      worker.once('message', (ids: unknown) => {
        if (Array.isArray(ids) && ids.every((id) => typeof id === 'string'))
          resolve(ids);
        else reject(new Error('Invalid plugin check result.'));
      });
      worker.once('error', reject);
      worker.once('exit', () =>
        reject(new Error('The plugin check ended without a result.')),
      );
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
