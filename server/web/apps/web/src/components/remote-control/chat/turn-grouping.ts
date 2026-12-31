import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  getToolDisplayFamily,
  type RemoteControlChatToolFamily,
  type TurnSummary,
} from '@canopy/ui-shared/components';

export interface RemoteControlTurn {
  user?: RemoteControlChatMessage;
  intermediate: RemoteControlChatMessage[];
  final: RemoteControlChatMessage[];
}

function hasText(message: RemoteControlChatMessage): boolean {
  return typeof message.text === 'string' && message.text.trim().length > 0;
}

function hasExitPlanMode(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some(
    (part) => part.kind === 'tool_use' && toolNameOf(part) === 'ExitPlanMode',
  );
}

export function groupRemoteControlMessagesIntoTurns(
  messages: RemoteControlChatMessage[],
): RemoteControlTurn[] {
  const turns: RemoteControlTurn[] = [];
  let current: {
    user?: RemoteControlChatMessage;
    assistant: RemoteControlChatMessage[];
  } | null = null;

  const flush = (): void => {
    if (!current) return;
    const { user, assistant } = current;
    let finalIndex = -1;
    for (let i = assistant.length - 1; i >= 0; i -= 1) {
      if (hasText(assistant[i]) || hasExitPlanMode(assistant[i])) {
        finalIndex = i;
        break;
      }
    }
    const intermediate =
      finalIndex === -1
        ? assistant
        : assistant.filter((_, i) => i !== finalIndex);
    const final = finalIndex === -1 ? [] : [assistant[finalIndex]];
    turns.push({ ...(user ? { user } : {}), intermediate, final });
    current = null;
  };

  for (const message of messages) {
    if (message.role === 'user') {
      flush();
      current = { user: message, assistant: [] };
    } else {
      if (!current) {
        current = { assistant: [] };
      }
      current.assistant.push(message);
    }
  }
  flush();
  return turns;
}

export function hasCollapsibleIntermediate(
  messages: RemoteControlChatMessage[],
): boolean {
  return messages.some((message) => {
    if (typeof message.text === 'string' && message.text.trim().length > 0) {
      return true;
    }
    const parts = Array.isArray(message.parts) ? message.parts : [];
    return parts.some((part) => part.kind !== 'turn_timer');
  });
}

const FAMILY_TO_SUMMARY_KEY: Record<
  RemoteControlChatToolFamily,
  keyof TurnSummary
> = {
  read: 'read',
  edit: 'edit',
  write: 'write',
  plan: 'plan',
  bash: 'bash',
  grep: 'grep',
  glob: 'glob',
  todo: 'todo',
  web: 'web',
  agent: 'agent',
  'ask-user': 'askUser',
  'script-output': 'scriptOutput',
  claude: 'claude',
  watcher: 'watcher',
  canopy: 'canopy',
  graph: 'graph',
  'app-advisor': 'appAdvisor',
  'pipeline-editor': 'pipelineEditor',
  'computer-use': 'computerUse',
  skill: 'other',
  monitor: 'other',
  unknown: 'other',
};

function toolNameOf(part: unknown): string | null {
  if (!part || typeof part !== 'object') return null;
  const obj = part as Record<string, unknown>;
  const kind = obj.kind ?? obj.type;
  if (kind !== 'tool_use' && kind !== 'tool_call') return null;
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : undefined;
  const name =
    (typeof obj.toolName === 'string' && obj.toolName) ||
    (typeof obj.name === 'string' && obj.name) ||
    (typeof data?.toolName === 'string' && data.toolName) ||
    (typeof data?.name === 'string' && data.name) ||
    null;
  return typeof name === 'string' && name.length > 0 ? name : null;
}

export function computeTurnElapsedMs(
  messages: RemoteControlChatMessage[],
): number | undefined {
  let total = 0;
  for (const message of messages) {
    const parts = Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const obj: Record<string, unknown> = { ...part };
      if ((obj.kind ?? obj.type) !== 'turn_timer') continue;
      const data =
        obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
          ? (obj.data as Record<string, unknown>)
          : undefined;
      const startedAt =
        typeof data?.startedAt === 'number' ? data.startedAt : undefined;
      const completedAt =
        typeof data?.completedAt === 'number' ? data.completedAt : undefined;
      if (startedAt === undefined || completedAt === undefined) continue;
      const paused =
        typeof data?.accumulatedPausedDurationMs === 'number'
          ? data.accumulatedPausedDurationMs
          : 0;
      const elapsed = completedAt - startedAt - paused;
      if (elapsed > 0) total += elapsed;
    }
  }
  return total > 0 ? total : undefined;
}

export function computeTurnSummary(
  messages: RemoteControlChatMessage[],
): TurnSummary {
  const summary: TurnSummary = {};
  for (const message of messages) {
    const parts = Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) {
      const toolName = toolNameOf(part);
      if (!toolName) continue;
      if (toolName === 'EnterPlanMode' || toolName === 'ExitPlanMode') continue;
      const data =
        part.data && typeof part.data === 'object' && !Array.isArray(part.data)
          ? part.data
          : undefined;
      const rawInput =
        'input' in part
          ? part.input
          : data && 'input' in data
            ? data.input
            : undefined;
      const input =
        typeof rawInput === 'string'
          ? rawInput
          : JSON.stringify(rawInput ?? '');
      const family = getToolDisplayFamily(toolName, input, part.toolFamily);
      const key = FAMILY_TO_SUMMARY_KEY[family];
      summary[key] = (summary[key] ?? 0) + 1;
    }
  }
  return summary;
}
