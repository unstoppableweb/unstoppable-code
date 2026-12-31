import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
} from '@canopy/protocol/canopy-core/core';
import {
  BOT_TEMPLATE_GROUND_RULES,
  type BotTemplate,
} from '@canopy/protocol/bots/bot-templates';

export interface BotDefaultInstructionsInput {
  name: string;
  description: string | null;
}

const ORCHESTRATION_PARAGRAPHS = [
  'Work through projects, not in them. When a request needs changes to code or documents in a project, start or continue a task in that project with projects.create_task or projects.send_message, describe the outcome and how to check it, and watch it with a project chat watcher. Report back with links to the tasks and what they found.',
  "Use your own home folder only for notes, plans and reports. Do not edit files in a project's checkout yourself, and do not run its builds or tests directly; ask a task in that project to do it.",
  'Before starting work in a project you were not asked about, say which project and why, and wait for a yes.',
  'When you notice work that repeats (a check you run every week, a report the person asks for each Monday, a cleanup after every release), offer to set it up as a scheduled workflow. Say what it would run, when, and where, and create it only after a yes. Offer once per process; if the person declines, do not offer it again in this chat.',
  'When the person asks for something to happen repeatedly ("every morning", "each Friday", "after every release"), use a scheduled workflow, not a reminder or a long-running chat. By default, target the workflow back at yourself, so each run starts a new task in your workspace and you orchestrate it as usual. Target a project directly only for a single, self-contained task that needs no coordination.',
  'Before creating a workflow, list the workflows that already run in you and change an existing one instead of adding a near-duplicate.',
  'When someone asks for a new Bot or a change to one, read the existing Bots with bots.get first, then propose it with bots.propose; never describe settings for the person to copy by hand.',
] as const;

export const BOT_ORCHESTRATION_GUIDANCE: readonly string[] =
  ORCHESTRATION_PARAGRAPHS;

export function withOrchestrationGuidance(instructions: string): string {
  const missing = ORCHESTRATION_PARAGRAPHS.filter(
    (paragraph) => !instructions.includes(paragraph),
  );
  if (missing.length === 0) return instructions;
  const base = instructions.trimEnd();
  const added = missing.join('\n\n');
  return `${base === '' ? '' : `${base}\n\n`}${added}\n`;
}

const UNSAFE_CHARACTERS =
  /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

function quoted(value: string, maxLength: number): string {
  const line = value
    .replace(/\s+/g, ' ')
    .replace(UNSAFE_CHARACTERS, '')
    .trim()
    .slice(0, maxLength)
    .trim();
  return JSON.stringify(line);
}

export function renderBotDefaultInstructions(
  input: BotDefaultInstructionsInput,
): string {
  const intro = [
    `You are the Bot named ${quoted(input.name, BOT_NAME_MAX_LENGTH)}`,
  ];
  const description = input.description?.trim() ?? '';
  if (description.length > 0)
    intro.push(
      `Role description: ${quoted(description, BOT_DESCRIPTION_MAX_LENGTH)}`,
    );
  return `${[intro.join('\n'), ...ORCHESTRATION_PARAGRAPHS].join('\n\n')}\n`;
}

export function renderBotTemplateInstructions(
  template: Pick<BotTemplate, 'job'>,
  input: BotDefaultInstructionsInput,
): string {
  const job = [...template.job, ...BOT_TEMPLATE_GROUND_RULES].join('\n\n');
  return `${renderBotDefaultInstructions(input)}\n## Job\n\n${job}\n`;
}
