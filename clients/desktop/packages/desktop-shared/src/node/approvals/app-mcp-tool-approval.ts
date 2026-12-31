import { isWatchDelegatesCompatibilityName } from '@canopy/core-runtime/node/chat/delegation/watch-delegates-tombstone';
import { APP_ADVISOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  cursorCanopyMcpServerNames,
  isReadOnlyCursorAppTool,
  resolveCursorAppAdvisorToolKey,
  resolveCursorCanopyToolKey,
  resolveCursorPipelineEditorToolKey,
  type CursorCanopyServerMode,
  type CursorCanopyToolSurface,
  type CursorMcpToolCall,
} from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import { PIPELINE_EDITOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import type {
  ProviderApprovalOutcome,
  ProviderApprovalSessionHandle,
} from '@canopy/core-runtime/node/agent/providers/shared';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  isLedgerInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { withBotModeCheck } from './bot-mode-call';

type ApprovalOutcome = ProviderApprovalOutcome;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function authorizeCursorMcpTool(
  call: Pick<CursorMcpToolCall, 'server' | 'tool' | 'args'>,
  context: CursorMcpToolContext,
): Promise<ApprovalOutcome> {
  if (context.signal.aborted) return { decision: 'deny' };
  return withBotModeCheck(
    context.approval,
    [{ tool: cursorMcpBotModeToolName(call, context.mode), input: call.args }],
    () => authorizeCursorMcpToolPolicy(call, context),
  );
}

function cursorMcpBotModeToolName(
  call: Pick<CursorMcpToolCall, 'server' | 'tool'>,
  mode: CursorCanopyServerMode | undefined,
): string {
  if (mode === 'app-advisor') {
    const key = resolveCursorAppAdvisorToolKey(call);
    if (key === 'ask_user_question')
      return CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question.claudeToolName;
    if (key !== null) return APP_ADVISOR_TOOL_REGISTRY[key].claudeToolName;
  }
  return `mcp__${call.server}__${call.tool}`;
}

interface CursorMcpToolContext {
  approval: Pick<ProviderApprovalSessionHandle, 'check' | 'botModeToolRefusal'>;
  toolCallId: string;
  cwd: string;
  planMode?: boolean;
  mode?: CursorCanopyServerMode;
  providerLabel?: 'Cursor' | 'Copilot' | 'OpenCode' | 'Antigravity';
  toolSurface?: CursorCanopyToolSurface;
  managedToolNames?: readonly string[];
  signal: AbortSignal;
}

async function authorizeCursorMcpToolPolicy(
  call: Pick<CursorMcpToolCall, 'server' | 'tool' | 'args'>,
  context: CursorMcpToolContext,
): Promise<ApprovalOutcome> {
  if (context.signal.aborted) return { decision: 'deny' };
  const mode = context.mode ?? 'default';
  const providerLabel = context.providerLabel ?? 'Cursor';
  const names = cursorCanopyMcpServerNames(mode);
  if (
    mode === 'default' &&
    call.server === names.main &&
    isWatchDelegatesCompatibilityName(call.tool, 'cursor')
  )
    return { decision: 'allow' };
  const args = isRecord(call.args) ? call.args : {};
  let requirements: ReturnType<typeof approvalCheckForClaudeTool>[];
  if (
    mode === 'default' &&
    call.server === names.main &&
    context.managedToolNames?.includes(call.tool)
  ) {
    const readOnly = [
      'GetDelegateOutput',
      'InspectDelegate',
      'ListDelegates',
    ].includes(call.tool);
    if (context.planMode && !readOnly) return { decision: 'deny' };
    const normalized = approvalCheckForClaudeTool(
      `mcp__${names.main}__${call.tool}`,
      args,
      context.cwd,
    );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    requirements = [normalized, ...(normalized.additionalRequirements ?? [])];
  } else if (
    mode === 'app-advisor' &&
    (call.server === names.main || call.server === names.ui)
  ) {
    const key = resolveCursorAppAdvisorToolKey(call);
    if (!key)
      return {
        decision: 'deny',
        message: `This tool is not available to ${providerLabel} chats.`,
      };
    if (key === 'watch_command') return { decision: 'allow' };
    const normalized = approvalCheckForClaudeTool(
      key === 'ask_user_question'
        ? CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question.claudeToolName
        : APP_ADVISOR_TOOL_REGISTRY[key].claudeToolName,
      args,
      context.cwd,
    );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    requirements = [normalized, ...(normalized.additionalRequirements ?? [])];
  } else if (
    mode === 'pipeline-editor' &&
    (call.server === names.main || call.server === names.ui)
  ) {
    const key = resolveCursorPipelineEditorToolKey(call);
    if (!key) return { decision: 'deny' };
    if (
      context.planMode &&
      ![
        'ask_user_question',
        'pipeline_list',
        'pipeline_get_current',
        'pipeline_get_action_definition',
        'automation_list',
        'automation_get',
      ].includes(key)
    )
      return { decision: 'deny' };
    const normalized = approvalCheckForClaudeTool(
      PIPELINE_EDITOR_TOOL_REGISTRY[key].claudeToolName,
      args,
      context.cwd,
    );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    requirements = [normalized, ...(normalized.additionalRequirements ?? [])];
  } else if (call.server === names.main || call.server === names.ui) {
    const key = resolveCursorCanopyToolKey(
      call,
      context.toolSurface ?? 'cursor-acp',
    );
    if (!key)
      return {
        decision: 'deny',
        message: `This tool is not available to ${providerLabel} chats.`,
      };
    if (key === 'request_secrets')
      return call.server === names.ui
        ? { decision: 'allow' }
        : { decision: 'deny' };
    if (key === 'run_with_secrets')
      return call.server === names.main && !context.planMode
        ? { decision: 'allow' }
        : { decision: 'deny' };
    if (
      context.planMode === true &&
      !isReadOnlyCursorAppTool(key) &&
      !isLedgerInjectedToolKey(key)
    )
      return {
        decision: 'deny',
        message: `Read-only plan mode: ${call.tool} is not available.`,
      };
    if (key === 'watch_command' && typeof args.command !== 'string')
      return { decision: 'deny', message: 'WatchCommand needs a command.' };
    const normalized = approvalCheckForClaudeTool(
      CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName,
      args,
      context.cwd,
    );
    if (normalized.failClosedReason)
      return { decision: 'deny', message: normalized.failClosedReason };
    requirements = [normalized, ...(normalized.additionalRequirements ?? [])];
  } else {
    if (context.planMode === true)
      return {
        decision: 'deny',
        message: `Read-only plan mode: ${call.tool} is not available.`,
      };
    const target = {
      kind: 'mcp',
      server: call.server,
      tool: call.tool,
    } as const;
    requirements = [
      { check: target, details: target, suggestedTarget: target },
    ];
  }
  for (const requirement of requirements) {
    if (context.signal.aborted) return { decision: 'deny' };
    const description =
      requirement.check.kind === 'command' &&
      typeof args.maxAttempts === 'number' &&
      typeof args.intervalSeconds === 'number'
        ? `Repeated command in \`${context.cwd}\`: up to ${String(args.maxAttempts)} ${args.maxAttempts === 1 ? 'attempt' : 'attempts'}, ${String(args.intervalSeconds)} seconds between attempts, 60-second timeout each.`
        : undefined;
    const outcome = await context.approval.check(requirement.check, {
      title: `${providerLabel} wants to use ${call.tool}`,
      ...(description ? { description } : {}),
      details: requirement.details,
      suggestedTarget: requirement.suggestedTarget,
      toolUseId: context.toolCallId,
    });
    if (context.signal.aborted) return { decision: 'deny' };
    if (outcome.decision !== 'allow' || outcome.stopTurn) return outcome;
  }
  return { decision: 'allow' };
}
