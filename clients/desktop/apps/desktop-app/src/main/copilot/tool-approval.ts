import {
  copilotNativeOperations,
  isCopilotShellControl,
  type CopilotNativeOperation,
} from '@canopy/copilot-recipient/tool-input';
import type { CopilotPreToolInput } from '@canopy/copilot-recipient/session-policy';
import type {
  ApprovalOutcome,
  ApprovalSessionHandle,
} from '../approvals/approval-service';
import {
  approvalCheckForClaudeTool,
  guardMappedReadPath,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { withBotModeCheck } from '@canopy/desktop-shared/node/approvals/bot-mode-call';

const ALLOW = (): Promise<ApprovalOutcome> =>
  Promise.resolve({ decision: 'allow' });

/**
 * The raw path argument behind operation `index`, read the way
 * `copilotNativeOperations` reads it: `view` targets `path`, and
 * `grep`/`glob` map one operation per `paths` entry or search the cwd. A key
 * the mapper ignores for that tool yields a non-string, so the read prompts
 * rather than being judged by an argument the check does not cover.
 */
function copilotRawPaths(
  toolName: string,
  args: unknown,
  index: number,
): unknown[] {
  if (typeof args !== 'object' || args === null) return [];
  const path: unknown = Reflect.get(args, 'path');
  const paths: unknown = Reflect.get(args, 'paths');
  if (toolName === 'view') return paths === undefined ? [path] : [null];
  if (paths !== undefined)
    return [
      path === undefined ? (Array.isArray(paths) ? paths[index] : paths) : null,
    ];
  return path === undefined ? [] : [null];
}

interface CopilotNativeToolContext {
  cwd: string;
  approval: ApprovalSessionHandle;
  planMode: boolean;
  signal: AbortSignal;
  toolUseId: string;
}

export async function authorizeCopilotNativeTool(
  input: CopilotPreToolInput,
  context: CopilotNativeToolContext,
): Promise<ApprovalOutcome> {
  if (context.signal.aborted) return { decision: 'deny' };
  // Calls allowed before mapping still pass the Bot mode gate under a fixed
  // Claude name (CAN-10173 R10): stopping a shell changes local state.
  if (input.toolName === 'ask_user')
    return withBotModeCheck(
      context.approval,
      [{ tool: 'AskUserQuestion', input: input.toolArgs }],
      ALLOW,
    );
  if (isCopilotShellControl(input.toolName, input.toolArgs))
    return withBotModeCheck(
      context.approval,
      [
        {
          tool: input.toolName.startsWith('stop_') ? 'KillShell' : 'BashOutput',
          input: input.toolArgs,
        },
      ],
      ALLOW,
    );
  const operations = copilotNativeOperations(
    input.toolName,
    input.toolArgs,
    context.cwd,
  );
  if (!operations?.length)
    return { decision: 'deny', message: 'This Copilot tool is not supported.' };
  // Every op of the call passes the Bot mode gate before plan mode and any
  // card, and again after an allow (CAN-10173 R9).
  return withBotModeCheck(context.approval, operations, () =>
    authorizeCopilotOperations(input, operations, context),
  );
}

async function authorizeCopilotOperations(
  input: CopilotPreToolInput,
  operations: readonly CopilotNativeOperation[],
  context: CopilotNativeToolContext,
): Promise<ApprovalOutcome> {
  for (const [index, operation] of operations.entries()) {
    if (context.planMode && operation.mutates)
      return { decision: 'deny', message: 'Plan mode allows read-only tools.' };
    // The mapper already resolved the native path, so judge the raw one.
    const normalized = guardMappedReadPath(
      approvalCheckForClaudeTool(operation.tool, operation.input, context.cwd),
      copilotRawPaths(input.toolName, input.toolArgs, index),
    );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    for (const requirement of [
      normalized,
      ...(normalized.additionalRequirements ?? []),
    ]) {
      if (context.signal.aborted) return { decision: 'deny' };
      const outcome = await context.approval.check(requirement.check, {
        title: `Copilot wants to use ${operation.tool}`,
        details: requirement.details,
        suggestedTarget: requirement.suggestedTarget,
        toolUseId: context.toolUseId,
      });
      if (context.signal.aborted) return { decision: 'deny' };
      if (outcome.decision !== 'allow' || outcome.stopTurn) return outcome;
    }
  }
  return { decision: 'allow' };
}
