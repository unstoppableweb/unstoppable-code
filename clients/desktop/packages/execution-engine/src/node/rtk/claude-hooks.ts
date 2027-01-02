import type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import {
  mayHoldClaudeRules,
  type ClaudeRuleList,
} from '../claude/claude-settings';
import { runRtkRewrite, type RtkRewriteOptions } from './rewrite';

export interface RtkClaudeHookRewrite {
  toolUseId: string | undefined;
  original: Record<string, unknown>;
  rewritten: Record<string, unknown>;
}

export interface RtkClaudeHookOptions extends RtkRewriteOptions {
  cwd?: string;
  answersAskRules?: boolean;
  isEnabled?: () => boolean;
  onRewrite?: (rewrite: RtkClaudeHookRewrite) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getToolInput(input: unknown): unknown {
  if (!isRecord(input)) {
    return undefined;
  }

  return input['tool_input'];
}

function namesAgentSecrets(text: string): boolean {
  return text
    .replace(/['"\\]/g, '')
    .toLowerCase()
    .includes('agent-secrets');
}

async function mustRunAsWritten(
  command: string,
  cwds: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  lists: readonly ClaudeRuleList[],
): Promise<boolean> {
  return (
    [command, ...cwds].some(namesAgentSecrets) ||
    (await mayHoldClaudeRules({ cwds, env, lists }))
  );
}

export function buildRtkClaudeHooks(
  options: RtkClaudeHookOptions,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    PreToolUse: [
      {
        matcher: 'Bash',
        hooks: [
          async (
            input: HookInput,
            toolUseId: string | undefined,
            hookOptions: {
              signal: AbortSignal;
            },
          ): Promise<HookJSONOutput> => {
            if (options.isEnabled?.() === false) {
              return { continue: true };
            }

            const originalToolInput = getToolInput(input);
            if (!isRecord(originalToolInput)) {
              return { continue: true };
            }

            const command = originalToolInput.command;
            if (typeof command !== 'string' || command.trim().length === 0) {
              return { continue: true };
            }

            const cwds = [options.cwd, input.cwd].filter(
              (cwd): cwd is string => typeof cwd === 'string' && cwd !== '',
            );
            if (
              await mustRunAsWritten(
                command,
                Array.from(new Set(cwds)),
                options.env ?? process.env,
                options.answersAskRules ? ['deny'] : ['deny', 'ask'],
              )
            ) {
              return { continue: true };
            }

            const rewrittenCommand = await runRtkRewrite(
              command,
              options,
              hookOptions.signal,
            );
            if (!rewrittenCommand) {
              return { continue: true };
            }

            const updatedInput: Record<string, unknown> = {
              ...originalToolInput,
              command: rewrittenCommand,
            };
            options.onRewrite?.({
              toolUseId:
                toolUseId ??
                (input.hook_event_name === 'PreToolUse'
                  ? input.tool_use_id
                  : undefined),
              original: originalToolInput,
              rewritten: updatedInput,
            });
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                updatedInput,
              },
            };
          },
        ],
      },
    ],
  };
}
