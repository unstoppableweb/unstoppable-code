import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  getToolDisplayFamily,
  type RemoteControlChatToolFamily,
  type TurnSummary,
} from '@canopy/ui-shared/components';

/**
 * A single conversational turn, mirroring the desktop `TurnGroupRenderer`
 * grouping: a user prompt, the intermediate assistant/system messages (thinking
 * + tool calls, hidden behind the collapse), and the final assistant answer.
 *
 * This is the web run viewer's counterpart to the desktop
 * `incremental-turn-groups` / `splitFinalMessages` pipeline. It works on the
 * projected `RemoteControlChatMessage[]` (all settled), not on desktop `ChatMessage`
 * blocks, so it stays browser-safe and reuses the same shared `TurnGroup` +
 * `CollapsedTurnSummary` primitives the desktop uses.
 */
export interface RemoteControlTurn {
  /** The user message that opened the turn; absent for a leading pre-user run. */
  user?: RemoteControlChatMessage;
  /** Intermediate messages, hidden behind the collapsed summary. */
  intermediate: RemoteControlChatMessage[];
  /** The final assistant answer message(s), always shown. */
  final: RemoteControlChatMessage[];
}

function hasText(message: RemoteControlChatMessage): boolean {
  return typeof message.text === 'string' && message.text.trim().length > 0;
}

/**
 * Whether a message's concluding content is an `ExitPlanMode` plan.
 *
 * A plan-mode turn ends on a tool call, not on prose: the plan lives in the
 * tool input and the message carries no `text`. Desktop's `splitFinalMessages`
 * anchors on the same block, so without this a finished plan stays buried
 * behind the collapsed "N steps" chip (CAN-3019).
 */
function hasExitPlanMode(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some(
    (part) => part.kind === 'tool_use' && toolNameOf(part) === 'ExitPlanMode',
  );
}

/**
 * Group a flat, settled transcript into turns. A `user` message opens a turn;
 * every following non-user message belongs to it until the next user message.
 * Within a turn, the LAST assistant message that carries text is the final
 * answer (shown) — or, when the turn concluded with a plan instead of prose,
 * the last `ExitPlanMode` message; everything else is intermediate (collapsed).
 * A turn that produced neither (e.g. interrupted) keeps all messages as
 * intermediate with no final block.
 *
 * Messages AFTER a plan anchor stay intermediate, matching desktop's
 * `trailingToolMessages`: Canopy denies `ExitPlanMode` on purpose, so the
 * provider emits a "the user rejected this tool use" result right behind every
 * plan. Desktop never renders it on a collapsed turn, and showing it here would
 * tell the user they refused the plan they just wrote.
 */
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
    // Final = the last assistant message with visible text (the answer), or the
    // plan when the turn ended on one. Scanning backwards means a later textual
    // answer always wins: approving a plan continues the same chat, and that
    // turn's prose is still its answer.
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

/**
 * Whether a turn's intermediate messages hold anything worth collapsing —
 * i.e. at least one message with visible text, thinking, a tool call, or an
 * attachment. A turn whose only "intermediate" is a turn-timer (or an empty
 * message), as happens for a trivial one-shot answer like "what is 5+5?",
 * returns `false` so the viewer skips the empty collapse panel entirely.
 */
export function hasCollapsibleIntermediate(
  messages: RemoteControlChatMessage[],
): boolean {
  return messages.some((message) => {
    if (typeof message.text === 'string' && message.text.trim().length > 0) {
      return true;
    }
    const parts = Array.isArray(message.parts) ? message.parts : [];
    // Everything except a bare turn-timer part is worth a panel.
    return parts.some((part) => part.kind !== 'turn_timer');
  });
}

/** Maps a resolved tool family to its {@link TurnSummary} count key. */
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
  // No dedicated summary chip — fold into "other".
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

/**
 * The completed wall-clock duration of a turn, in milliseconds, or `undefined`
 * when the transcript carries none.
 *
 * Read from the turn's `turn_timer` parts — the same parts the transcript
 * renders as "Completed in M:SS" — so the collapsed row can read "4 steps · 12s"
 * instead of a bare step count. That is the whole point of the label: a
 * collapsed row that says only how many steps happened does not tell you
 * whether it is worth expanding.
 *
 * ONLY COMPLETED TIMERS COUNT. An in-flight timer (`completedAt` null) is a
 * turn still running, and reporting a partial duration as the final one would
 * be worse than reporting nothing. Paused time is subtracted for the same
 * reason the live timer subtracts it: a turn that waited on an approval did not
 * spend that time working.
 *
 * Multiple timers in one turn are summed rather than spanned, so a turn that
 * paused and resumed across two timer parts reports the work, not the gap.
 */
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

/**
 * Aggregate tool-family counts across a turn's (intermediate) messages, for the
 * collapsed chip row. Non-tool parts (thinking, timers, text) don't contribute
 * a chip, matching the shared `CollapsedTurnSummary` vocabulary.
 */
export function computeTurnSummary(
  messages: RemoteControlChatMessage[],
): TurnSummary {
  const summary: TurnSummary = {};
  for (const message of messages) {
    const parts = Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) {
      const toolName = toolNameOf(part);
      if (!toolName) continue;
      // Plan-mode control tools contribute no chip, matching desktop's
      // `turn-utils`. They now resolve to the `plan` family (CAN-3019), so
      // without this skip the collapsed row would show a chip desktop never
      // shows for the same turn.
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
