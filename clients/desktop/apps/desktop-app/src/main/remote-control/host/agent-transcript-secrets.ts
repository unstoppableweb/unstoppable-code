import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT,
  PAIRED_TASK_OUTPUT_BYTE_LIMIT,
} from '@canopy/protocol/remote-control/workflow-run-reply';
import { getChatSecretStore } from '../../agent-secrets/chat-secret-store';
import { secretSafeView } from '../../agent-secrets/view-redaction';
import type { PairedChatCopies } from './paired-chat-copies';

export interface PairedReadChat {
  readonly request: unknown;
  readonly copies: () => Promise<PairedChatCopies | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function mayStillShow(
  stillServed: () => Promise<boolean>,
  chat: PairedReadChat | undefined,
): Promise<boolean> {
  const copies = chat && (await chat.copies());
  if (!(await stillServed())) return false;
  const store = getChatSecretStore();
  if (store.isDamaged() || store.hasUnredactableValues()) return false;
  if (!chat) return true;
  if (
    !copies ||
    !isRecord(chat.request) ||
    typeof chat.request.chatId !== 'string'
  )
    return false;
  return !store.pairedValuesForgotten({
    chatIds: [chat.request.chatId, ...copies.chatIds],
    createdAt: copies.createdAt,
    copied: copies.incomplete || copies.chatIds.length > 0,
  });
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((line): line is string => typeof line === 'string')
    : [];
}

function newestLinesWithin(
  lines: readonly string[],
  limit: number,
  size: (line: string) => number,
): string[] | null {
  let start = lines.length;
  let total = 0;
  while (start > 0) {
    total += size(lines[start - 1]);
    if (total > limit) break;
    start -= 1;
  }
  return start === lines.length && lines.length > 0 ? null : lines.slice(start);
}

export async function secretSafeAgentTranscript(
  result: unknown,
  stillServed?: () => Promise<boolean>,
  chat?: PairedReadChat,
  paired = true,
): Promise<unknown> {
  const safe = await redactedTranscript(result, stillServed, chat);
  if (!paired || !isRecord(safe) || !Array.isArray(safe.lines)) return safe;
  const all = strings(safe.lines);
  const lines = newestLinesWithin(
    all,
    PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT,
    (line) => line.length,
  );
  if (lines === null) return { lines: [], tooLarge: true };
  return lines.length === all.length
    ? safe
    : { ...safe, lines, truncated: true };
}

async function redactedTranscript(
  result: unknown,
  stillServed: () => Promise<boolean> = () => Promise.resolve(true),
  chat?: PairedReadChat,
): Promise<unknown> {
  if (!isRecord(result) || !Array.isArray(result.lines)) return result;
  const lines = result.lines.filter(
    (line): line is string => typeof line === 'string',
  );
  try {
    const { text } = await secretSafeView({
      kind: 'text',
      text: lines.join('\n'),
      cut: false,
    });
    const prompt =
      typeof result.initialPrompt === 'string'
        ? (
            await secretSafeView({
              kind: 'text',
              text: result.initialPrompt,
              cut: true,
            })
          ).text
        : undefined;
    if (!(await mayStillShow(stillServed, chat))) return { lines: [] };
    return {
      ...result,
      lines: lines.length === 0 ? [] : text.split('\n'),
      ...(prompt === undefined ? {} : { initialPrompt: prompt }),
    };
  } catch {
    return { lines: [] };
  }
}

const CUT_RUN_FIELDS: ReadonlySet<string> = new Set([
  'label',
  'promptPreview',
  'resultPreview',
  'lastToolSummary',
  'error',
  'result',
]);
const CUT_MARK = /(?:\u2026|\.{3})\s*$/;

type RunText = { readonly text: string; readonly cut: boolean };

function mapRunText(
  value: unknown,
  change: (entry: RunText) => string,
  field = '',
): unknown {
  if (typeof value === 'string') {
    const cut = CUT_RUN_FIELDS.has(field);
    const mark = cut ? (CUT_MARK.exec(value)?.[0] ?? '') : '';
    return (
      change({ text: value.slice(0, value.length - mark.length), cut }) + mark
    );
  }
  if (Array.isArray(value))
    return value.map((item) => mapRunText(item, change, field));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      mapRunText(item, change, key),
    ]),
  );
}

export async function secretSafeWorkflowRun(
  result: unknown,
  stillServed: () => Promise<boolean>,
  chat: PairedReadChat,
): Promise<unknown> {
  if (!isRecord(result)) return null;
  try {
    const found: RunText[] = [];
    mapRunText(result, (entry) => {
      found.push(entry);
      return entry.text;
    });
    const { texts } = await secretSafeView({ kind: 'texts', texts: found });
    let next = 0;
    const safe = mapRunText(result, () => texts[next++].text);
    return (await mayStillShow(stillServed, chat)) ? safe : null;
  } catch {
    return null;
  }
}

export async function secretSafeTaskOutput(
  result: unknown,
  stillServed?: () => Promise<boolean>,
  chat?: PairedReadChat,
  paired = true,
): Promise<unknown> {
  if (!isRecord(result) || result.status !== 'ok') return result;
  const safe = await redactedTranscript(result, stillServed, chat);
  if (!isRecord(safe) || safe.status !== 'ok' || holdsShortValueLine())
    return { status: 'not_found' };
  if (!paired) return safe;
  const all = strings(safe.lines);
  const lines = newestLinesWithin(all, PAIRED_TASK_OUTPUT_BYTE_LIMIT, (line) =>
    line.length > PAIRED_TASK_OUTPUT_BYTE_LIMIT
      ? line.length
      : Buffer.byteLength(line, 'utf8'),
  );
  const afterOffset =
    isRecord(chat?.request) &&
    chat.request.fromOffset !== undefined &&
    safe.reset !== true;
  if (lines === null || (afterOffset && lines.length !== all.length))
    return { status: 'not_found' };
  return lines.length === all.length
    ? safe
    : { ...safe, lines, truncated: true };
}

function holdsShortValueLine(): boolean {
  return getChatSecretStore()
    .viewRedactionGroups({ strict: false })
    .some((group) =>
      Object.values(group).some((value) => {
        const lines = value.replace(/\r\n/g, '\n').split('\n');
        return lines.some((line) => {
          const piece = line.trim().length;
          return piece > 0 && piece < AGENT_SECRET_REDACTION_MIN_LENGTH;
        });
      }),
    );
}
