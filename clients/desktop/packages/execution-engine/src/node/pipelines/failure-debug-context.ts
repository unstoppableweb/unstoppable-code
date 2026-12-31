import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  buildPipelineFailureDebugPrompt,
  type PipelineFailureDebugContextResult,
} from '../../lib/pipeline-failure-debug-prompt';
import type { JobResult, StepLogLocator } from '../../types/pipeline';
import {
  isPathInsideExecutionsDir,
  loadExecutionState,
} from './executor/execution-state';
import { getStepLogFilePath } from './executor/step-log-path';
import type { ExecutionRuntime } from './executor/types';

function currentAttempt(job: JobResult | undefined): number {
  return Math.max(job?.retry_count ?? 0, job?.retry_history?.length ?? 0);
}

function currentIteration(job: JobResult | undefined): number {
  return Math.max(1, job?.iteration_count ?? 1);
}

export async function readPipelineFailureDebugContext(
  executionId: string,
  runtime: Pick<ExecutionRuntime, 'executionsDir'>,
): Promise<PipelineFailureDebugContextResult | null> {
  const { executionsDir } = runtime;
  const state = await loadExecutionState(executionId, executionsDir);
  if (!state) return null;

  return buildPipelineFailureDebugPrompt(state, {
    readReportFile: async (id, kind) => {
      if (id !== executionId) {
        return { success: false, error: 'Invalid execution id' };
      }
      const filePath =
        kind === 'text'
          ? state.report_outputs?.report_file
          : state.report_outputs?.report_json_file;
      if (!filePath) {
        return { success: false, error: `${kind} report was not available` };
      }
      const resolvedPath = resolve(filePath);
      if (!isPathInsideExecutionsDir(executionsDir, resolvedPath)) {
        return { success: false, error: 'Invalid report file path' };
      }
      return {
        success: true,
        data: {
          content: await readFile(resolvedPath, 'utf8'),
          filePath: resolvedPath,
        },
      };
    },
    readStepLog: async (locator: StepLogLocator) => {
      const physicalJobId = locator.jobId;
      const definition = physicalJobId
        ? state.job_definitions[physicalJobId]
        : undefined;
      const stepResult = physicalJobId ? state.jobs[physicalJobId] : undefined;
      const step = stepResult?.steps[locator.stepId];
      const logPath =
        locator.logFilePath ??
        step?.log_file ??
        getStepLogFilePath(
          runtime,
          locator.executionId,
          definition?.artifact_locator?.job_id ?? locator.jobId,
          locator.stepId,
          locator.attempt ?? currentAttempt(stepResult),
          locator.iteration ?? currentIteration(stepResult),
          locator.recovery ?? 0,
          definition?.artifact_locator?.matrix_child_id,
        );
      const resolvedPath = resolve(logPath);
      if (!isPathInsideExecutionsDir(executionsDir, resolvedPath)) {
        return { success: false, error: 'Invalid log file path' };
      }
      try {
        const raw = await readFile(resolvedPath, 'utf8');
        const lines = raw.replace(/\r\n/g, '\n').split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        return { success: true, data: { lines } };
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          Reflect.get(error, 'code') === 'ENOENT'
        ) {
          return { success: true, data: { lines: [] } };
        }
        return { success: false, error: String(error) };
      }
    },
  });
}
