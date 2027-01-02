import type { Descendant } from 'slate';
import { z } from 'zod';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isDraftContent, sanitizeChatDraft } from './chatDraftStorage';
import {
  deleteOverflow,
  hasOverflowStorage,
  putOverflow,
  readOverflow,
} from './privateDraftOverflow';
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

interface OverflowCopy {
  raw: string;
  replaced?: SavedPrivateDraft;
  state: 'writing' | 'stored' | 'failed';
}

const overflow = new Map<string, OverflowCopy>();
let onOverflowFailed: (key: string) => void = () => undefined;

export function whenOverflowFails(tell: (key: string) => void): void {
  onOverflowFailed = tell;
}

export const isOnlyInMemory = ({ key }: SavedPrivateDraft): boolean =>
  overflow.get(key)?.state === 'failed';

function removeStored({ key, raw }: SavedPrivateDraft): void {
  try {
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  } catch (error) {
    reportClientAppError(error);
  }
}

function dropOverflow(key: string): void {
  const entry = overflow.get(key);
  if (!entry) return;
  overflow.delete(key);
  if (entry.replaced) removeStored(entry.replaced);
  void deleteOverflow(key).catch(reportClientAppError);
}

async function keepInOverflow(
  key: string,
  raw: string,
  replaced?: SavedPrivateDraft,
): Promise<void> {
  const entry: OverflowCopy = overflow.get(key) ?? {
    raw,
    replaced,
    state: 'writing',
  };
  entry.raw = raw;
  overflow.set(key, entry);
  try {
    await putOverflow({ key, raw });
    entry.state = 'stored';
    if (entry.replaced) removeStored(entry.replaced);
    delete entry.replaced;
  } catch (error) {
    reportClientAppError(error);
    if (entry.state === 'stored' || overflow.get(key) !== entry) return;
    entry.state = 'failed';
    onOverflowFailed(key);
  }
}

let overflowLoad: Promise<boolean> | undefined;

export function loadOverflowDrafts(): Promise<boolean> {
  overflowLoad ??= (async (): Promise<boolean> => {
    if (!hasOverflowStorage()) return false;
    try {
      const surface = rendererSurface();
      let found = false;
      for (const { key, raw } of await readOverflow()) {
        if (overflow.has(key) || parseCopy(raw)?.surface !== surface) continue;
        if (localStorage.getItem(key) !== null) {
          await deleteOverflow(key);
          continue;
        }
        overflow.set(key, { raw, state: 'stored' });
        found = true;
      }
      return found;
    } catch (error) {
      reportClientAppError(error);
      return false;
    }
  })();
  return overflowLoad;
}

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
  const newKey = (): string =>
    PREFIX + JSON.stringify([copy.chatId, crypto.randomUUID()]);
  try {
    const current = saved ? localStorage.getItem(saved.key) : null;
    const key =
      saved && (current === null || current === saved.raw)
        ? saved.key
        : newKey();
    localStorage.setItem(key, raw);
    dropOverflow(key);
    return { key, raw, body };
  } catch (error) {
    if (!writeFailureRecorded) {
      writeFailureRecorded = true;
      reportClientAppError(error);
    }
    const inOverflow = saved !== undefined && overflow.has(saved.key);
    if (!hasOverflowStorage() || !(copy.sent || inOverflow)) return undefined;
    const key = inOverflow ? saved.key : newKey();
    void keepInOverflow(key, raw, inOverflow ? undefined : saved);
    return { key, raw, body };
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
  dropOverflow(saved.key);
  removeStored(saved);
}

function storedCopies(): { key: string; raw: string; copy: StoredCopy }[] {
  const found: { key: string; raw: string; copy: StoredCopy }[] = [];
  const elsewhere = new Set<string>();
  for (const [key, { raw, replaced }] of overflow) {
    const copy = parseCopy(raw);
    if (!copy) continue;
    elsewhere.add(key);
    if (replaced) elsewhere.add(replaced.key);
    found.push({ key, raw, copy });
  }
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PREFIX) || elsewhere.has(key)) continue;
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
    if (overflow.has(key)) {
      void keepInOverflow(key, next.raw);
      continue;
    }
    try {
      localStorage.setItem(key, next.raw);
    } catch (error) {
      reportClientAppError(error);
    }
  }
}
