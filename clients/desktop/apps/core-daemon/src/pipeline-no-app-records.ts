import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PipelineNoAppRunRecords } from '@canopy/core-runtime/node/pipeline/host';
import {
  forgetNoAppRunRecord,
  loadNoAppRunRecord,
  saveNoAppRunRecord,
} from '@canopy/core-runtime/node/pipeline/no-app-run-record';
import {
  daemonBundledActionsDir,
  stripAmbientGitHubTokens,
} from './execution-hosts';

async function isFolder(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

export function createDaemonNoAppRunRecords(
  dataRoot: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): PipelineNoAppRunRecords {
  const executionsDir = join(dataRoot, 'pipeline-executions');
  return {
    save: (record) => saveNoAppRunRecord(executionsDir, record),
    forget: (executionId) => forgetNoAppRunRecord(executionsDir, executionId),
    load: async (executionId) => {
      const record = await loadNoAppRunRecord(executionsDir, executionId);
      if (!record) return null;
      const bundledActionsDir = (await isFolder(
        record.launch.bundledActionsDir,
      ))
        ? record.launch.bundledActionsDir
        : daemonBundledActionsDir();
      const processEnvironment: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        stripAmbientGitHubTokens(environment),
      ))
        if (typeof value === 'string') processEnvironment[key] = value;
      return {
        ...record,
        launch: { ...record.launch, bundledActionsDir },
        processEnvironment,
      };
    },
  };
}
