import { openCodeNativeOperations } from '@canopy/desktop-shared/node/opencode/tool-input';
import type { CopilotNativeOperation } from '../copilot/tool-input';
import { withBotModeCheck } from '../approvals/bot-mode-call';
import type { OpenCodeToolInput } from '@canopy/desktop-shared/node/opencode/runtime';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '../../types';
import {
  approvalCheckForClaudeTool,
  guardMappedReadPath,
} from '../approvals/tool-checks';

export interface OpenCodeApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
}

export interface OpenCodeApprovalPort {
  check(
    check: ApprovalCheck,
    display: {
      title: string;
      details: ApprovalRequestDetails;
      suggestedTarget?: ApprovalRuleTarget;
      toolUseId?: string;
    },
  ): Promise<OpenCodeApprovalOutcome>;
  botModeToolRefusal(
    tool: string,
    input: unknown,
  ): Promise<string | null> | null;
}

function openCodeRawPaths(
  toolName: string,
  args: Record<string, unknown>,
): unknown[] {
  if (toolName === 'patch' || toolName === 'apply_patch') return [];
  const { path, filePath } = args;
  if (toolName === 'read' || toolName === 'write' || toolName === 'edit') {
    if (path !== undefined && filePath !== undefined && path !== filePath)
      return [path, null];
    return [path ?? filePath];
  }
  if (filePath !== undefined) return [path, null];
  return path === undefined ? [] : [path];
}

interface OpenCodeNativeToolContext {
  cwd: string;
  approval: OpenCodeApprovalPort;
  planMode: boolean;
  signal: AbortSignal;
  toolUseId: string;
}

export async function authorizeOpenCodeNativeTool(
  input: OpenCodeToolInput,
  context: OpenCodeNativeToolContext,
): Promise<OpenCodeApprovalOutcome> {
  if (context.signal.aborted) return { decision: 'deny' };
  if (input.toolName === 'todowrite' || input.toolName === 'todoread')
    return withBotModeCheck(
      context.approval,
      [{ tool: 'TodoWrite', input: input.toolArgs }],
      () => Promise.resolve({ decision: 'allow' }),
    );
  const operations = openCodeNativeOperations(
    input.toolName,
    input.toolArgs,
    context.cwd,
  );
  if (!operations?.length)
    return {
      decision: 'deny',
      message:
        'This OpenCode tool is not supported. Use the supplied app tools.',
    };
  return withBotModeCheck(context.approval, operations, () =>
    authorizeOpenCodeOperations(input, operations, context),
  );
}

async function authorizeOpenCodeOperations(
  input: OpenCodeToolInput,
  operations: readonly CopilotNativeOperation[],
  context: OpenCodeNativeToolContext,
): Promise<OpenCodeApprovalOutcome> {
  for (const operation of operations) {
    if (context.planMode && operation.mutates)
      return { decision: 'deny', message: 'Plan mode allows read-only tools.' };
    const operationCwd =
      operation.tool === 'Bash' && typeof operation.input.cwd === 'string'
        ? operation.input.cwd
        : context.cwd;
    const normalized: ReturnType<typeof approvalCheckForClaudeTool> =
      operation.tool === 'WebSearch'
        ? {
            check: { kind: 'network', host: '*', isGrant: true },
            details: {
              kind: 'network',
              host: '*',
              reason: 'OpenCode web search chooses its own domains.',
            },
            suggestedTarget: { kind: 'network', host: '*' },
          }
        : guardMappedReadPath(
            approvalCheckForClaudeTool(
              operation.tool,
              operation.input,
              operationCwd,
            ),
            openCodeRawPaths(input.toolName, input.toolArgs),
          );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    for (const requirement of [
      normalized,
      ...(normalized.additionalRequirements ?? []),
    ]) {
      if (context.signal.aborted) return { decision: 'deny' };
      const outcome = await context.approval.check(requirement.check, {
        title: `OpenCode wants to use ${operation.tool}`,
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
