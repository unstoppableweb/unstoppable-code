'use client';

import { type JSX, useMemo } from 'react';
import * as yaml from 'js-yaml';
import type { SharedWorkflowRoutine } from '@canopy/protocol/bots';
import { CodeBlock, Disclosure } from '@canopy/ui-shared/components';
import { describeFiveFieldCron } from '@canopy/ui-shared/lib/cron-description';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SHARED_BOT_PREVIEW_COPY } from '../bots-copy';

/** The steps the install check allows (`SHARED_BOT_WORKFLOW_STEPS`). */
const STEP_LABELS: ReadonlyMap<unknown, string> = new Map([
  ['builtin/create-bot-entry', SHARED_BOT_PREVIEW_COPY.workflowStep.startChat],
  [
    'builtin/send-agent-message',
    SHARED_BOT_PREVIEW_COPY.workflowStep.sendMessage,
  ],
  ['builtin/agent-prompt', SHARED_BOT_PREVIEW_COPY.workflowStep.agentPrompt],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a workflow's steps do, each once, in the text's order. Empty when any
 * of it can't be read or named, so the row never says less than it runs.
 */
function workflowStepLabels(rawPipeline: string): string[] {
  let parsed: unknown;
  try {
    parsed = yaml.load(rawPipeline, { schema: yaml.JSON_SCHEMA });
  } catch {
    return [];
  }
  // A saved workflow's text has its definition under `pipeline`.
  const pipeline =
    isRecord(parsed) && 'pipeline' in parsed ? parsed.pipeline : parsed;
  if (!isRecord(pipeline) || !isRecord(pipeline.jobs)) return [];
  const labels = new Set<string>();
  for (const job of Object.values(pipeline.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) return [];
    const steps: readonly unknown[] = job.steps;
    for (const step of steps) {
      const label = isRecord(step) ? STEP_LABELS.get(step.uses) : undefined;
      if (label === undefined) return [];
      labels.add(label);
    }
  }
  return [...labels];
}

function WorkflowRoutineRow({
  routine,
  rowTestId,
}: {
  readonly routine: SharedWorkflowRoutine;
  readonly rowTestId: string;
}): JSX.Element {
  const { name, schedule, action } = routine;
  const { rawPipeline } = action.pipeline;
  const steps = useMemo(() => workflowStepLabels(rawPipeline), [rawPipeline]);
  const details = [
    ...(steps.length > 0 ? [SHARED_BOT_PREVIEW_COPY.workflowSteps(steps)] : []),
    ...(action.inputNames.length > 0
      ? [SHARED_BOT_PREVIEW_COPY.workflowInputs(action.inputNames)]
      : []),
  ];
  return (
    <li className="flex min-w-0 flex-col" data-testid={rowTestId}>
      {/* What the routine is called, when it runs and what it does: Bot
          content, blocked in session replay, as CodeBlock blocks its own. The
          toggle names nothing and stays recordable. */}
      <div className={`${REPLAY_BLOCK_CLASS} flex min-w-0 flex-col`}>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 wrap-anywhere fg-primary">{name}</span>
          <span
            className="min-w-0 wrap-anywhere text-xs fg-tertiary"
            data-testid={`${rowTestId}-when`}
          >
            {describeFiveFieldCron(schedule.expression) ?? schedule.expression}
          </span>
        </span>
        {details.map((line) => (
          <span
            key={line}
            className="min-w-0 wrap-anywhere text-xs fg-tertiary"
            data-testid={`${rowTestId}-detail`}
          >
            {line}
          </span>
        ))}
      </div>
      <Disclosure
        label={SHARED_BOT_PREVIEW_COPY.showWorkflow}
        dataTestId={`${rowTestId}-text`}
      >
        <CodeBlock variant="tint" size="xs" className="max-h-60">
          {rawPipeline}
        </CodeBlock>
      </Disclosure>
    </li>
  );
}

export interface SharedBotWorkflowRoutineListProps {
  readonly routines: readonly SharedWorkflowRoutine[];
  /** The list's test id, and its rows'. */
  readonly dataTestId: string;
  readonly rowTestId: string;
}

/**
 * A shared Bot's workflow routines (CAN-9550), each by name, when it runs,
 * the steps it uses, the inputs its creator set (names only) and its whole
 * text: the rows the sharer reviews in Share and the person adding it reviews
 * in Add, and what the Bot's page shows.
 */
export function SharedBotWorkflowRoutineList({
  routines,
  dataTestId,
  rowTestId,
}: SharedBotWorkflowRoutineListProps): JSX.Element {
  return (
    <ul className="flex min-w-0 flex-col gap-2 text-s" data-testid={dataTestId}>
      {routines.map((routine) => (
        <WorkflowRoutineRow
          key={routine.id}
          routine={routine}
          rowTestId={rowTestId}
        />
      ))}
    </ul>
  );
}
