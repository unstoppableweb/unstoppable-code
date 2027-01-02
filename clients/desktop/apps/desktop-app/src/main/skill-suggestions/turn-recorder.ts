import type { AgentAuditStatus } from '@canopy/execution-engine/types/observability';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isSkillSuggestionsEnabled } from './feature-gate';
import {
  appendToolShape,
  leadingSkillInvocation,
  MAX_PROMPT_INPUT_CHARS,
  toolShapeEntry,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/normalize';

export interface TurnRecorderBeginOptions {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId?: string;
  originalUserText: string;
  skillSuggestionEligible?: boolean;
  assistantMode?: string;
  chatMode?: string;
}

export interface RecordedTurn {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  auditEntryId: string;
  promptText: string;
  startedAt: number;
  completedAt: number;
  tools: string[];
  status: AgentAuditStatus;
}

export type RecordedTurnSink = (turn: RecordedTurn) => void | Promise<void>;

interface OpenTurnRecord {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  auditEntryId: string;
  promptText: string;
  startedAt: number;
  tools: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function readString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  return typeof field === 'string' && field.length > 0 ? field : null;
}

export function toolEntriesFromEvent(data: Record<string, unknown>): string[] {
  if (data.type === 'assistant') {
    if (readString(data, 'parent_tool_use_id')) return [];
    const message = isRecord(data.message) ? data.message : null;
    const content = Array.isArray(message?.content) ? message.content : [];
    const entries: string[] = [];
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_use') continue;
      const name = readString(block, 'name');
      if (!name) continue;
      const input = isRecord(block.input) ? block.input : undefined;
      const entry = toolShapeEntry(name, input);
      if (entry) entries.push(entry);
    }
    return entries;
  }
  if (data.type === 'codex' && isRecord(data.event)) {
    const event = data.event;
    if (event.type !== 'item.started' || !isRecord(event.item)) return [];
    const item = event.item;
    const itemType = readString(item, 'type');
    if (itemType === 'mcp_tool_call') {
      const server = readString(item, 'server');
      return server ? [`mcp:${server}`] : [];
    }
    if (itemType === 'collab_agent_tool_call') return [];
    if (itemType === 'dynamic_tool_call' || itemType === 'dynamicToolCall') {
      const tool = readString(item, 'tool');
      const entry = tool ? toolShapeEntry(tool) : null;
      return entry ? [entry] : [];
    }
    if (
      itemType === 'command_execution' ||
      itemType === 'file_change' ||
      itemType === 'web_search'
    ) {
      return [itemType];
    }
    return [];
  }
  return [];
}

export class SkillSuggestionTurnRecorder {
  private readonly open = new Map<string, OpenTurnRecord>();
  private sink: RecordedTurnSink | null = null;
  private loggedFailure = false;

  setSink(sink: RecordedTurnSink | null): void {
    this.sink = sink;
  }

  private logFailure(error: unknown): void {
    if (this.loggedFailure) return;
    this.loggedFailure = true;
    logMainProcessWarn('[skill-suggestions] turn recorder failed', error);
  }

  begin(
    key: string,
    auditEntryId: string,
    options: TurnRecorderBeginOptions,
  ): void {
    try {
      this.open.delete(key);
      if (
        options.skillSuggestionEligible !== true ||
        options.assistantMode !== undefined ||
        options.chatMode === 'terminal' ||
        !options.userMessageId ||
        !this.sink ||
        !isSkillSuggestionsEnabled()
      )
        return;
      const promptText = options.originalUserText.slice(
        0,
        MAX_PROMPT_INPUT_CHARS,
      );
      const tools: string[] = [];
      const leading = leadingSkillInvocation(promptText);
      if (leading) appendToolShape(tools, `skill:${leading}`);
      this.open.set(key, {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        userMessageId: options.userMessageId,
        auditEntryId,
        promptText,
        startedAt: Date.now(),
        tools,
      });
    } catch (error) {
      this.logFailure(error);
    }
  }

  observe(key: string, data: Record<string, unknown>): void {
    const record = this.open.get(key);
    if (!record) return;
    try {
      for (const entry of toolEntriesFromEvent(data)) {
        appendToolShape(record.tools, entry);
      }
    } catch (error) {
      this.logFailure(error);
    }
  }

  complete(key: string, auditEntryId: string, status: AgentAuditStatus): void {
    const record = this.open.get(key);
    if (!record) return;
    this.open.delete(key);
    try {
      if (record.auditEntryId !== auditEntryId) return;
      const sink = this.sink;
      if (!sink || !isSkillSuggestionsEnabled()) return;
      const turn: RecordedTurn = {
        ...record,
        tools: [...record.tools],
        completedAt: Date.now(),
        status,
      };
      setImmediate(() => {
        Promise.resolve()
          .then(() => sink(turn))
          .catch((error: unknown) => this.logFailure(error));
      });
    } catch (error) {
      this.logFailure(error);
    }
  }

  dropOpenTurns(): void {
    this.open.clear();
  }
}

export const skillSuggestionTurnRecorder = new SkillSuggestionTurnRecorder();
