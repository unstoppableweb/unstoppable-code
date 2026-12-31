import type { Descendant } from 'slate';
import { z } from 'zod';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isDraftContent, sanitizeChatDraft } from './chatDraftStorage';
import { rendererSurface } from './rendererSurface';

const PREFIX = 'canopy:private-chat-draft:v1:';

const ContentSchema = z.custom<Descendant[]>((value) => isDraftContent(value));
const CopySchema = z.object({
  surface: z.string(),
  owner: z.string().min(1),
  chatId: z.string().min(1),
  savedAt: z.number(),
  content: ContentSchema,
  prior: ContentSchema.optional(),
  includesPrior: z.literal(true).optional(),
  joins: z.literal(true).optional(),
  userMessageId: z.string().min(1).optional(),
  sent: z.literal(true).optional(),
  guestMessageId: z.string().min(1).optional(),
});
type StoredCopy = z.infer<typeof CopySchema>;

export type PrivateDraftCopy = Omit<StoredCopy, 'surface' | 'savedAt'>;

export interface SavedPrivateDraft {
  readonly key: string;
  readonly raw: string;
  readonly body: string;
}

function bodyOf(copy: PrivateDraftCopy): string {
  return JSON.stringify([
    copy.owner,
    copy.chatId,
    sanitizeChatDraft(copy.content),
    copy.prior ? sanitizeChatDraft(copy.prior) : null,
    copy.includesPrior === true,
    copy.joins === true,
    copy.userMessageId ?? null,
    copy.sent === true,
    copy.guestMessageId ?? null,
  ]);
}

let writeFailureRecorded = false;

export function writePrivateDraft(
  copy: PrivateDraftCopy,
  saved?: SavedPrivateDraft,
  savedAt = Date.now(),
): SavedPrivateDraft | undefined {
  const body = bodyOf(copy);
  if (saved?.body === body) return saved;
  const stored: StoredCopy = {
    surface: rendererSurface(),
    owner: copy.owner,
    chatId: copy.chatId,
    savedAt,
    content: sanitizeChatDraft(copy.content),
    ...(copy.prior && { prior: sanitizeChatDraft(copy.prior) }),
    ...(copy.includesPrior && { includesPrior: true }),
    ...(copy.joins && { joins: true }),
    ...(copy.userMessageId && { userMessageId: copy.userMessageId }),
    ...(copy.sent && { sent: true }),
    ...(copy.guestMessageId && { guestMessageId: copy.guestMessageId }),
  };
  const raw = JSON.stringify(stored);
  try {
    const current = saved ? localStorage.getItem(saved.key) : null;
    const key =
      saved && (current === null || current === saved.raw)
        ? saved.key
        : PREFIX + JSON.stringify([copy.chatId, crypto.randomUUID()]);
    localStorage.setItem(key, raw);
    return { key, raw, body };
  } catch (error) {
    if (!writeFailureRecorded) {
      writeFailureRecorded = true;
      reportClientAppError(error);
    }
    return undefined;
  }
}

export function resentPrivateDraft(
  saved: SavedPrivateDraft,
  userMessageId: string,
): SavedPrivateDraft | undefined {
  const copy = parseCopy(saved.raw);
  return (
    copy && writePrivateDraft({ ...copy, userMessageId, sent: true }, saved)
  );
}

export function removePrivateDraft(saved: SavedPrivateDraft): void {
  try {
    if (localStorage.getItem(saved.key) === saved.raw)
      localStorage.removeItem(saved.key);
  } catch (error) {
    reportClientAppError(error);
  }
}

function storedCopies(): { key: string; raw: string; copy: StoredCopy }[] {
  const found: { key: string; raw: string; copy: StoredCopy }[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const copy = parseCopy(raw);
      if (copy) found.push({ key, raw, copy });
    }
  } catch (error) {
    reportClientAppError(error);
  }
  return found;
}

function parseCopy(raw: string): StoredCopy | undefined {
  try {
    return CopySchema.safeParse(JSON.parse(raw)).data;
  } catch (error) {
    reportClientAppError(error);
    return undefined;
  }
}

export function readPrivateDrafts(
  owner: string,
): { readonly copy: PrivateDraftCopy; readonly saved: SavedPrivateDraft }[] {
  return storedCopies()
    .filter(
      ({ copy }) => copy.owner === owner && copy.surface === rendererSurface(),
    )
    .sort((a, b) => a.copy.savedAt - b.copy.savedAt || (a.key < b.key ? -1 : 1))
    .map(({ key, raw, copy }) => ({
      copy,
      saved: { key, raw, body: bodyOf(copy) },
    }));
}

export const readSavedDraft = (
  saved: SavedPrivateDraft,
): (PrivateDraftCopy & Pick<StoredCopy, 'savedAt'>) | undefined =>
  parseCopy(saved.raw);

function underKey(
  saved: SavedPrivateDraft,
  from: string,
  to: string,
  guest: boolean,
): SavedPrivateDraft {
  const copy = parseCopy(saved.raw);
  if (copy?.owner !== from) return saved;
  const next: StoredCopy = {
    ...copy,
    owner: to,
    ...(guest && copy.sent && { guestMessageId: copy.userMessageId }),
  };
  return { key: saved.key, raw: JSON.stringify(next), body: bodyOf(next) };
}

export function rekeyedPrivateDraft(
  saved: SavedPrivateDraft,
  from: string,
  to: string,
  guest = false,
): SavedPrivateDraft {
  try {
    if (localStorage.getItem(saved.key) === saved.raw) return saved;
  } catch (error) {
    reportClientAppError(error);
    return saved;
  }
  return underKey(saved, from, to, guest);
}

export function rekeyPrivateDrafts(
  from: string,
  to: string,
  guest = false,
): void {
  for (const { key, raw, copy } of storedCopies()) {
    if (copy.owner !== from) continue;
    const next = underKey({ key, raw, body: '' }, from, to, guest);
    try {
      localStorage.setItem(key, next.raw);
    } catch (error) {
      reportClientAppError(error);
    }
  }
}
