// ---------------------------------------------------------------------------
// Reading an Orchestrator turn for a messaging channel (CAN-7608, moved into
// the channel core by CAN-9003).
//
// - Only the final answer of a completed turn is posted: the last assistant
//   message with text. Earlier narration, tool calls, tool output and
//   thinking never are.
// - A best-effort task handoff from the turn's `DispatchAction` call, and
//   whether that call armed a completion watcher, so a result follows.
// - The no-reply marker a follow-up's turn may answer with (CAN-7832), and
//   the status markers a watcher-started update turn leads with (slack work
//   tracking). A leading marker never reaches an app raw from any path.
//
// How the app shows the text (escaping, Markdown, length) is the adapter's.
// Pure: no I/O, never throws.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  buildInjectedToolNamesForBrand,
  type BrandCore,
} from '@canopy/protocol/brand';
import {
  SLACK_NO_REPLY_MARKER,
  SLACK_STATUS_MARKERS,
} from '@canopy/protocol/remote-control/channels';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';

/** The longest task title a handoff note shows. */
export const CHANNEL_HANDOFF_TITLE_MAX = 120;

/**
 * The answer a turn gives when a follow-up wasn't for the bot. The desktop
 * defines it (named for Slack until CAN-9004 generalizes the protocol).
 */
export const CHANNEL_NO_REPLY_MARKER = SLACK_NO_REPLY_MARKER;

/**
 * The turn's final answer: the last assistant message whose status isn't
 * `cancelled` and whose text is non-empty after trimming, or null.
 */
export function finalAnswerText(
  reply: readonly RemoteControlChatMessage[],
): string | null {
  for (let index = reply.length - 1; index >= 0; index -= 1) {
    const message = reply[index];
    if (message === undefined) continue;
    if (message.role !== 'assistant' || message.status === 'cancelled') {
      continue;
    }
    const text = message.text.trim();
    if (text !== '') return text;
  }
  return null;
}

/** The App Advisor `DispatchAction` names a transcript may carry. */
export function dispatchActionToolNames(
  brand: Pick<BrandCore, 'tools'>,
): ReadonlySet<string> {
  const { appAdvisor } = buildInjectedToolNamesForBrand(brand);
  return new Set([
    `${appAdvisor.claudeNamespacePrefix}DispatchAction`,
    `${appAdvisor.codexNamespacePrefix}dispatch_action`,
    // The persisted display label, when a transcript carries it.
    'DispatchAction',
  ]);
}

export interface ChannelTaskHandoff {
  /**
   * The task title, whitespace collapsed and cut to the cap, not yet escaped
   * for any app; null when the call named none.
   */
  readonly title: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A successful call's receipt, or null when the result reads otherwise. */
function receiptOf(result: unknown): Record<string, unknown> | null {
  if (!isRecord(result) || result.isError === true) return null;
  const output = jsonRecord(result.output);
  if (output === null || output.ok !== true) return null;
  return isRecord(output.result) ? output.result : null;
}

function createdTask(result: unknown): boolean {
  return receiptOf(result)?.taskCreated === true;
}

function cutTitle(title: string): string {
  const points = Array.from(title.replace(/\s+/g, ' ').trim());
  return points.length > CHANNEL_HANDOFF_TITLE_MAX
    ? `${points
        .slice(0, CHANNEL_HANDOFF_TITLE_MAX - 1)
        .join('')
        .trimEnd()}…`
    : points.join('');
}

interface DispatchCall {
  readonly action: Record<string, unknown>;
  readonly result: unknown;
}

/**
 * The turn's `DispatchAction` calls in order, each with its result: inline,
 * or the `tool_result` paired by `toolUseId`. A call whose input can't be
 * read is skipped. Calls come from assistant messages (Claude) and from
 * system rows (Codex persists its tool calls as `system` messages).
 */
function dispatchCalls(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): DispatchCall[] {
  const calls: DispatchCall[] = [];
  for (const message of reply) {
    if (message.role !== 'assistant' && message.role !== 'system') continue;
    const parts: readonly RemoteControlChatPart[] = message.parts ?? [];
    for (const part of parts) {
      if (part.kind !== 'tool_use' || !isRecord(part.data)) continue;
      const data = part.data;
      if (typeof data.toolName !== 'string' || !toolNames.has(data.toolName)) {
        continue;
      }
      const action = jsonRecord(data.input)?.action;
      if (!isRecord(action)) continue;
      let result: unknown = data.result;
      if (result === undefined && typeof data.toolUseId === 'string') {
        const id = data.toolUseId;
        result = reply
          .flatMap((candidate) => candidate.parts ?? [])
          .find(
            (candidate) =>
              candidate.kind === 'tool_result' &&
              isRecord(candidate.data) &&
              candidate.data.toolUseId === id,
          )?.data;
      }
      calls.push({ action, result });
    }
  }
  return calls;
}

/**
 * The last task the turn started with `DispatchAction`, or null. Total: any
 * shape it can't read (truncated input, an externalized or failed result)
 * adds nothing.
 */
export function findTaskHandoff(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): ChannelTaskHandoff | null {
  let found: ChannelTaskHandoff | null = null;
  for (const { action, result } of dispatchCalls(reply, toolNames)) {
    if (action.type !== 'projects.create_task' || !createdTask(result)) {
      continue;
    }
    const title =
      typeof action.title === 'string' && action.title.trim() !== ''
        ? cutTitle(action.title)
        : null;
    found = { title };
  }
  return found;
}

/** The project and bot actions whose inline watchers notify the caller. */
const WATCHED_SEND_ACTIONS: ReadonlySet<string> = new Set([
  'projects.create_task',
  'projects.create_task_chat',
  'projects.send_message',
  'bots.create_task',
  'bots.create_task_chat',
  'bots.send_message',
]);

/**
 * Whether a receipt lists a watcher this call created. A `deduplicated` one
 * already belongs to an earlier send, whose row expects its result.
 */
function createdWatcher(receipts: unknown): boolean {
  return (
    Array.isArray(receipts) &&
    receipts.some(
      (receipt) => isRecord(receipt) && receipt.disposition === 'created',
    )
  );
}

function hasWatcherReceipt(receipt: Record<string, unknown> | null): boolean {
  if (receipt === null) return false;
  if (createdWatcher(receipt.watcherReceipts)) return true;
  const input = receipt.input;
  return isRecord(input) && createdWatcher(input.watcherReceipts);
}

/**
 * Whether the turn armed a completion watcher on work it started or sent
 * with `DispatchAction`, and the call succeeded: the computer will bring the
 * result back to this tab in a later turn. Only the inline `watchers` of a
 * project or bot send count, read from the receipt's `watcherReceipts` with
 * disposition `created`, so a failed call, a watcher only asked for, or one
 * an earlier send already holds never counts.
 */
export function findArmedResultWatcher(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): boolean {
  return dispatchCalls(reply, toolNames).some(
    ({ action, result }) =>
      typeof action.type === 'string' &&
      WATCHED_SEND_ACTIONS.has(action.type) &&
      hasWatcherReceipt(receiptOf(result)),
  );
}

/**
 * Whether a final answer is the no-reply marker (CAN-7832): the whole answer,
 * trimmed, with at most one pair of surrounding backticks removed. The marker
 * inside a longer answer doesn't count.
 */
export function isNoReplyAnswer(answer: string): boolean {
  const trimmed = answer.trim();
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  return unquoted === CHANNEL_NO_REPLY_MARKER;
}

export type ChannelStatusKind = keyof typeof SLACK_STATUS_MARKERS;

export interface ChannelUpdateAnswer {
  /** Post nothing: the no-reply marker, or a marker with nothing after it. */
  readonly noReply: boolean;
  /**
   * The marker's kind and the rest of its line (empty when the marker stood
   * alone), or null without a marker.
   */
  readonly status: {
    readonly kind: ChannelStatusKind;
    readonly line: string;
  } | null;
  /** What a thread post carries, or null when nothing follows the status. */
  readonly body: string | null;
}

/**
 * `[[status]]`, `[[status:<variant>]]`, in any letter case, so a model's
 * `[[status:Done]]` is never posted raw; an unknown variant reads as progress.
 */
const STATUS_MARKER = /^\[\[status(?::([a-z_-]{1,32}))?\]\]/i;

function statusKindOf(variant: string | undefined): ChannelStatusKind {
  const normalized = variant?.toLowerCase();
  if (normalized === 'blocked') return 'blocked';
  if (normalized === 'done') return 'done';
  return 'progress';
}

/**
 * Reads an answer's leading status marker (slack work tracking). A marker
 * counts only at the start of the first line, with at most one pair of
 * backticks around it, as `isNoReplyAnswer` allows; anywhere else it is
 * plain text. The rest of the first line is the status line, and everything
 * after it is the body. With no marker, the whole answer is the body.
 */
export function parseChannelUpdateAnswer(answer: string): ChannelUpdateAnswer {
  const normalized = answer.replaceAll('\r\n', '\n').trim();
  if (isNoReplyAnswer(normalized)) {
    return { noReply: true, status: null, body: null };
  }
  const newline = normalized.indexOf('\n');
  const firstLine = newline < 0 ? normalized : normalized.slice(0, newline);
  const rest = newline < 0 ? '' : normalized.slice(newline + 1);
  const quoted = firstLine.startsWith('`');
  const head = quoted ? firstLine.slice(1) : firstLine;
  const match = STATUS_MARKER.exec(head);
  if (match === null) {
    return {
      noReply: normalized === '',
      status: null,
      body: normalized === '' ? null : normalized,
    };
  }
  let after = head.slice(match[0].length);
  // One pair of backticks around the marker only: drop the closing one.
  if (quoted) {
    if (!after.startsWith('`')) {
      return { noReply: false, status: null, body: normalized };
    }
    after = after.slice(1);
  }
  const line = after.trim();
  const body = rest.trim();
  return {
    noReply: line === '' && body === '',
    status: { kind: statusKindOf(match[1]), line },
    body: body === '' ? null : body,
  };
}

/**
 * What a plain reply path (a follow-up reply, a legacy result) posts from an
 * answer: the body, or the status line when there is no body, with any
 * leading marker stripped. Null means post nothing.
 */
export function plainAnswer(answer: string): string | null {
  const parsed = parseChannelUpdateAnswer(answer);
  if (parsed.noReply) return null;
  if (parsed.body !== null) return parsed.body;
  const line = parsed.status?.line ?? '';
  return line === '' ? null : line;
}
