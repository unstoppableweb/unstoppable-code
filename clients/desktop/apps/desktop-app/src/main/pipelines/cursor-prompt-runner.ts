import { runCursorPromptWithDriver } from '@canopy/desktop-shared/node/pipelines/cursor-prompt-runner';
import {
  SETUP_WITHDRAWN,
  createSetupWithdrawal,
  stepTimedOutMessage,
} from '@canopy/execution-engine/node/pipelines/step-timeout';
import type {
  CursorPromptRunnerRequest,
  CursorPromptRunnerResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  cursorBaseEnvironment,
  getManagedCursorRuntime,
} from '../cursor/connection';
import { cursorConnectionStatus } from '../cursor/runtime-status';
import { spawnProviderProcess } from '../agent-runs/provider-process-host';

const CONNECT_MESSAGE = 'Connect Cursor in Settings to run this step.';

export async function runCursorPipelinePrompt(
  request: CursorPromptRunnerRequest,
): Promise<CursorPromptRunnerResult> {
  const budgetStartedAt = request.budgetStartedAt ?? Date.now();
  const budgetRemainingMs = (): number =>
    budgetStartedAt + request.totalTimeoutMs - Date.now();
  const cancelled = (): CursorPromptRunnerResult => ({
    status: 'cancelled',
    transcript: '',
    failure: {
      version: 1,
      provider: 'cursor',
      agent_harness: 'cursor',
      had_agent_activity: false,
      message: 'Cursor workflow turn was cancelled.',
    },
  });
  const failure = (message: string): CursorPromptRunnerResult => ({
    status: 'failure',
    transcript: '',
    failure: {
      version: 1,
      provider: 'cursor',
      agent_harness: 'cursor',
      had_agent_activity: false,
      message,
    },
  });
  const signal = request.signal ?? new AbortController().signal;

  const withdrawal = createSetupWithdrawal(signal, budgetRemainingMs());
  const withdrawnResult = (): CursorPromptRunnerResult =>
    withdrawal.reason === 'cancelled'
      ? cancelled()
      : failure(stepTimedOutMessage(request.totalTimeoutMs));

  try {
    return await runSetupAndTurn();
  } finally {
    withdrawal.release();
  }

  async function runSetupAndTurn(): Promise<CursorPromptRunnerResult> {
    if (withdrawal.withdrawn) return withdrawnResult();

    const status = await withdrawal.race(
      cursorConnectionStatus().catch(() => undefined),
    );
    if (status === SETUP_WITHDRAWN) return withdrawnResult();
    if (!status || !(status.supported && status.enabled && status.installed))
      return failure(CONNECT_MESSAGE);
    if (withdrawal.withdrawn) return withdrawnResult();
    const managed = await withdrawal.race(
      getManagedCursorRuntime(withdrawal.signal).then(
        (resolved) => resolved,
        () => undefined,
      ),
    );
    if (managed === SETUP_WITHDRAWN) return withdrawnResult();
    if (!managed) {
      if (withdrawal.withdrawn) return withdrawnResult();
      return failure(CONNECT_MESSAGE);
    }
    if (withdrawal.withdrawn) return withdrawnResult();
    return runCursorPromptWithDriver(
      { ...request, budgetStartedAt },
      {
        launch: managed.launch,
        target: managed.target,
        spawner: spawnProviderProcess,
        baseEnvironment: cursorBaseEnvironment({
          runtime: 'pipeline',
          ...(request.projectId ? { workspaceId: request.projectId } : {}),
        }),
      },
    );
  }
}
