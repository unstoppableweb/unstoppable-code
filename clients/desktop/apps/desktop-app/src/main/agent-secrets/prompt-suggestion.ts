import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import {
  CHAT_SECRET_TTL_MS,
  getChatSecretStore,
  type ChatSecretScope,
} from './chat-secret-store';
import { secretSafeView } from './view-redaction';

/**
 * A next prompt suggestion's text as Canopy may show it, in this computer's
 * window or on another computer: unchanged, or null. Null when it repeats a
 * recorded agent secret value in any form, which redaction would change
 * (a suggestion that does is of no use, and a partial redaction could leave
 * part of a value),
 * or when a value could be in it unseen, as another computer's view of a
 * transcript is withheld: the values can't be read, the store is damaged,
 * a recorded value is lost or shorter than redaction matches, or the chat's
 * own values, or within the last seven days any chat's, were forgotten
 * (expired or ended).
 * Suggestions are published beside the session event router, so its
 * storage backstop never sees them.
 */
export async function secretSafePromptSuggestion(
  chat: ChatSecretScope,
  text: string,
): Promise<string | null> {
  try {
    const safe = await secretSafeView({ kind: 'text', text, cut: false });
    const store = getChatSecretStore();
    if (
      store.isDamaged() ||
      store.hasUnredactableValues() ||
      store.valuesForgotten(chat) ||
      // A fork or other chat may hold a forgotten chat's value in its
      // context; while any could, no suggestion is offered. Accepted limit:
      // the window is the secrets' own seven days, since no record says how
      // long a provider keeps a fork's context; past it, a suggestion that
      // repeats such a value is not caught.
      store.anyValuesForgottenWithin(CHAT_SECRET_TTL_MS) ||
      holdsTrimmedValue(text) ||
      // Redaction changed it: it repeated a value the checks above missed.
      safe.text !== text
    )
      return null;
    return text;
  } catch {
    return null;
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
