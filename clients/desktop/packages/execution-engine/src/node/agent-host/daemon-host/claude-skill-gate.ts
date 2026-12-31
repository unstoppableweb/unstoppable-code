import { isDeepStrictEqual } from 'node:util';
import type {
  HookCallbackMatcher,
  HookInput,
  HookJSONOutput,
  Options as QueryOptions,
  PreSkillShellCommandHookInput,
  Settings,
} from '@anthropic-ai/claude-agent-sdk';
import {
  type ClaudeNamedSkillPlaces,
  isClaudeSkillInPlaces,
} from './claude-skill-shell';

export const CLAUDE_SKILL_GATE_CLOSED =
  'The shell commands of skills run only in a turn a person started in Full access. If you need this output, run the command with the shell tool.';

export const CLAUDE_SKILL_GATE_PLACE =
  "This skill isn't in the chat's or the person's own folders, or in one of their plugins, so its shell commands don't run. If you need this output, run the command with the shell tool.";

export const CLAUDE_SKILL_GATE_UNCHECKED =
  "This command couldn't be checked, so it did not run.";

const SHELL_TOOLS = ['Bash', 'PowerShell'];

const TOOLS_THAT_ASK = [
  'Agent',
  'Edit',
  'ExitPlanMode',
  'Glob',
  'Grep',
  'NotebookEdit',
  'Read',
  'Skill',
  'Task',
  'WebFetch',
  'WebSearch',
  'Write',
  'mcp__*',
];

export interface ClaudeSkillGate {
  readonly isOpen: () => boolean;
  readonly places: () => ClaudeNamedSkillPlaces;
  readonly timeoutS: number;
  readonly onClosed?: ((skill: string) => void) | undefined;
}

type Rules = NonNullable<Settings['permissions']>;

const askingAboutAllButShell = (rules: Rules | undefined): Rules => ({
  ...rules,
  ask: [
    ...new Set([
      ...(rules?.ask ?? []).filter((rule) => rule !== '*'),
      ...TOOLS_THAT_ASK,
    ]),
  ],
});

const askAboutEveryCall = (): Promise<HookJSONOutput> =>
  Promise.resolve({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
    },
  });

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

function matches({ matcher }: HookCallbackMatcher, tool: string): boolean {
  return (
    matcher === undefined ||
    matcher === '' ||
    matcher === '*' ||
    new RegExp(`^(?:${matcher})$`).test(tool)
  );
}

const textOr = (value: unknown, otherwise: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value : otherwise;

async function refusalOf(
  input: PreSkillShellCommandHookInput,
  signal: AbortSignal,
  { hooks, canUseTool }: QueryOptions,
  gate: ClaudeSkillGate,
): Promise<string | null> {
  const {
    command_name: skill,
    command_source: source,
    tool_name: toolName,
    tool_use_id: toolUseId,
  } = input;
  const isClosed = (): boolean => signal.aborted || !gate.isOpen();
  if (isClosed()) return CLAUDE_SKILL_GATE_CLOSED;
  if (!SHELL_TOOLS.includes(toolName) || !canUseTool)
    return CLAUDE_SKILL_GATE_UNCHECKED;
  if (!(await isClaudeSkillInPlaces(skill, source, gate.places())))
    return CLAUDE_SKILL_GATE_PLACE;
  const call = { command: input.tool_input.command };
  const asToolCall: HookInput = {
    ...input,
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: call,
    tool_use_id: toolUseId,
  };
  for (const matcher of hooks?.PreToolUse ?? []) {
    if (!matches(matcher, toolName)) continue;
    for (const hook of matcher.hooks) {
      const output = await hook(asToolCall, toolUseId, { signal });
      const specific = field(output, 'hookSpecificOutput');
      if (
        field(output, 'async') !== undefined ||
        field(output, 'continue') === false ||
        field(output, 'decision') === 'block' ||
        ['deny', 'defer'].includes(
          String(field(specific, 'permissionDecision')),
        )
      )
        return textOr(
          field(specific, 'permissionDecisionReason') ??
            field(output, 'reason'),
          CLAUDE_SKILL_GATE_UNCHECKED,
        );
    }
  }
  const decision = await canUseTool(toolName, call, {
    signal,
    toolUseID: toolUseId,
    requestId: toolUseId,
    ...(input.agent_id !== undefined && { agentID: input.agent_id }),
  });
  if (decision?.behavior !== 'allow')
    return textOr(field(decision, 'message'), CLAUDE_SKILL_GATE_UNCHECKED);
  if (
    decision.updatedInput !== undefined &&
    !isDeepStrictEqual(decision.updatedInput, call)
  )
    return CLAUDE_SKILL_GATE_UNCHECKED;
  return isClosed() ? CLAUDE_SKILL_GATE_CLOSED : null;
}

export function withClaudeSkillGate(
  options: QueryOptions,
  gate: ClaudeSkillGate,
): QueryOptions {
  const { settings, managedSettings, hooks } = options;
  if (typeof settings !== 'object' || settings === null || !managedSettings)
    throw new Error("The shell commands of skills can't be checked.");
  const kept = { ...settings };
  delete kept.disableSkillShellExecution;
  const { timeoutS: timeout } = gate;
  return {
    ...options,
    managedSettings: {
      ...managedSettings,
      permissions: askingAboutAllButShell(managedSettings.permissions),
    },
    settings: {
      ...kept,
      permissions: {
        ...askingAboutAllButShell(kept.permissions),
        allow: [...(kept.permissions?.allow ?? []), ...SHELL_TOOLS],
      },
    },
    hooks: {
      ...hooks,
      PreToolUse: [
        ...(hooks?.PreToolUse ?? []),
        { matcher: '*', onFailure: 'block', hooks: [askAboutEveryCall] },
      ],
      PreSkillShellCommand: [
        {
          onFailure: 'block',
          timeout,
          hooks: [
            async (input, _id, { signal }): Promise<HookJSONOutput> => {
              if (input.hook_event_name !== 'PreSkillShellCommand') return {};
              const refusal = await refusalOf(
                input,
                signal,
                options,
                gate,
              ).catch(() => CLAUDE_SKILL_GATE_UNCHECKED);
              if (refusal === CLAUDE_SKILL_GATE_CLOSED)
                gate.onClosed?.(input.command_name);
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreSkillShellCommand',
                  ...(refusal === null
                    ? { permissionDecision: 'allow' }
                    : {
                        permissionDecision: 'deny',
                        permissionDecisionReason: refusal,
                      }),
                },
              };
            },
          ],
        },
      ],
    },
  };
}
