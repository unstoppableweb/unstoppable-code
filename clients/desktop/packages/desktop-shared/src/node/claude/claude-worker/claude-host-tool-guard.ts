import {
  approvalCheckForClaudeTool,
  CLAUDE_PLAN_MODE_READ_ONLY_TOOLS,
} from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '@canopy/desktop-shared/types';

interface ApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
  grantedByModeChange?: true;
}

interface ApprovalSessionHandle {
  check(
    check: ApprovalCheck,
    display: {
      title: string;
      details: ApprovalRequestDetails;
      suggestedTarget?: ApprovalRuleTarget;
      toolUseId?: string;
    },
  ): Promise<ApprovalOutcome>;
  dispose(): void;
}

export interface ClaudeHostPreToolUseOutput {
  continue?: false;
  stopReason?: string;
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow' | 'deny';
    permissionDecisionReason?: string;
  };
}

export interface ClaudeHostToolGuardPolicy {
  readonly planMode: boolean;
  readonly fullAccess: boolean;
  readonly cwd: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, field: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const fieldValue = value[field];
  return typeof fieldValue === 'string' ? fieldValue : undefined;
}

function deny(reason: string): ClaudeHostPreToolUseOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

export async function decideClaudeHostToolUse(
  session: ApprovalSessionHandle | undefined,
  payload: unknown,
  policy: ClaudeHostToolGuardPolicy,
): Promise<ClaudeHostPreToolUseOutput> {
  if (!session || !isRecord(payload)) {
    return deny('Approval session is unavailable.');
  }
  const toolName = stringField(payload, 'tool_name');
  const toolInput = payload.tool_input;
  if (!toolName || !isRecord(toolInput)) {
    return deny('Invalid tool name or input.');
  }
  if (policy.planMode && !CLAUDE_PLAN_MODE_READ_ONLY_TOOLS.has(toolName)) {
    return deny('Plan mode permits read-only tools only.');
  }
  if (policy.fullAccess) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    };
  }
  const approval = approvalCheckForClaudeTool(toolName, toolInput, policy.cwd, {
    toolFolder: stringField(payload, 'cwd'),
  });
  if (approval.failClosedReason) {
    return deny(approval.failClosedReason);
  }
  let outcome: ApprovalOutcome = { decision: 'allow' };
  for (const requirement of [
    approval,
    ...(approval.additionalRequirements ?? []),
  ]) {
    outcome = await session.check(requirement.check, {
      title: `Claude Code wants to use ${requirement.titleTool ?? toolName}`,
      details: requirement.details,
      suggestedTarget: requirement.suggestedTarget,
      toolUseId: stringField(payload, 'tool_use_id'),
    });
    if (outcome.decision !== 'allow') break;
  }
  if (outcome.decision !== 'allow') {
    outcome = {
      decision: 'deny',
      message: outcome.message ?? 'Approval check failed; denied by default.',
      ...(outcome.stopTurn ? { stopTurn: true } : {}),
    };
  }
  return {
    ...(outcome.stopTurn
      ? {
          continue: false,
          stopReason: outcome.message ?? 'Tool use denied and turn stopped.',
        }
      : {}),
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: outcome.decision,
      ...(outcome.message ? { permissionDecisionReason: outcome.message } : {}),
    },
  };
}
