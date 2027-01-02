import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import type { NoteCodexConfinedWrites } from '../../codex-runtime/confined-writes';
import type { CheckCodexSettings } from '../../codex-runtime/settings-check';
import type { ExecutionRuntime } from '../executor/types';
import {
  PIPELINE_OWNER_DEADLINE_MS,
  type PipelineOwnerClient,
} from './owner-client';
import { expectKind } from './owner-ports';

const NEVER = new AbortController().signal;

interface StepPlace {
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly iteration?: number;
}

export interface DaemonAgentSettingsPort {
  readonly noteWrites: (step: StepPlace) => NoteCodexConfinedWrites;
  readonly checkCodex: (step: StepPlace) => CheckCodexSettings;
  readonly check: NonNullable<ExecutionRuntime['checkAgentSettings']>;
}

export function createDaemonAgentSettingsPort(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
  },
): DaemonAgentSettingsPort {
  const askFor =
    ({ executionId, jobId, stepId, attempt, iteration = 0 }: StepPlace) =>
    (
      body: WorkerPipelineOwnerRequest,
      signal: AbortSignal,
    ): ReturnType<PipelineOwnerClient['request']> =>
      client.request(
        body,
        {
          ...run,
          childExecutionId:
            executionId === run.executionId ? null : executionId,
          jobId,
          stepId,
          attempt,
          iteration,
          deadlineMs: PIPELINE_OWNER_DEADLINE_MS.long,
        },
        signal,
      );
  return {
    noteWrites: (step) => async (writes) => {
      const ask = askFor(step);
      const { noteId } = expectKind(
        await ask({ action: 'owner.agentSettings.note', ...writes }, NEVER),
        'agentSettings.note',
      );
      return async (commands) => {
        if (noteId === null) return;
        await ask(
          { action: 'owner.agentSettings.end', noteId, commands },
          NEVER,
        );
      };
    },
    checkCodex: (step) => async (folder) => {
      const { withheld } = expectKind(
        await askFor(step)(
          { action: 'owner.agentSettings.check', folder, reader: 'codex' },
          NEVER,
        ),
        'agentSettings.check',
      );
      return withheld && withheld.files;
    },
    check: async ({ cwd, signal, ...step }) =>
      expectKind(
        await askFor(step)(
          { action: 'owner.agentSettings.check', folder: cwd },
          signal ?? NEVER,
        ),
        'agentSettings.check',
      ).withheld,
  };
}
