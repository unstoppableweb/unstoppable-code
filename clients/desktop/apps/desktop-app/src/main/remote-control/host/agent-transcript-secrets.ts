import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT,
  PAIRED_TASK_OUTPUT_BYTE_LIMIT,
} from '@canopy/protocol/remote-control/workflow-run-reply';
import { getChatSecretStore } from '../../agent-secrets/chat-secret-store';
import { secretSafeView } from '../../agent-secrets/view-redaction';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True unless `chat` names a chat whose values the store still holds. */
function valuesForgotten(chat: unknown): boolean {
  if (
    !isRecord(chat) ||
    typeof chat.projectId !== 'string' ||
    typeof chat.worktreeId !== 'string' ||
    typeof chat.chatId !== 'string'
  )
    return true;
  return getChatSecretStore().valuesForgotten({
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  });
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((line): line is string => typeof line === 'string')
    : [];
}

/**
 * The newest whole lines within `limit` as `size` counts them, or null when
 * the newest line alone is past it. Redacting can lengthen what was read
 * past what a paired window takes (CAN-9791).
 */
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

/**
 * A workflow agent's transcript as another computer receives it: redacted,
 * then its newest whole records within what a paired window takes, marked
 * truncated as a tail is. When even the newest record is past that, no
 * lines and `tooLarge` (CAN-9791). Any other session (the separate window,
 * a browser), which has no such cap, gets it redacted only (`paired` false).
 */
export async function secretSafeAgentTranscript(
  result: unknown,
  stillServed?: () => Promise<boolean>,
  chat?: unknown,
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

/**
 * A workflow agent's transcript as another computer receives it (CAN-9286):
 * every agent secret value in its lines and first task message replaced, as
 * a file's text is redacted for a view. The first task message is capped,
 * so it is redacted as a cut text. Nothing is handed over when the values
 * can't be read, the store lost them, a recorded value can't be redacted
 * (lost, or shorter than redaction matches), or `stillServed` no longer
 * holds once the redaction is done (a chat closed meanwhile). Given the
 * request's `chat`, nothing is handed over either for one whose values were
 * forgotten, expired or ended, or for a request naming no chat (CAN-9622).
 */
async function redactedTranscript(
  result: unknown,
  stillServed: () => Promise<boolean> = () => Promise.resolve(true),
  chat?: unknown,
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
    // A value the redaction can't match (lost, or too short) could be in it.
    const store = getChatSecretStore();
    if (
      store.isDamaged() ||
      store.hasUnredactableValues() ||
      (chat !== undefined && valuesForgotten(chat)) ||
      !(await stillServed())
    )
      return { lines: [] };
    return {
      ...result,
      lines: lines.length === 0 ? [] : text.split('\n'),
      ...(prompt === undefined ? {} : { initialPrompt: prompt }),
    };
  } catch {
    return { lines: [] };
  }
}

/**
 * A background process's output as another computer receives it (CAN-8752),
 * screened as a workflow agent's transcript is, then its newest whole lines
 * within the UTF-8 a paired window takes, marked truncated (CAN-9791).
 * Output that can't be handed over safely, or whose newest line alone is
 * past that, reads as not found, a reply the other computer knows. The
 * separate window gets it screened only (`paired` false).
 */
export async function secretSafeTaskOutput(
  result: unknown,
  stillServed?: () => Promise<boolean>,
  chat?: unknown,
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
  // A read after an offset can't leave lines out: its next read would skip
  // them, so it reads as not found instead.
  // A reset answers with the file's tail, which may leave lines out as any
  // tail does (CAN-9783).
  const afterOffset =
    isRecord(chat) && chat.fromOffset !== undefined && safe.reset !== true;
  if (lines === null || (afterOffset && lines.length !== all.length))
    return { status: 'not_found' };
  return lines.length === all.length
    ? safe
    : { ...safe, lines, truncated: true };
}

/**
 * Whether a held value has a line too short to match on its own, as the
 * reader returns it (without its '\r'). A page can start or end between a
 * value's lines, and a value just long enough with its '\r' is too short
 * without it, so that line would go out unredacted (CAN-8752).
 */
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
