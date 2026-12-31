import 'server-only';
import {
  BOT_SILENCE_TOKEN,
  isBotSilenceText,
} from '@canopy/agent-transcript/lib/bot-silence';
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

export const CHANNEL_HANDOFF_TITLE_MAX = 120;

export const CHANNEL_NO_REPLY_MARKER = SLACK_NO_REPLY_MARKER;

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

export function dispatchActionToolNames(
  brand: Pick<BrandCore, 'tools'>,
): ReadonlySet<string> {
  const { appAdvisor } = buildInjectedToolNamesForBrand(brand);
  return new Set([
    `${appAdvisor.claudeNamespacePrefix}DispatchAction`,
    `${appAdvisor.codexNamespacePrefix}dispatch_action`,
    'DispatchAction',
  ]);
}

export interface ChannelTaskHandoff {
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

const WATCHED_SEND_ACTIONS: ReadonlySet<string> = new Set([
  'projects.create_task',
  'projects.create_task_chat',
  'projects.send_message',
  'bots.create_task',
  'bots.create_task_chat',
  'bots.send_message',
]);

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

function unquotedAnswer(answer: string): string {
  const trimmed = answer.trim();
  return trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

export function isSilentAnswer(answer: string): boolean {
  return isBotSilenceText(unquotedAnswer(answer));
}

export function isNoReplyAnswer(answer: string): boolean {
  return (
    unquotedAnswer(answer) === CHANNEL_NO_REPLY_MARKER || isSilentAnswer(answer)
  );
}

export function hasNoReplyMarker(answer: string): boolean {
  return (
    answer.includes(CHANNEL_NO_REPLY_MARKER) ||
    answer.includes(BOT_SILENCE_TOKEN)
  );
}

function shownText(text: string): string {
  return isNoReplyAnswer(text) ? '' : text.trim();
}

export type ChannelStatusKind = keyof typeof SLACK_STATUS_MARKERS;

export interface ChannelUpdateAnswer {
  readonly noReply: boolean;
  readonly status: {
    readonly kind: ChannelStatusKind;
    readonly line: string;
  } | null;
  readonly body: string | null;
}

const STATUS_MARKER = /^\[\[status(?::([a-z_-]{1,32}))?\]\]/i;

function statusKindOf(variant: string | undefined): ChannelStatusKind {
  const normalized = variant?.toLowerCase();
  if (normalized === 'blocked') return 'blocked';
  if (normalized === 'done') return 'done';
  return 'progress';
}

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
  if (quoted) {
    if (!after.startsWith('`')) {
      return { noReply: false, status: null, body: normalized };
    }
    after = after.slice(1);
  }
  const line = shownText(after);
  const body = shownText(rest);
  return {
    noReply: line === '' && body === '',
    status: { kind: statusKindOf(match[1]), line },
    body: body === '' ? null : body,
  };
}

export function plainAnswer(answer: string): string | null {
  const parsed = parseChannelUpdateAnswer(answer);
  if (parsed.noReply) return null;
  if (parsed.body !== null) return parsed.body;
  const line = parsed.status?.line ?? '';
  return line === '' ? null : line;
}
