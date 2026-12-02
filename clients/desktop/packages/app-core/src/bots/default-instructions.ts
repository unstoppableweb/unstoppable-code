/**
 * The default orchestration instructions of a new custom Bot (BOTS-05).
 *
 * Written into the Bot's `AGENTS.md` once, when its home is first scaffolded
 * (on creation, or on the first read or turn of a Bot created before this
 * template). The scaffold only writes when neither `AGENTS.md` nor
 * `CLAUDE.md` exists, so instructions a person already wrote are never
 * replaced, and later template changes never rewrite saved instructions. The
 * default Bot keeps the Orchestrator's own instructions.
 *
 * Pins are not copied here: the identity block lists the current pins every
 * turn and says that current pins, name and role win over these saved lines.
 */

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

/**
 * The orchestration paragraphs of the template, without the intro. The
 * default Bot's settings offer to add them to its existing instructions
 * ("Insert orchestration guidance"), which are never rewritten otherwise.
 */
export const BOT_ORCHESTRATION_GUIDANCE: readonly string[] =
  ORCHESTRATION_PARAGRAPHS;

/**
 * `instructions` with every orchestration paragraph it lacks appended, in
 * the template's order, after a blank line. Paragraphs already present are
 * not added again, so inserting twice changes nothing; existing text is kept
 * as it is.
 */
export function withOrchestrationGuidance(instructions: string): string {
  const missing = ORCHESTRATION_PARAGRAPHS.filter(
    (paragraph) => !instructions.includes(paragraph),
  );
  if (missing.length === 0) return instructions;
  const base = instructions.trimEnd();
  const added = missing.join('\n\n');
  return `${base === '' ? '' : `${base}\n\n`}${added}\n`;
}

/** One line of person-authored text: line breaks would start new paragraphs. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The instructions a new custom Bot starts with, as Markdown. */
export function renderBotDefaultInstructions(
  input: BotDefaultInstructionsInput,
): string {
  const name = oneLine(input.name);
  const description =
    input.description === null ? '' : oneLine(input.description);
  const intro = [`You are ${name}.`];
  if (description.length > 0) intro.push(`Role description: ${description}`);
  return `${[intro.join('\n'), ...ORCHESTRATION_PARAGRAPHS].join('\n\n')}\n`;
}
