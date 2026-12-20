import { randomUUID } from 'node:crypto';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { isRecord } from '../lib/type-guards';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
  type ObservedHelperUsage,
} from '../lib/helper-observed-task';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import { runPortableHelper } from '../lib/daemon-helper-request-route';

/*
 * CAN-9910: the automation editor's If command generator. Like the cron
 * generator, `automation_if_command_generation` is in `HELPER_DAEMON_KINDS`:
 * core-daemon runs the model call from one plain-data
 * `worker.agent.helper.request`, and main checks the answer. The shell
 * guidance names this computer's platform, which is also the daemon's. On a
 * route whose loopback env stays in main the shared route runs it in main.
 * Main keeps the observed task with its route and usage, but no transcript.
 */

export interface GenerateIfCommandInput {
  description: string;
  currentCommand?: string;
  model: string;
  thinkingLevel: StandardThinkingLevel;
}

export interface GenerateIfCommandResult {
  command: string;
}

/** How long one generation may take on the helper host. */
const IF_COMMAND_GENERATION_TIMEOUT_MS = 180_000;

const IF_COMMAND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: {
      type: 'string',
      description:
        'A shell script. Exit 0 to run the action; non-zero to skip it. Anything written to stdout is injected into the action prompt.',
    },
  },
  required: ['command'],
} as const;

function shellEnvironmentPrompt(): string {
  if (process.platform === 'win32') {
    return [
      'The command runs on Windows using the same shell Automations use: PowerShell 7 (pwsh.exe) when available, Windows PowerShell otherwise, and cmd.exe as a final fallback.',
      'Prefer a readable multi-line PowerShell script on Windows unless the user explicitly asks for cmd/batch syntax.',
      'Use brief PowerShell comments with # to help label non-trivial steps. Place comments on their own lines above the relevant step.',
      'Avoid POSIX-only syntax such as test, grep, sed, awk, &&/|| shell chains, command substitution, and single-quoted bash strings unless the user explicitly requests a bash-compatible command.',
    ].join(' ');
  }

  return [
    'The command runs on macOS/Linux in a POSIX-style login shell (bash -lic on macOS) with the user PATH.',
    'Prefer a readable multi-line POSIX-compatible shell script unless the user explicitly asks for a one-liner or a platform-specific command.',
    'Use brief shell comments with # to help label non-trivial steps. Place comments on their own lines above the relevant step.',
  ].join(' ');
}

function systemPrompt(): string {
  const idempotencyKeyName = brandEnvName('IDEMPOTENCY_KEY');
  const idempotencyScopeName = brandEnvName('IDEMPOTENCY_SCOPE');
  return [
    'You convert natural-language descriptions into a shell script used as a pre-action gate for a scheduled automation.',
    'Return only JSON that matches the provided schema.',
    shellEnvironmentPrompt(),
    'Common CLI tools such as git, gh, curl, jq, and rg may be available, but do not assume the current working directory is a git checkout unless the command changes directories explicitly.',
    'Exit-code contract: exit 0 means RUN the action; any non-zero exit means SKIP the action this run.',
    'Whatever the command writes to stdout is captured and injected into the action prompt, so echo only the value the prompt should receive, except for the idempotency control lines below.',
    `Idempotency contract: when the command identifies a stable source/entity that should not be processed more than once, write ${idempotencyKeyName}=<stable-id> on its own stdout line. Use this for concrete entities such as PR URLs, issue ids, deployment ids, feed item ids, webhook/event ids, or similar durable records. The key line is stripped from the prompt-injected output.`,
    `Idempotency scope: write ${idempotencyScopeName}=global on its own stdout line only when the same source/entity should be deduped across all automations. Write ${idempotencyScopeName}=self or omit the scope for the default behavior, which dedupes only this automation. Scope values are case-insensitive. Invalid or empty scope values are ignored.`,
    'Prefer human-readable multi-line script output. Keep formatting simple and avoid dense chained expressions when separate lines make the logic clearer.',
    'Keep the script side-effect-free and fast. Do not require interactive input.',
    'If the description is ambiguous, choose the most conventional interpretation.',
  ].join('\n');
}

function userPrompt(description: string, currentCommand?: string): string {
  const currentValue = currentCommand?.trim();
  const prompt = [
    'Create one shell script for this gate.',
    '',
    'Current If Command value:',
    currentValue && currentValue.length > 0 ? currentValue : '(empty)',
    '',
    'This is the current value in the command field. The user may want to iterate on it or start over depending on their request.',
    '',
    'Gate description:',
    description,
  ];
  return prompt.join('\n');
}

function isIfCommandResult(value: unknown): value is GenerateIfCommandResult {
  return isRecord(value) && typeof value.command === 'string';
}

export async function generateAutomationIfCommand(
  input: GenerateIfCommandInput,
): Promise<GenerateIfCommandResult> {
  const description = input.description.trim();
  if (!description) {
    throw new Error('If Command description is required.');
  }

  const taskKey = `helper:automation-if-command:${randomUUID()}`;
  startObservedHelperTask({
    taskKey,
    eventType: 'automation_if_command_generation',
    label: 'If Command Generation',
    model: input.model,
  });

  let usage: ObservedHelperUsage | undefined;
  try {
    const result = await runPortableHelper(
      {
        kind: 'automation_if_command_generation',
        label: 'If Command Generation',
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        systemPrompt: systemPrompt(),
        userMessage: userPrompt(description, input.currentCommand),
        schema: IF_COMMAND_SCHEMA,
        maxTurns: 1,
        timeoutMs: IF_COMMAND_GENERATION_TIMEOUT_MS,
        localMemoryEnabled: await readLocalMemoryEnabledPreference(),
        routing: { onDeviceOnly: false },
      },
      isIfCommandResult,
      new AbortController().signal,
      {
        taskKey,
        onUsage: (reported): void => {
          usage = reported;
        },
      },
    );
    if (!result) {
      throw new Error('If Command generator did not return a command.');
    }

    const command = result.command.trim();
    if (!command) {
      throw new Error('If Command generator returned an empty command.');
    }

    finalizeObservedHelperTask(taskKey, 'success', undefined, usage);
    return { command };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    finalizeObservedHelperTask(taskKey, 'failure', detail, usage);
    throw error;
  }
}
