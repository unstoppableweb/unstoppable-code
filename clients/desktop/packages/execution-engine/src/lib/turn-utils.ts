import { isPlanFileWrite } from '@canopy/agent-transcript/lib/plan-tool-input';
import { isHistoricalDelegateWatchToolName } from './canopy-injected-tools';
import type { TurnSummaryCounts } from '@canopy/agent-transcript/transcript-storage';

export { isUsageInitiationSource } from '@canopy/protocol/observability';
export type { TurnSummaryCounts } from '@canopy/agent-transcript/transcript-storage';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type {
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
  TurnOutcomeEvidence,
} from '@canopy/protocol/remote-control/shell';
import {
  classifyTurnStepOutcome,
  findRecoveredTurnFailures,
  turnStepKind,
} from '@canopy/protocol/remote-control/shell';
import {
  getCanonicalAppAdvisorToolKey,
  isAppAdvisorLedgerToolKey,
  isAppAdvisorMemoryToolKey,
  isAppAdvisorToolName,
} from './app-advisor-tools';
import {
  getCanonicalCanopyToolKey,
  isCanopyImmediateTurnRestartToolName,
  isManagedDelegationAppToolKey,
} from './canopy-injected-tools';
import { getCanonicalPipelineEditorToolKey } from './pipeline-editor-tools';
import type {
  TurnToolResult,
  TurnBlock,
  TurnMessage,
  TurnGroup,
  TurnGroupOrMessage,
  TurnOutcomeStep,
} from '@canopy/agent-transcript/turn-messages';
export type {
  TurnToolResult,
  TurnBlock,
  TurnMessage,
  TurnGroup,
  StandaloneTurnMessage,
  TurnGroupOrMessage,
  TurnOutcomeStep,
} from '@canopy/agent-transcript/turn-messages';

const LEGACY_TOOL_NAMESPACE = ['cano', 'py'].join('');
const legacyMcpToolName = (name: string): string =>
  `mcp__${LEGACY_TOOL_NAMESPACE}__${name}`;

function isAppAdvisorWatcherToolName(toolName: string): boolean {
  const key = getCanonicalAppAdvisorToolKey(toolName);
  return (
    key === 'search_watchers' ||
    key === 'watch_command' ||
    key === 'schedule_wakeup' ||
    key === 'setup_watchers' ||
    key === 'watch_github_items'
  );
}

function isAppAdvisorLedgerToolName(toolName: string): boolean {
  const key = getCanonicalAppAdvisorToolKey(toolName);
  return (
    key !== null &&
    (isAppAdvisorLedgerToolKey(key) || isAppAdvisorMemoryToolKey(key))
  );
}

function isPipelineEditorSummaryToolName(toolName: string): boolean {
  const key = getCanonicalPipelineEditorToolKey(toolName);
  return key !== null && key !== 'ask_user_question';
}

function isPlanToolName(name: string | null | undefined): boolean {
  return (
    typeof name === 'string' &&
    (/RespondToComment$/.test(name) ||
      /GetPlanComments$/.test(name) ||
      /GetReviewComments$/.test(name) ||
      /respond_to_comment$/.test(name) ||
      /get_plan_comments$/.test(name) ||
      /get_review_comments$/.test(name))
  );
}

export function isTurnTimerMessage(message: {
  id: string;
  role: TurnMessage['role'];
  blocks: ReadonlyArray<{ type: string }>;
}): boolean {
  if (message.blocks.length !== 1 || message.blocks[0]?.type !== 'turn_timer') {
    return false;
  }

  return (
    message.role === 'system' ||
    (message.role === 'assistant' && message.id.endsWith(':timer'))
  );
}

export const TASK_MGMT_TOOLS = new Set([
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TodoWrite',
]);

function isEmptyThinkingBlock(block: TurnBlock): boolean {
  return block.type === 'thinking' && block.text.trim().length === 0;
}

function isLegacyClaudeTerminalResultBoundary(message: TurnMessage): boolean {
  if (message.role !== 'system' || message.blocks.length !== 1) {
    return false;
  }
  const block = message.blocks[0];
  return (
    block.type === 'text' &&
    block.text.trimStart().startsWith('Claude Code result metadata')
  );
}

function toLegacyClaudeTerminalTimerMessage(message: TurnMessage): TurnMessage {
  return {
    ...message,
    blocks: [{ type: 'turn_timer', completedAt: message.timestamp }],
  };
}

export function isWakeBoundaryMessage(message: {
  blocks: readonly { type: string }[];
}): boolean {
  return message.blocks[0]?.type === 'wake_boundary';
}

export function groupIntoTurns(
  messages: TurnMessage[],
  options: {
    readonly trailingTurnSettled?: boolean;
  } = {},
): TurnGroupOrMessage[] {
  const result: TurnGroupOrMessage[] = [];
  let currentUserMessage: TurnMessage | null = null;
  let currentAssistantMessages: TurnMessage[] = [];
  let trailingOwner: {
    group: TurnGroup;
    index: number;
    folded?: string[];
  } | null = null;

  const flushIncomplete = (reason: 'next_user' | 'end'): void => {
    if (!currentUserMessage) {
      return;
    }

    if (
      (reason === 'next_user' || options.trailingTurnSettled === true) &&
      currentAssistantMessages.length > 0
    ) {
      const completedAt =
        currentAssistantMessages[currentAssistantMessages.length - 1]
          ?.timestamp ?? currentUserMessage.timestamp;
      result.push({
        kind: 'turn-group',
        userMessage: currentUserMessage,
        assistantMessages: currentAssistantMessages,
        timerMessage: {
          id: `${currentUserMessage.id}-implicit-turn-timer`,
          role: 'system',
          timestamp: completedAt,
          blocks: [{ type: 'turn_timer', completedAt }],
        },
        isComplete: true,
      });
      currentUserMessage = null;
      currentAssistantMessages = [];
      return;
    }

    result.push({ kind: 'standalone', message: currentUserMessage });
    for (const assistantMessage of currentAssistantMessages) {
      result.push({ kind: 'standalone', message: assistantMessage });
    }
    currentUserMessage = null;
    currentAssistantMessages = [];
  };

  for (const message of messages) {
    const isTurnTimer = isTurnTimerMessage(message);
    const legacyClaudeTerminalTimerMessage =
      !isTurnTimer && isLegacyClaudeTerminalResultBoundary(message)
        ? toLegacyClaudeTerminalTimerMessage(message)
        : null;
    const turnTimerMessage = isTurnTimer
      ? message
      : legacyClaudeTerminalTimerMessage;
    if (!isTurnTimer) trailingOwner = null;

    if (isUserTurnBoundary(message) || isWakeBoundaryMessage(message)) {
      flushIncomplete('next_user');
      currentUserMessage = message;
      currentAssistantMessages = [];
      continue;
    }

    if (turnTimerMessage && currentUserMessage) {
      const timerBlock = turnTimerMessage.blocks[0];
      const group: TurnGroup = {
        kind: 'turn-group',
        userMessage: currentUserMessage,
        assistantMessages: currentAssistantMessages,
        timerMessage: turnTimerMessage,
        isComplete:
          timerBlock.type === 'turn_timer' && timerBlock.completedAt !== null,
      };
      result.push(group);
      trailingOwner = isTurnTimer ? { group, index: result.length - 1 } : null;
      currentUserMessage = null;
      currentAssistantMessages = [];
      continue;
    }

    if (isTurnTimer) {
      const timerBlock = message.blocks[0];
      const ownerBlock = trailingOwner?.group.timerMessage.blocks[0];
      if (
        trailingOwner !== null &&
        ownerBlock?.type === 'turn_timer' &&
        timerBlock?.type === 'turn_timer' &&
        timerBlock.completedAt !== null &&
        (ownerBlock.completedAt === null ||
          timerBlock.completedAt <= ownerBlock.completedAt)
      ) {
        if (trailingOwner.folded === undefined) {
          const folded: string[] = [];
          result[trailingOwner.index] = {
            ...trailingOwner.group,
            foldedTimerIds: folded,
          };
          trailingOwner.folded = folded;
        }
        trailingOwner.folded.push(message.id);
        continue;
      }
      result.push({ kind: 'standalone', message });
      continue;
    }

    if (legacyClaudeTerminalTimerMessage) {
      continue;
    }

    if (currentUserMessage) {
      currentAssistantMessages.push(message);
    } else {
      result.push({ kind: 'standalone', message });
    }
  }

  flushIncomplete('end');
  return result;
}

export function normalizeCanopyMcpServerDisplayName(
  serverName: string,
): string {
  const legacyPrefixRoot = ['cano', 'py'].join('');
  const prefixes = [
    'appdyn-',
    'appproxy-',
    'appplugin-',
    `${legacyPrefixRoot}dyn-`,
    `${legacyPrefixRoot}proxy-`,
    `${legacyPrefixRoot}plugin-`,
  ];
  for (const prefix of prefixes) {
    if (serverName.startsWith(prefix)) {
      const withoutPrefix = serverName.slice(prefix.length);
      const separatorIndex = withoutPrefix.indexOf('--');
      return separatorIndex > 0
        ? withoutPrefix.slice(0, separatorIndex)
        : withoutPrefix;
    }
  }
  return serverName;
}

export function parseMcpToolName(
  toolName: string,
): { server: string; tool: string } | null {
  if (!toolName.startsWith('mcp__')) {
    return null;
  }
  if (toolName.startsWith(`mcp__${LEGACY_TOOL_NAMESPACE}__`)) {
    return null;
  }

  const parts = toolName.split('__');
  if (parts.length < 3) {
    return null;
  }

  const rawServer = parts[1];
  const tool = parts.slice(2).join('__');

  return { server: normalizeCanopyMcpServerDisplayName(rawServer), tool };
}

export function getToolCategory(
  toolName: string,
): keyof Omit<TurnSummaryCounts, 'messages' | 'thinking' | 'computerUse'> {
  if (isHistoricalDelegateWatchToolName(toolName)) return 'canopy';
  if (isPlanToolName(toolName)) {
    return 'plan';
  }

  if (toolName === 'ClaudeModelChange') {
    return 'claude';
  }

  if (isCanopyImmediateTurnRestartToolName(toolName)) {
    return 'canopy';
  }

  if (isAppAdvisorWatcherToolName(toolName)) {
    return 'watcher';
  }

  if (isAppAdvisorLedgerToolName(toolName)) {
    return 'canopy';
  }

  if (toolName === 'Workflow') {
    return 'workflow';
  }

  if (isAppAdvisorToolName(toolName)) {
    return 'appAdvisor';
  }

  if (isPipelineEditorSummaryToolName(toolName)) {
    return 'pipelineEditor';
  }

  const canopyKey = getCanonicalCanopyToolKey(toolName);
  if (canopyKey === 'ask_user_question') {
    return 'askUser';
  }
  if (canopyKey === 'get_script_output') {
    return 'scriptOutput';
  }
  if (
    canopyKey === 'search_actions' ||
    canopyKey === 'dispatch_action' ||
    canopyKey === 'get_git_preferences' ||
    canopyKey === 'get_github_pull_request_status' ||
    canopyKey === 'save_memory' ||
    canopyKey === 'search_memory' ||
    canopyKey === 'search_chats' ||
    canopyKey === 'read_chat_excerpt' ||
    canopyKey === 'read_memory' ||
    canopyKey === 'show_files' ||
    canopyKey === 'show_capabilities' ||
    canopyKey === 'show_visual' ||
    canopyKey === 'preview_visual' ||
    canopyKey === 'get_file_comments' ||
    canopyKey === 'respond_to_file_comment' ||
    canopyKey === 'set_auto_archive' ||
    canopyKey === 'set_work_entry_auto_delete' ||
    canopyKey === 'start_forked_agent' ||
    canopyKey === 'start_branched_agent' ||
    canopyKey === 'set_base_branch' ||
    canopyKey === 'search_deferred_tools' ||
    canopyKey === 'load_deferred_tools' ||
    isManagedDelegationAppToolKey(canopyKey)
  ) {
    return 'canopy';
  }
  if (canopyKey === 'delegate_task') {
    return 'agent';
  }
  if (canopyKey === 'read_pipeline_yaml') {
    return 'canopy';
  }
  if (
    canopyKey === 'add_ledger_entry' ||
    canopyKey === 'search_ledger_entries' ||
    canopyKey === 'update_ledger_entry'
  ) {
    return 'canopy';
  }
  if (
    canopyKey === 'search_watchers' ||
    canopyKey === 'watch_command' ||
    canopyKey === 'schedule_wakeup' ||
    canopyKey === 'setup_watchers' ||
    canopyKey === 'watch_github_items' ||
    canopyKey === 'delete_watchers'
  ) {
    return 'watcher';
  }
  if (
    canopyKey === 'get_code_graph_context' ||
    canopyKey === 'build_or_update_code_graph' ||
    canopyKey === 'query_code_graph' ||
    canopyKey === 'search_code_graph' ||
    canopyKey === 'explain_code_symbol' ||
    canopyKey === 'get_impact_radius' ||
    canopyKey === 'detect_changed_symbols' ||
    canopyKey === 'compare_change_impact' ||
    canopyKey === 'get_review_context'
  ) {
    return 'graph';
  }

  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
    case 'command':
      return 'bash';
    case 'Read':
      return 'read';
    case 'ReadLines':
      return 'readLines';
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return 'writeEdit';
    case 'Glob':
    case 'ToolSearch':
      return 'search';
    case 'Grep':
      return 'grep';
    case 'WebFetch':
    case 'WebSearch':
    case 'web_search':
      return 'web';
    case 'Skill':
      return 'skills';
    case 'Monitor':
    case legacyMcpToolName('Monitor'):
      return 'monitor';
    case 'ScheduleWakeup':
    case 'CronCreate':
    case 'CronDelete':
    case 'CronList':
      return 'scheduleWakeup';
    case 'request_user_input':
      return 'askUser';
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'TodoWrite':
      return 'tasks';
    case 'TaskStop':
      return 'taskStop';
    case 'SendMessage':
    case 'TaskOutput':
      return 'agent';
    case 'ListMcpResourcesTool':
      return 'mcp';
    case 'file_change':
      return 'other';
    default:
      return parseMcpToolName(toolName) ? 'mcp' : 'other';
  }
}

export function getTurnSafetyDeniedToolUseIds(
  receiptMessages: readonly TurnMessage[],
  turnUserMessageId?: string,
): string[] {
  const blockedIds = new Set<string>();
  for (const message of receiptMessages) {
    for (const block of message.blocks) {
      if (
        block.type === 'approval_safety_denied_info' &&
        block.toolUseId &&
        !block.subagentId &&
        (turnUserMessageId === undefined ||
          block.turnUserMessageId === undefined ||
          block.turnUserMessageId === turnUserMessageId)
      ) {
        blockedIds.add(block.toolUseId);
      }
    }
  }
  return Array.from(blockedIds);
}

export function getTurnOutcomeStepStates(
  countedMessages: readonly TurnMessage[],
  blockedIds: ReadonlySet<string>,
  evidence?: TurnOutcomeEvidence,
): Map<string, TurnOutcomeStep['outcome'] | undefined> {
  const steps = new Map<string, TurnToolResult | undefined>();
  for (const message of countedMessages) {
    for (const block of message.blocks) {
      if (
        block.type !== 'tool_use' &&
        block.type !== 'workflow' &&
        block.type !== 'agent'
      )
        continue;
      if (
        block.type === 'tool_use' &&
        (block.toolName === 'EnterPlanMode' ||
          block.toolName === 'ExitPlanMode')
      )
        continue;
      const result =
        block.type === 'agent'
          ? (block.taskOutputResult ?? block.result)
          : block.result;
      steps.set(block.toolUseId, result ?? steps.get(block.toolUseId));
    }
  }

  const outcomes = new Map<string, TurnOutcomeStep['outcome'] | undefined>();
  steps.forEach((result, toolUseId) => {
    outcomes.set(
      toolUseId,
      classifyTurnStepOutcome(result, blockedIds.has(toolUseId), evidence),
    );
  });
  return outcomes;
}

export interface TurnStepCall {
  kind: string;
  answered: boolean;
}

export function getTurnStepCalls(
  countedMessages: readonly TurnMessage[],
): Map<string, TurnStepCall> {
  const calls = new Map<string, TurnStepCall>();
  for (const message of countedMessages) {
    for (const block of message.blocks) {
      if (
        block.type !== 'tool_use' &&
        block.type !== 'workflow' &&
        block.type !== 'agent'
      )
        continue;
      if (
        block.type === 'tool_use' &&
        (block.toolName === 'EnterPlanMode' ||
          block.toolName === 'ExitPlanMode')
      )
        continue;
      const call = getOutcomeStepCall(block);
      const previous = calls.get(block.toolUseId);
      calls.set(block.toolUseId, {
        kind: previous?.kind ?? turnStepKind(call.toolName, call.input),
        answered: previous?.answered === true || call.result !== undefined,
      });
    }
  }
  return calls;
}

export function countTurnRecoveredFailures(
  calls: ReadonlyMap<string, TurnStepCall>,
  states: ReadonlyMap<string, TurnOutcomeStep['outcome'] | undefined>,
): number {
  return getTurnRecoveredFailureIds(calls, states).size;
}

export function getTurnRecoveredFailureIds(
  calls: ReadonlyMap<string, TurnStepCall>,
  states: ReadonlyMap<string, TurnOutcomeStep['outcome'] | undefined>,
): Set<string> {
  const recovered = findRecoveredTurnFailures(
    Array.from(calls, ([toolUseId, call]) => ({
      ...call,
      toolUseId,
      outcome: states.get(toolUseId),
    })),
  );
  return new Set(Array.from(recovered, (step) => step.toolUseId));
}

export function computeTurnRecoveredFailures(
  countedMessages: readonly TurnMessage[],
  receiptMessages: readonly TurnMessage[] = countedMessages,
  turnUserMessageId?: string,
  deniedToolUseIds: readonly string[] = [],
  evidence?: TurnOutcomeEvidence,
): number {
  return countTurnRecoveredFailures(
    getTurnStepCalls(countedMessages),
    getTurnOutcomeStepStates(
      countedMessages,
      new Set([
        ...getTurnSafetyDeniedToolUseIds(receiptMessages, turnUserMessageId),
        ...deniedToolUseIds,
      ]),
      evidence,
    ),
  );
}

export function getTurnOutcomeSteps(
  countedMessages: readonly TurnMessage[],
  receiptMessages: readonly TurnMessage[] = countedMessages,
  turnUserMessageId?: string,
  deniedToolUseIds: readonly string[] = [],
  evidence?: TurnOutcomeEvidence,
): TurnOutcomeStep[] {
  const states = getTurnOutcomeStepStates(
    countedMessages,
    new Set([
      ...getTurnSafetyDeniedToolUseIds(receiptMessages, turnUserMessageId),
      ...deniedToolUseIds,
    ]),
    evidence,
  );
  const steps: TurnOutcomeStep[] = [];
  states.forEach((outcome, toolUseId): void => {
    if (outcome !== undefined) steps.push({ toolUseId, outcome });
  });
  return steps;
}

function getOutcomeStepCall(
  block: Extract<TurnBlock, { type: 'tool_use' | 'agent' | 'workflow' }>,
): Omit<TurnOutcomeStepDetail, 'outcome'> & { result?: TurnToolResult } {
  switch (block.type) {
    case 'tool_use':
      return {
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        input: block.input,
        result: block.result,
      };
    case 'agent':
      return {
        toolUseId: block.toolUseId,
        toolName: 'Agent',
        input: JSON.stringify({
          description: block.description,
          subagent_type: block.subagentType,
          prompt: block.prompt,
        }),
        result: block.taskOutputResult ?? block.result,
      };
    case 'workflow':
      return {
        toolUseId: block.toolUseId,
        toolName: 'Workflow',
        input: JSON.stringify({ name: block.workflowName }),
        result: block.result,
      };
  }
}

export function getTurnOutcomeStepDetails(
  countedMessages: readonly TurnMessage[],
  receiptMessages: readonly TurnMessage[] = countedMessages,
  turnUserMessageId?: string,
  deniedToolUseIds: readonly string[] = [],
  evidence?: TurnOutcomeEvidence,
): TurnOutcomeStepDetail[] {
  const steps = getTurnOutcomeSteps(
    countedMessages,
    receiptMessages,
    turnUserMessageId,
    deniedToolUseIds,
    evidence,
  );
  if (steps.length === 0) return [];
  const outcomeById = new Map(
    steps.map((step) => [step.toolUseId, step.outcome]),
  );
  const recoveredIds = getTurnRecoveredFailureIds(
    getTurnStepCalls(countedMessages),
    outcomeById,
  );
  const calls = new Map<string, ReturnType<typeof getOutcomeStepCall>>();
  for (const message of countedMessages) {
    for (const block of message.blocks) {
      if (
        (block.type !== 'tool_use' &&
          block.type !== 'workflow' &&
          block.type !== 'agent') ||
        !outcomeById.has(block.toolUseId)
      )
        continue;
      const call = getOutcomeStepCall(block);
      const previous = calls.get(block.toolUseId);
      calls.set(block.toolUseId, {
        ...(previous ?? call),
        result: call.result ?? previous?.result,
      });
    }
  }
  return steps.flatMap((step) => {
    const call = calls.get(step.toolUseId);
    if (!call) return [];
    const detail: TurnOutcomeStepDetail = {
      toolUseId: step.toolUseId,
      outcome: step.outcome,
      toolName: call.toolName,
      input: call.input,
    };
    if (call.result !== undefined) detail.output = call.result.output;
    if (call.result?.interruption !== undefined)
      detail.interruption = call.result.interruption;
    if (recoveredIds.has(step.toolUseId)) detail.recovered = true;
    return [detail];
  });
}

export function computeTurnOutcomes(
  countedMessages: readonly TurnMessage[],
  receiptMessages: readonly TurnMessage[] = countedMessages,
  turnUserMessageId?: string,
  deniedToolUseIds: readonly string[] = [],
  evidence?: TurnOutcomeEvidence,
): TurnOutcomeCounts {
  const counts: TurnOutcomeCounts = { blocked: 0, failed: 0, interrupted: 0 };
  for (const step of getTurnOutcomeSteps(
    countedMessages,
    receiptMessages,
    turnUserMessageId,
    deniedToolUseIds,
    evidence,
  )) {
    counts[step.outcome] += 1;
  }
  return counts;
}

export function computeTurnSummary(
  assistantMessages: TurnMessage[],
): TurnSummaryCounts {
  const counts: TurnSummaryCounts = {
    messages: 0,
    thinking: 0,
    bash: 0,
    read: 0,
    readLines: 0,
    writeEdit: 0,
    plan: 0,
    fileEdit: 0,
    fileAdd: 0,
    fileDelete: 0,
    search: 0,
    grep: 0,
    web: 0,
    agent: 0,
    workflow: 0,
    tasks: 0,
    taskStop: 0,
    skills: 0,
    monitor: 0,
    claude: 0,
    scheduleWakeup: 0,
    askUser: 0,
    scriptOutput: 0,
    watcher: 0,
    canopy: 0,
    graph: 0,
    appAdvisor: 0,
    pipelineEditor: 0,
    computerUse: 0,
    mcp: 0,
    other: 0,
  };

  const countFileChangeBlock = (input: string): void => {
    const lines = input
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    for (const line of lines) {
      const match = line.match(/^(\w+):\s*.+$/);
      if (!match) {
        continue;
      }

      const kind = match[1].toLowerCase();
      if (kind === 'delete') {
        counts.fileDelete += 1;
      } else if (kind === 'add' || kind === 'create') {
        counts.fileAdd += 1;
      } else {
        counts.fileEdit += 1;
      }
    }

    if (lines.length === 0) {
      counts.fileEdit += 1;
    }
  };

  const countBlocks = (blocks: TurnBlock[]): void => {
    for (const block of blocks) {
      switch (block.type) {
        case 'text':
          counts.messages += 1;
          break;
        case 'thinking':
          if (!isEmptyThinkingBlock(block)) {
            counts.thinking += 1;
          }
          break;
        case 'tool_use':
          if (
            block.toolName === 'EnterPlanMode' ||
            block.toolName === 'ExitPlanMode'
          ) {
            break;
          }
          if (isPlanFileWrite(block.toolName, block.input)) break;
          if (block.toolName === 'file_change') {
            countFileChangeBlock(block.input);
            break;
          }
          if (
            block.toolName === 'mcp__cua_repl__js' ||
            block.toolName === 'mcp__cua_repl__js_reset'
          ) {
            counts.computerUse += 1;
            break;
          }
          counts[getToolCategory(block.toolName)] += 1;
          break;
        case 'agent':
          counts.agent += 1;
          break;
        case 'delegated_agent_call':
        case 'codex_agent':
          counts.agent += 1;
          break;
        case 'workflow':
          counts.workflow += 1;
          break;
        default:
          break;
      }
    }
  };

  for (const message of assistantMessages) {
    countBlocks(message.blocks);
  }

  return counts;
}

function isSystemTextMessage(message: TurnMessage): boolean {
  return (
    message.role === 'system' &&
    message.blocks.some(
      (block) =>
        block.type === 'text' ||
        block.type === 'account_proxy_switch' ||
        block.type === 'claude_mods_skipped' ||
        block.type === 'session_restart_info',
    )
  );
}

function isPersonSteerMessage(message: TurnMessage): boolean {
  return (
    message.role === 'user' &&
    message.agentSent === undefined &&
    message.watcherFired === undefined &&
    message.blocks.some(
      (block) =>
        block.type === 'text' &&
        block.asyncQuestionAnswer === undefined &&
        block.steering !== undefined &&
        block.steering.startsTurn !== true,
    )
  );
}

function staysInCollapsedTurn(message: TurnMessage): boolean {
  return isSystemTextMessage(message) || isPersonSteerMessage(message);
}

export function turnReplyText(messages: readonly TurnMessage[]): string {
  return messages
    .flatMap((message) =>
      message.role === 'user'
        ? []
        : message.blocks.flatMap((block) =>
            block.type === 'text' && block.text.trim() !== ''
              ? [block.text]
              : [],
          ),
    )
    .join('\n\n');
}

export function splitFinalMessages(messages: TurnMessage[]): {
  intermediateMessages: TurnMessage[];
  finalMessages: TurnMessage[];
  trailingToolMessages: TurnMessage[];
} {
  if (messages.length === 0) {
    return {
      intermediateMessages: [],
      finalMessages: [],
      trailingToolMessages: [],
    };
  }

  const hasNotices = messages.some(isSystemTextMessage);

  let lastAnchorIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (hasNotices && isSystemTextMessage(message)) continue;
    const hasText = message.blocks.some((block) => block.type === 'text');
    const hasImage = message.blocks.some((block) => block.type === 'image');
    const hasExitPlanMode = message.blocks.some(
      (block) => block.type === 'tool_use' && block.toolName === 'ExitPlanMode',
    );
    if (hasText || hasImage || hasExitPlanMode) {
      lastAnchorIndex = index;
      break;
    }
  }

  if (lastAnchorIndex < 0) {
    if (!hasNotices)
      return {
        intermediateMessages: messages.slice(),
        finalMessages: [],
        trailingToolMessages: [],
      };
    return {
      intermediateMessages: messages.filter(
        (message) => !isSystemTextMessage(message),
      ),
      finalMessages: messages.filter(isSystemTextMessage),
      trailingToolMessages: [],
    };
  }

  let splitIndex = lastAnchorIndex;
  for (let index = splitIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (hasNotices && isSystemTextMessage(message)) continue;
    const hasText = message.blocks.some((block) => block.type === 'text');
    const hasImage = message.blocks.some((block) => block.type === 'image');
    const hasExitPlanMode = message.blocks.some(
      (block) => block.type === 'tool_use' && block.toolName === 'ExitPlanMode',
    );
    const isTaskManagementMessage =
      !hasText &&
      !hasImage &&
      !hasExitPlanMode &&
      message.blocks.length > 0 &&
      message.blocks.every(
        (block) =>
          (block.type === 'tool_use' && TASK_MGMT_TOOLS.has(block.toolName)) ||
          block.type === 'turn_timer',
      );
    if (hasText || hasImage || hasExitPlanMode || isTaskManagementMessage) {
      splitIndex = index;
      continue;
    }
    break;
  }

  if (!hasNotices && !messages.some(isPersonSteerMessage))
    return {
      intermediateMessages: splitIndex > 0 ? messages.slice(0, splitIndex) : [],
      finalMessages: messages.slice(splitIndex, lastAnchorIndex + 1),
      trailingToolMessages: messages.slice(lastAnchorIndex + 1),
    };

  return {
    intermediateMessages: messages
      .slice(0, splitIndex)
      .filter((message) => !staysInCollapsedTurn(message)),
    finalMessages: messages.filter(
      (message, index) =>
        staysInCollapsedTurn(message) ||
        (index >= splitIndex && index <= lastAnchorIndex),
    ),
    trailingToolMessages: messages
      .slice(lastAnchorIndex + 1)
      .filter((message) => !staysInCollapsedTurn(message)),
  };
}
