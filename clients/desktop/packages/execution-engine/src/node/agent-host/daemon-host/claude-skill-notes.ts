import type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  Options as QueryOptions,
} from '@anthropic-ai/claude-agent-sdk';
import {
  claudeShellCommandsOf,
  type ClaudeNamedSkillPlaces,
  findClaudeSkillFiles,
  readClaudeSkillFile,
} from './claude-skill-shell';

const HOOK_TIMEOUT_S = 10;
const MAX_COMMANDS = 8;
const MAX_COMMAND_LENGTH = 500;

export const CLAUDE_SKILL_COMMAND_UNKNOWN =
  'If the text of this skill or command says "[shell command execution disabled by policy]", its shell command has not run. If you need this output, read the command in the file that the skill or command came from, and run it with the shell tool. The normal approval applies.';

export function claudeSkillCommandsNote(commands: readonly string[]): string {
  const listed = commands.map((command) => `  ${command}`).join('\n');
  return `The shell commands of this skill or command have not run, so its text says "[shell command execution disabled by policy]" in place of their output:\n${listed}\nIf you need this output, run them with the shell tool. The normal approval applies. Fill in a placeholder such as $ARGUMENTS yourself, as quoted plain text.`;
}

interface SkillNote {
  readonly text: string;
  readonly ownAgent: boolean | undefined;
  readonly hasCommands?: true;
}

export interface ClaudeSkillNoteOptions {
  readonly places: () => ClaudeNamedSkillPlaces;
  readonly hide: (text: string) => unknown;
  readonly onCommandsLeftOut?: ((skill: string) => void) | undefined;
}

const UNKNOWN: SkillNote = {
  text: CLAUDE_SKILL_COMMAND_UNKNOWN,
  ownAgent: undefined,
};

async function noteOn(
  name: string,
  { places, hide }: ClaudeSkillNoteOptions,
): Promise<SkillNote | undefined> {
  try {
    const [file, ...others] = await findClaudeSkillFiles(name, places());
    if (file === undefined || others.length > 0) return UNKNOWN;
    const skill = await readClaudeSkillFile(file);
    if (skill === undefined) return UNKNOWN;
    const commands = claudeShellCommandsOf(skill.text);
    if (commands === undefined) return undefined;
    const { ownAgent } = skill;
    if (
      commands.length === 0 ||
      commands.length > MAX_COMMANDS ||
      commands.some((command) => command.length > MAX_COMMAND_LENGTH)
    )
      return { ...UNKNOWN, ownAgent, hasCommands: true };
    const text = hide(claudeSkillCommandsNote(commands));
    return typeof text === 'string'
      ? { text, ownAgent, hasCommands: true }
      : { ...UNKNOWN, ownAgent, hasCommands: true };
  } catch {
    return UNKNOWN;
  }
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

function told(
  hookEventName: 'PostToolUse' | 'UserPromptExpansion' | 'SubagentStart',
  additionalContext: string | undefined,
): HookJSONOutput {
  return additionalContext === undefined
    ? {}
    : { hookSpecificOutput: { hookEventName, additionalContext } };
}

export function withClaudeSkillNotes(
  options: QueryOptions,
  notes: ClaudeSkillNoteOptions,
): QueryOptions {
  if (field(options.settings, 'disableSkillShellExecution') !== true)
    return options;
  const called = new Map<string, SkillNote>();
  const onEvent = async (input: HookInput): Promise<HookJSONOutput> => {
    switch (input.hook_event_name) {
      case 'PreToolUse': {
        const name = field(input.tool_input, 'skill');
        const note =
          typeof name === 'string' ? await noteOn(name, notes) : undefined;
        if (note) called.set(input.tool_use_id, note);
        if (note?.hasCommands && typeof name === 'string')
          notes.onCommandsLeftOut?.(name);
        return {};
      }
      case 'SubagentStart': {
        const texts = [...called.values()]
          .filter(({ ownAgent }) => ownAgent !== false)
          .map(({ text }) => text);
        return told(
          'SubagentStart',
          texts.length > 0 ? [...new Set(texts)].join('\n\n') : undefined,
        );
      }
      case 'PostToolUse': {
        const note = called.get(input.tool_use_id);
        called.delete(input.tool_use_id);
        const ranInOwnAgent = field(input.tool_response, 'status') === 'forked';
        return told('PostToolUse', ranInOwnAgent ? undefined : note?.text);
      }
      case 'PostToolUseFailure':
        called.delete(input.tool_use_id);
        return {};
      case 'UserPromptSubmit':
        called.clear();
        return {};
      case 'UserPromptExpansion': {
        if (input.expansion_type !== 'slash_command') return {};
        const note = await noteOn(input.command_name, notes);
        if (note?.hasCommands) notes.onCommandsLeftOut?.(input.command_name);
        return told('UserPromptExpansion', note?.text);
      }
      default:
        return {};
    }
  };
  const matcher = (tool?: string): HookCallbackMatcher => ({
    ...(tool !== undefined && { matcher: tool }),
    hooks: [onEvent],
    timeout: HOOK_TIMEOUT_S,
  });
  const { hooks = {} } = options;
  const added: Partial<Record<HookEvent, HookCallbackMatcher>> = {
    PreToolUse: matcher('Skill'),
    PostToolUse: matcher('Skill'),
    PostToolUseFailure: matcher('Skill'),
    SubagentStart: matcher(),
    UserPromptExpansion: matcher(),
    UserPromptSubmit: matcher(),
  };
  return {
    ...options,
    hooks: {
      ...hooks,
      ...Object.fromEntries(
        Object.entries(added).map(([event, each]) => [
          event,
          [...(hooks[event as HookEvent] ?? []), each],
        ]),
      ),
    },
  };
}
