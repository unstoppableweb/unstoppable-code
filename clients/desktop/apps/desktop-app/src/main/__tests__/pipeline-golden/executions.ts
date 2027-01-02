import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

function yaml(...rows: string[]): string {
  return `${rows.join('\n')}\n`;
}

export const SUCCESS_YAML = yaml(
  'pipeline:',
  '  name: Golden run success',
  '  on:',
  '    dispatch:',
  '      inputs:',
  '        greeting:',
  '          type: string',
  '          default: hello',
  '  jobs:',
  '    build:',
  '      name: Build',
  '      steps:',
  '        - id: greet',
  '          run: |',
  '            echo "$GREETING"',
  '            echo "said=$GREETING" >> "$CANOPY_OUTPUT"',
  '          env:',
  '            GREETING: ${{ inputs.greeting }}',
  '    report:',
  '      name: Report',
  '      needs: [build]',
  '      steps:',
  '        - id: done',
  '          run: echo "${{ needs.build.outputs.said }}"',
);

const TERMINAL = ['success', 'failure', 'cancelled'];

export async function waitForExecution(
  executionsDir: string,
  executionId: string,
  statuses: readonly string[] = [...TERMINAL, 'paused'],
): Promise<ExecutionState> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const state = await loadExecutionState(executionId, executionsDir);
    if (state && statuses.includes(state.status)) return state;
    if (Date.now() > deadline)
      throw new Error(
        `Execution ${executionId} stayed ${state?.status ?? 'missing'}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
