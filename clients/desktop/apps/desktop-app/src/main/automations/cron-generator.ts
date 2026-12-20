import { randomUUID } from 'node:crypto';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import { validateAutomationTrigger } from '@canopy/desktop-shared/lib/automations';
import { isRecord } from '../lib/type-guards';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
  type ObservedHelperUsage,
} from '../lib/helper-observed-task';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import { runPortableHelper } from '../lib/daemon-helper-request-route';

/*
 * CAN-9910: the automation editor's cron generator. `cron_generation` is in
 * `HELPER_DAEMON_KINDS`, so core-daemon runs the model call: main sends the
 * prompts, schema and the model choices it read from its preferences as one
 * plain-data `worker.agent.helper.request`, and checks the answer here. On an
 * account proxy, model gateway or AI Credits route, whose loopback env stays
 * in main, the shared route runs the same request in main instead. Main
 * keeps the observed task: its route and the run's usage, but no prompt or
 * transcript, which stay with the helper host.
 */

export interface GenerateCronExpressionInput {
  description: string;
  model: string;
  thinkingLevel: StandardThinkingLevel;
}

export interface GenerateCronExpressionResult {
  expression: string;
}

/** How long one generation may take on the helper host. */
const CRON_GENERATION_TIMEOUT_MS = 180_000;

const CRON_GENERATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    expression: {
      type: 'string',
      description:
        'A valid five-field cron expression: minute hour day-of-month month day-of-week.',
    },
  },
  required: ['expression'],
} as const;

const SYSTEM_PROMPT = [
  'You convert natural-language recurring schedule descriptions into five-field cron expressions.',
  'Return only JSON that matches the provided schema.',
  'The expression must use exactly five fields: minute, hour, day-of-month, month, day-of-week.',
  'Use numeric cron syntax only: *, */N, A, A-B, A-B/N, and comma-separated combinations.',
  'Do not use seconds, years, @daily aliases, named weekdays, named months, L, W, or # syntax.',
  "Assume the schedule is evaluated in the user's local timezone.",
  'If the description is ambiguous, choose the most conventional interpretation.',
].join('\n');

function userPrompt(description: string): string {
  return [
    'Create one valid five-field cron expression for this schedule.',
    '',
    'Trigger schedule description:',
    description,
  ].join('\n');
}

function isCronGenerationResult(
  value: unknown,
): value is GenerateCronExpressionResult {
  return isRecord(value) && typeof value.expression === 'string';
}

function validateGeneratedExpression(expression: string): string | null {
  return validateAutomationTrigger({
    kind: 'cron',
    expression: expression.trim(),
    timezone: 'local',
  });
}

export async function generateCronExpression(
  input: GenerateCronExpressionInput,
): Promise<GenerateCronExpressionResult> {
  const description = input.description.trim();
  if (!description) {
    throw new Error('Trigger schedule description is required.');
  }

  const taskKey = `helper:cron-generation:${randomUUID()}`;
  startObservedHelperTask({
    taskKey,
    eventType: 'cron_generation',
    label: 'Cron Generation',
    model: input.model,
  });

  let usage: ObservedHelperUsage | undefined;
  try {
    const result = await runPortableHelper(
      {
        kind: 'cron_generation',
        label: 'Cron Generation',
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        systemPrompt: SYSTEM_PROMPT,
        userMessage: userPrompt(description),
        schema: CRON_GENERATION_SCHEMA,
        maxTurns: 1,
        timeoutMs: CRON_GENERATION_TIMEOUT_MS,
        localMemoryEnabled: await readLocalMemoryEnabledPreference(),
        routing: { onDeviceOnly: false },
      },
      isCronGenerationResult,
      new AbortController().signal,
      {
        taskKey,
        onUsage: (reported): void => {
          usage = reported;
        },
      },
    );
    if (!result) {
      throw new Error('Cron generator did not return a cron expression.');
    }

    const validationError = validateGeneratedExpression(result.expression);
    if (validationError) {
      throw new Error(
        `Generated cron expression is invalid: ${validationError}`,
      );
    }

    finalizeObservedHelperTask(taskKey, 'success', undefined, usage);
    return { expression: result.expression.trim() };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    finalizeObservedHelperTask(taskKey, 'failure', detail, usage);
    throw error;
  }
}
