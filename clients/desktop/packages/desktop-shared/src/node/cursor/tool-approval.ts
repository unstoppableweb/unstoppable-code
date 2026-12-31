import { resolve } from 'node:path';
import { APP_ADVISOR_TOOL_ENTRIES } from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  withBotModeCheck,
  type BotModeToolOp,
} from '@canopy/desktop-shared/node/approvals/bot-mode-call';
import {
  readToolPath,
  shellToolCommand,
  writeToolInput,
  cursorReadToolInput,
  cursorFetchUrl,
  cursorWebSearchQuery,
} from '@canopy/desktop-shared/node/cursor/tool-input';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '@canopy/desktop-shared/types';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/claude/claude-approval-adapter';

export interface CursorToolApprovalOutcome {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  readonly stopTurn?: boolean;
}

export interface CursorToolApprovalSession {
  check(
    check: ApprovalCheck,
    display: {
      title: string;
      description?: string;
      details: ApprovalRequestDetails;
      suggestedTarget?: ApprovalRuleTarget;
      toolUseId?: string;
    },
  ): Promise<CursorToolApprovalOutcome>;
  botModeToolRefusal(
    tool: string,
    input: unknown,
    toolUseId?: string,
  ): Promise<string | null> | null;
}

export { authorizeCursorMcpTool } from '@canopy/desktop-shared/node/approvals/app-mcp-tool-approval';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CANOPY_APP_ADVISOR_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  APP_ADVISOR_TOOL_ENTRIES.map((entry) => entry.displayName),
);

export async function authorizeCursorTool(
  payload: unknown,
  context: {
    cwd: string;
    approval: CursorToolApprovalSession;
    planMode: boolean;
    signal: AbortSignal;
  },
): Promise<CursorToolApprovalOutcome> {
  if (
    context.signal.aborted ||
    !isRecord(payload) ||
    payload.hook_event_name !== 'preToolUse' ||
    !isRecord(payload.tool_input) ||
    typeof payload.tool_use_id !== 'string' ||
    payload.tool_use_id.length > 4096
  )
    return { decision: 'deny' };
  const input = payload.tool_input;
  const tool = payload.tool_name;
  if (typeof tool === 'string' && tool.startsWith('MCP:')) {
    const name = tool.slice('MCP:'.length);
    if (CANOPY_APP_ADVISOR_MCP_TOOL_NAMES.has(name))
      return { decision: 'allow' };
    return withBotModeCheck(
      context.approval,
      [{ tool: `mcp__cursor-hook__${name}`, input }],
      () => Promise.resolve({ decision: 'allow' }),
    );
  }
  let normalized: ReturnType<typeof approvalCheckForClaudeTool>;
  let op: BotModeToolOp;
  const read = cursorReadToolInput(tool, input);
  if (read) {
    op = { tool: read.toolName, input: read.input };
    normalized = approvalCheckForClaudeTool(
      read.toolName,
      read.input,
      context.cwd,
    );
  } else if (tool === 'Fetch' || tool === 'WebFetch') {
    const url = cursorFetchUrl(input);
    if (url === undefined)
      return {
        decision: 'deny',
        message: 'Fetch requires an HTTP or HTTPS URL.',
      };
    op = { tool: 'WebFetch', input: { url } };
    normalized = approvalCheckForClaudeTool('WebFetch', { url }, context.cwd);
  } else if (tool === 'WebSearch') {
    if (cursorWebSearchQuery(input) === undefined)
      return {
        decision: 'deny',
        message: 'WebSearch requires a search query.',
      };
    op = { tool: 'WebSearch', input };
    normalized = {
      check: { kind: 'network', host: '*', isGrant: true },
      details: {
        kind: 'network',
        host: '*',
        reason: 'Cursor web search chooses its own domains.',
      },
      suggestedTarget: { kind: 'network', host: '*' },
    };
  } else if (tool === 'Write' || tool === 'Read' || tool === 'Delete') {
    const filePath = readToolPath(input);
    if (filePath === undefined) return { decision: 'deny' };
    if (
      (tool !== 'Read' && context.planMode) ||
      (tool === 'Write' && !writeToolInput(input))
    )
      return { decision: 'deny' };
    op = {
      tool: tool === 'Delete' ? 'Write' : tool,
      input: { file_path: filePath },
    };
    normalized = approvalCheckForClaudeTool(
      tool === 'Delete' ? 'Write' : tool,
      { ...input, file_path: tool === 'Read' ? filePath : resolve(filePath) },
      context.cwd,
    );
  } else if (tool === 'Shell') {
    const command = shellToolCommand(input);
    if (context.planMode || command === undefined) return { decision: 'deny' };
    if (
      input.cwd !== undefined &&
      (typeof input.cwd !== 'string' || input.cwd.includes('\0'))
    )
      return { decision: 'deny' };
    const cwd =
      typeof input.cwd === 'string'
        ? resolve(context.cwd, input.cwd)
        : context.cwd;
    op = { tool: 'Bash', input: { command } };
    normalized = approvalCheckForClaudeTool('Bash', input, cwd);
    normalized.details = { kind: 'command', command, cwd };
  } else {
    return {
      decision: 'deny',
      message: `Cursor tool ${String(tool)} has an unsupported name or invalid input.`,
    };
  }
  if (normalized.failClosedReason)
    return { decision: 'deny', message: normalized.failClosedReason };
  const toolUseId = payload.tool_use_id;
  return withBotModeCheck(context.approval, [op], async () => {
    for (const requirement of [
      normalized,
      ...(normalized.additionalRequirements ?? []),
    ]) {
      if (context.signal.aborted) return { decision: 'deny' };
      const outcome = await context.approval.check(requirement.check, {
        title: `Cursor wants to use ${String(tool)}`,
        details: requirement.details,
        suggestedTarget: requirement.suggestedTarget,
        toolUseId,
      });
      if (context.signal.aborted) return { decision: 'deny' };
      if (outcome.decision !== 'allow' || outcome.stopTurn) return outcome;
    }
    return { decision: 'allow' };
  });
}
