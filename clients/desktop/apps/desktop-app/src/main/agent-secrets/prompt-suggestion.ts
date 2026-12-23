import { createHash, randomBytes } from 'node:crypto';
import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { getChatSecretStore, type ChatSecretScope } from './chat-secret-store';
import { secretSafeView } from './view-redaction';

type WithheldReason =
  | 'store_damaged'
  | 'unredactable_value'
  | 'forgotten_value_may_reach'
  | 'repeats_value'
  | 'unreadable';

/** Salts the log's chat key, so it can't be followed across sessions. */
const LOG_SALT = randomBytes(16);

/** The reason last logged, so a chat's log line isn't repeated every turn. */
const lastLogged = new Map<string, WithheldReason>();

/**
 * A next prompt suggestion's text as Canopy may show it, in this computer's
 * window or on another computer: unchanged, or null. One rule for both: the
 * window's pushes are what paired computers hear, so no suggestion reaches
 * this window alone. Null when it repeats a recorded agent secret value in
 * any form, which redaction would change (a suggestion that does is of no
 * use, and a partial redaction could leave part of a value), or when a
 * value could be in it unseen, as another computer's view of a transcript
 * is withheld: the values can't be read, the store is damaged, a recorded
 * value is lost or shorter than redaction matches, or a value forgotten
 * (expired or ended) in the last seven days may be in the chat's context:
 * its own, or one whose copies, sends or reads could have carried it here
 * (`forgottenValuesMayReach`, CAN-10777).
 * Suggestions are published beside the session event router, so its
 * storage backstop never sees them.
 */
export async function secretSafePromptSuggestion(
  chat: ChatSecretScope,
  text: string,
): Promise<string | null> {
  const withheld = await withheldReason(chat, text);
  const key = [chat.projectId, chat.worktreeId, chat.chatId].join('\0');
  if (withheld === null) {
    lastLogged.delete(key);
    return text;
  }
  const { reason, error } = withheld;
  // A reason and a short chat key: never the text, which may hold a value.
  if (lastLogged.get(key) !== reason) {
    // Bounded, oldest first: a chat dropped from it only logs again.
    if (lastLogged.size >= 256) {
      const oldest = lastLogged.keys().next();
      if (!oldest.done) lastLogged.delete(oldest.value);
    }
    lastLogged.delete(key);
    lastLogged.set(key, reason);
    logMainProcessInfo('[agent-secrets] Next prompt suggestion withheld', {
      reason,
      // An unreadable check's error name and code, never its message.
      ...(error ? { error } : {}),
      // Tells chats apart in the log without naming them.
      chat: createHash('sha256')
        .update(LOG_SALT)
        .update(key)
        .digest('hex')
        .slice(0, 8),
    });
  }
  return null;
}

async function withheldReason(
  chat: ChatSecretScope,
  text: string,
): Promise<{ reason: WithheldReason; error?: string } | null> {
  try {
    const store = getChatSecretStore();
    if (!store.isLoaded()) await store.ensureLoaded();
    const safe = await secretSafeView({ kind: 'text', text, cut: false });
    if (store.isDamaged()) return { reason: 'store_damaged' };
    if (store.hasUnredactableValues()) return { reason: 'unredactable_value' };
    // Accepted limit: a value that reached this chat another way (a file
    // outside its worktree, or a tracked file a branch or merge carried to
    // another worktree, memory a daemon-hosted session saved, an outside
    // service) is caught only while some chat still holds it, as the chat's
    // own messages are.
    if (store.forgottenValuesMayReach(chat))
      return { reason: 'forgotten_value_may_reach' };
    // Redaction changed it: it repeated a value the checks above missed.
    if (holdsTrimmedValue(text) || safe.text !== text)
      return { reason: 'repeats_value' };
    return null;
  } catch (error) {
    return { reason: 'unreadable', error: errorLabel(error) };
  }
}

/**
 * Whether the suggestion repeats a value: a value, trimmed whole or line by
 * line (a suggestion is trimmed, and the redactor matches a value only as
 * stored), in any form the redactor matches (raw or encoded, also when
 * wrapped across lines), or a trimmed piece too short to match on its own.
 */
function holdsTrimmedValue(text: string): boolean {
  // An encoding wrapped across lines (or broken by spaces, or by escaped
  // line breaks, as in JSON) is still one run.
  const compact = withoutBreaks(text);
  const repeats = (form: string): boolean => {
    const bare = withoutBreaks(form);
    return text.includes(form) || (bare !== '' && compact.includes(bare));
  };
  return getChatSecretStore()
    .viewRedactionGroups({ strict: false })
    .some((group) =>
      Object.values(group).some((value) =>
        trimmedPieces(value).some(
          (piece) =>
            piece.length < AGENT_SECRET_REDACTION_MIN_LENGTH ||
            agentSecretValueForms(piece).some(repeats),
        ),
      ),
    );
}

/** `text` without whitespace or escaped whitespace (`\n`, `\r`, `\t`). */
function withoutBreaks(text: string): string {
  return text.replace(/\\[nrt]|\s+/g, '');
}

/** A value trimmed whole (as stored and with LF line endings) and by line. */
function trimmedPieces(value: string): string[] {
  const lf = value.replace(/\r\n/g, '\n');
  return [
    value.trim(),
    lf.trim(),
    ...lf.split('\n').map((line) => line.trim()),
  ].filter((piece) => piece.length > 0);
}

/** An error's name and its errno code (`EACCES`), which never hold a value. */
function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}
