import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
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
export async function secretSafeAgentTranscript(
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
 * screened as a workflow agent's transcript is. Output that can't be handed
 * over safely reads as not found, a reply the other computer knows.
 */
export async function secretSafeTaskOutput(
  result: unknown,
  stillServed?: () => Promise<boolean>,
  chat?: unknown,
): Promise<unknown> {
  if (!isRecord(result) || result.status !== 'ok') return result;
  const safe = await secretSafeAgentTranscript(result, stillServed, chat);
  return isRecord(safe) && safe.status === 'ok' && !holdsShortValueLine()
    ? safe
    : { status: 'not_found' };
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
