import { Agent, request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type {
  HookJSONOutput,
  Options,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import {
  brandEnvCandidates,
  getBrandEnv,
} from '@canopy/execution-engine/brand/env';

export const TOOL_APPROVALS_ENV = 'PIPELINE_TOOL_APPROVALS';
export const TOOL_NOT_CHECKED =
  "This tool call couldn't be checked, so it didn't run. Continue without it.";

export const READ_PROJECT_INSTRUCTIONS =
  "The project's instructions were not loaded for this step, so if there is a CLAUDE.md in your working folder, read it first and follow it.";

const HOOK_TIMEOUT_S = 60;
const CHECK_TIMEOUT_MS = 45_000;
const ANSWER_MAX_LENGTH = 64 * 1024;
const ASK_ABOUT_EVERYTHING = { ask: ['*'] };

export interface ToolApprovalCall {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolUseId: string;
  readonly cwd: string;
}

interface ToolApprovals {
  readonly url: string;
  readonly token: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readToolApprovals(
  env: Readonly<Record<string, string | undefined>>,
): ToolApprovals | undefined {
  const raw = getBrandEnv(env, TOOL_APPROVALS_ENV);
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    typeof parsed.url !== 'string' ||
    typeof parsed.token !== 'string'
  )
    throw new Error("This step's tool approvals can't be read.");
  return { url: parsed.url, token: parsed.token };
}

async function denialOf(
  approvals: ToolApprovals,
  call: ToolApprovalCall,
  signal: AbortSignal,
): Promise<string | null> {
  const agent = new Agent();
  try {
    const answer: unknown = JSON.parse(
      await new Promise<string>((resolve, reject) => {
        const sent = request(
          approvals.url,
          {
            method: 'POST',
            agent,
            headers: {
              Authorization: `Bearer ${approvals.token}`,
              'Content-Type': 'application/json',
            },
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(CHECK_TIMEOUT_MS),
            ]),
          },
          (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('error', reject);
            response.on('data', (part: string) => {
              text += part;
              if (text.length > ANSWER_MAX_LENGTH)
                response.destroy(new Error('The answer is too long.'));
            });
            response.on('end', () => {
              if (response.statusCode === 200) resolve(text);
              else reject(new Error('The tool call was not answered.'));
            });
          },
        );
        sent.on('error', reject);
        sent.end(JSON.stringify(call));
      }),
    );
    if (isRecord(answer) && answer.denial === null) return null;
    return isRecord(answer) && typeof answer.denial === 'string'
      ? answer.denial
      : TOOL_NOT_CHECKED;
  } catch {
    return TOOL_NOT_CHECKED;
  } finally {
    agent.destroy();
  }
}

function logDenial(toolName: string, reason: string): void {
  const name = toolName.replace(/[^\w.:-]/g, '?').slice(0, 200);
  process.stderr.write(`Denied ${name}: ${reason}\n`);
}

function withProjectInstructions({
  settingSources,
  systemPrompt,
  tools,
}: Options): Pick<Options, 'systemPrompt'> {
  const readsFiles = !Array.isArray(tools) || tools.includes('Read');
  if (!readsFiles || settingSources?.includes('project') === false) return {};
  const isObject =
    typeof systemPrompt === 'object' && !Array.isArray(systemPrompt);
  if (isObject && systemPrompt.type === 'preset')
    return {
      systemPrompt: {
        ...systemPrompt,
        append: [systemPrompt.append, READ_PROJECT_INSTRUCTIONS]
          .filter(Boolean)
          .join('\n\n'),
      },
    };
  const own = isObject ? systemPrompt.prompt : (systemPrompt ?? []);
  return { systemPrompt: [own, READ_PROJECT_INSTRUCTIONS].flat().join('\n\n') };
}

const decided = (
  permissionDecision: 'ask' | 'deny',
  permissionDecisionReason?: string,
): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision,
    ...(permissionDecisionReason !== undefined && { permissionDecisionReason }),
  },
});

export function withToolApprovals(
  options: Options,
  approvals: ToolApprovals,
): Options {
  const allowed = new Map<string, unknown>();
  const {
    allowDangerouslySkipPermissions: _skip,
    allowedTools: _allowed,
    ...kept
  } = options;
  void _skip;
  void _allowed;
  const settings = typeof kept.settings === 'object' ? kept.settings : {};
  const env = { ...kept.env };
  for (const name of brandEnvCandidates(TOOL_APPROVALS_ENV)) delete env[name];
  env.CLAUDE_CODE_PLUGIN_DIRS = '';
  return {
    ...kept,
    ...withProjectInstructions(kept),
    env,
    permissionMode: kept.permissionMode === 'plan' ? 'plan' : 'default',
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    plugins: [],
    disallowedTools: ['ScheduleWakeup'],
    managedSettings: {
      permissions: {
        ...ASK_ABOUT_EVERYTHING,
        disableBypassPermissionsMode: 'disable',
      },
    },
    settings: {
      ...settings,
      permissions: ASK_ABOUT_EVERYTHING,
      disableSkillShellExecution: true,
    },
    hooks: {
      PreToolUse: [
        {
          onFailure: 'block',
          timeout: HOOK_TIMEOUT_S,
          hooks: [
            async (input, _id, { signal }): Promise<HookJSONOutput> => {
              if (input.hook_event_name !== 'PreToolUse')
                return decided('deny', TOOL_NOT_CHECKED);
              const denial = await denialOf(
                approvals,
                {
                  toolName: input.tool_name,
                  toolInput: input.tool_input,
                  toolUseId: input.tool_use_id,
                  cwd: input.cwd,
                },
                signal,
              );
              if (denial !== null) {
                logDenial(input.tool_name, denial);
                return decided('deny', denial);
              }
              allowed.set(input.tool_use_id, input.tool_input);
              return decided('ask');
            },
          ],
        },
      ],
    },
    canUseTool: (name, input, { toolUseID }): Promise<PermissionResult> => {
      const checked = allowed.get(toolUseID);
      allowed.delete(toolUseID);
      if (checked !== undefined && isDeepStrictEqual(checked, input))
        return Promise.resolve({ behavior: 'allow', updatedInput: input });
      logDenial(name, TOOL_NOT_CHECKED);
      return Promise.resolve({ behavior: 'deny', message: TOOL_NOT_CHECKED });
    },
  };
}
