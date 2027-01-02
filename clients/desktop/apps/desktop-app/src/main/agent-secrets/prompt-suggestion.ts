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
  | 'values_forgotten'
  | 'repeats_value'
  | 'unreadable';

const LOG_SALT = randomBytes(16);

const lastLogged = new Map<string, WithheldReason>();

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
  if (lastLogged.get(key) !== reason) {
    if (lastLogged.size >= 256) {
      const oldest = lastLogged.keys().next();
      if (!oldest.done) lastLogged.delete(oldest.value);
    }
    lastLogged.delete(key);
    lastLogged.set(key, reason);
    logMainProcessInfo('[agent-secrets] Next prompt suggestion withheld', {
      reason,
      ...(error ? { error } : {}),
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
    if (store.suggestionValuesForgotten(chat))
      return { reason: 'values_forgotten' };
    if (holdsTrimmedValue(text) || safe.text !== text)
      return { reason: 'repeats_value' };
    return null;
  } catch (error) {
    return { reason: 'unreadable', error: errorLabel(error) };
  }
}

function holdsTrimmedValue(text: string): boolean {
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

function withoutBreaks(text: string): string {
  return text.replace(/\\[nrt]|\s+/g, '');
}

function trimmedPieces(value: string): string[] {
  const lf = value.replace(/\r\n/g, '\n');
  return [
    value.trim(),
    lf.trim(),
    ...lf.split('\n').map((line) => line.trim()),
  ].filter((piece) => piece.length > 0);
}

function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}
