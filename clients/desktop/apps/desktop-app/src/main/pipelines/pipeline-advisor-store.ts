import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  PipelineAdvisorReport,
  PipelineAdvisorSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import {
  normalizePipelineAdvisorSnapshot,
  PIPELINE_ADVISOR_REPORT_LIMIT,
} from '@canopy/protocol/canopy-core';

export const PIPELINE_ADVISOR_FILE_NAME = 'pipeline-advisor.json';

export function getPipelineExecutionDataDir(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(executionsDir, executionId);
}

export function getPipelineAdvisorSnapshotPath(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(
    getPipelineExecutionDataDir(executionsDir, executionId),
    PIPELINE_ADVISOR_FILE_NAME,
  );
}

export async function readPipelineAdvisorSnapshot(
  executionsDir: string,
  executionId: string,
): Promise<PipelineAdvisorSnapshot | null> {
  try {
    const raw = await readFile(
      getPipelineAdvisorSnapshotPath(executionsDir, executionId),
      'utf8',
    );
    return normalizePipelineAdvisorSnapshot(JSON.parse(raw), executionId);
  } catch {
    return null;
  }
}

export async function writePipelineAdvisorSnapshot(
  executionsDir: string,
  snapshot: PipelineAdvisorSnapshot,
): Promise<void> {
  const normalized = normalizePipelineAdvisorSnapshot(snapshot);
  if (!normalized) {
    throw new Error('Cannot write invalid pipeline advisor snapshot.');
  }

  const filePath = getPipelineAdvisorSnapshotPath(
    executionsDir,
    normalized.executionId,
  );
  await mkdir(path.dirname(filePath), { recursive: true });

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let shouldCleanup = true;
  try {
    await writeFile(tempPath, JSON.stringify(normalized, null, 2), 'utf8');
    await rename(tempPath, filePath);
    shouldCleanup = false;
  } finally {
    if (shouldCleanup) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}

export function normalizePipelineAdvisorReports(
  reports: PipelineAdvisorReport[],
): PipelineAdvisorReport[] {
  return reports.slice(-PIPELINE_ADVISOR_REPORT_LIMIT);
}
