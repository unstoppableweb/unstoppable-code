import { settleTryItLaunch } from '@/lib/try-it/try-it-launch-store';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';

export type GuestDraftTarget =
  | { readonly kind: 'new-task' }
  | { readonly kind: 'chat'; readonly chatId: string };

export interface GuestDraftSnapshot {
  readonly savedId?: string;
  readonly target: GuestDraftTarget;
  readonly text: string;
  readonly fileReferences: readonly SerializedFileReference[];
  readonly autoSend?: boolean;
  readonly awaitFunding?: true;
  readonly modelId?: string;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly destination?: 'cloud';
  readonly tryItLaunch?: GuestDraftTryItLaunch;
}

export interface GuestDraftTryItLaunch {
  readonly intent?: 'stage-draft';
  readonly capabilityName?: string;
  readonly editorAccepted?: boolean;
  readonly draftCleared?: boolean;
  readonly storageKey: string;
  readonly requestId: string;
  readonly accountKey?: string;
  readonly chatId?: string;
  readonly workspaceLocalId?: string;
  readonly continuationSourceChatId?: string;
  readonly harnessSupport?: TryItCloudHarnessSupport;
}

export interface TryItCloudHarnessSupport {
  readonly claude: boolean;
  readonly codex: boolean;
}

function parseHarnessSupport(
  value: unknown,
): TryItCloudHarnessSupport | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record: Record<string, unknown> = { ...value };
  return typeof record.claude === 'boolean' && typeof record.codex === 'boolean'
    ? { claude: record.claude, codex: record.codex }
    : undefined;
}

interface StoredGuestDraft extends GuestDraftSnapshot {
  readonly version: 1;
  readonly savedAtMs: number;
}

const STORED_VERSION = 1;

export const PENDING_SEND_TTL_MS = 24 * 60 * 60 * 1000;

function isStoredDraftExpired(
  stored: StoredGuestDraft,
  nowMs: number,
): boolean {
  if (stored.tryItLaunch !== undefined) return false;
  return nowMs - stored.savedAtMs > PENDING_SEND_TTL_MS;
}

export function guestDraftStorageKey(sessionId: string): string {
  return `portal:guest-draft:${sessionId}`;
}

function isSerializedFileReference(
  value: unknown,
): value is SerializedFileReference {
  if (typeof value !== 'object' || value === null) return false;
  const record: Record<string, unknown> = { ...value };
  return (
    typeof record.displayPath === 'string' &&
    typeof record.absolutePath === 'string' &&
    (record.repoName === undefined || typeof record.repoName === 'string') &&
    (record.kind === undefined || typeof record.kind === 'string') &&
    (record.textStart === undefined ||
      (typeof record.textStart === 'number' &&
        Number.isFinite(record.textStart)))
  );
}

function parseTarget(value: unknown): GuestDraftTarget | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  if (record.kind === 'new-task') return { kind: 'new-task' };
  if (record.kind === 'chat' && typeof record.chatId === 'string') {
    return { kind: 'chat', chatId: record.chatId };
  }
  return null;
}

function parseStoredDraft(raw: string): StoredGuestDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record: Record<string, unknown> = { ...parsed };
  if (record.version !== STORED_VERSION) return null;
  const target = parseTarget(record.target);
  if (!target) return null;
  if (typeof record.text !== 'string') return null;
  const autoSend = record.autoSend === true;
  const modelId =
    typeof record.modelId === 'string' && record.modelId.length > 0
      ? record.modelId
      : undefined;
  if (
    typeof record.savedAtMs !== 'number' ||
    !Number.isFinite(record.savedAtMs)
  )
    return null;
  const fileReferences = Array.isArray(record.fileReferences)
    ? record.fileReferences.filter(isSerializedFileReference)
    : [];
  const selections =
    record.pluginSelections === undefined
      ? undefined
      : parsePluginSelectionsInput(record.pluginSelections);
  const tryItLaunch = parseTryItLaunch(record.tryItLaunch);
  return {
    version: STORED_VERSION,
    ...(typeof record.savedId === 'string' ? { savedId: record.savedId } : {}),
    target,
    text: record.text,
    fileReferences,
    ...(autoSend &&
    (record.pluginSelections === undefined || selections?.ok) &&
    (record.tryItLaunch === undefined || tryItLaunch !== undefined)
      ? { autoSend: true }
      : {}),
    ...(record.awaitFunding === true ? { awaitFunding: true } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(selections?.ok ? { pluginSelections: selections.selections } : {}),
    ...(record.destination === 'cloud' ? { destination: 'cloud' } : {}),
    ...(tryItLaunch ? { tryItLaunch } : {}),
    savedAtMs: record.savedAtMs,
  };
}

function parseTryItLaunch(value: unknown): GuestDraftTryItLaunch | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record: Record<string, unknown> = { ...value };
  const harnessSupport = parseHarnessSupport(record.harnessSupport);
  return typeof record.storageKey === 'string' &&
    typeof record.requestId === 'string'
    ? {
        ...(record.intent === 'stage-draft'
          ? { intent: 'stage-draft' as const }
          : {}),
        ...(typeof record.capabilityName === 'string'
          ? { capabilityName: record.capabilityName }
          : {}),
        ...(record.editorAccepted === true ? { editorAccepted: true } : {}),
        ...(record.draftCleared === true ? { draftCleared: true } : {}),
        storageKey: record.storageKey,
        requestId: record.requestId,
        ...(typeof record.accountKey === 'string'
          ? { accountKey: record.accountKey }
          : {}),
        ...(typeof record.chatId === 'string' ? { chatId: record.chatId } : {}),
        ...(typeof record.workspaceLocalId === 'string'
          ? { workspaceLocalId: record.workspaceLocalId }
          : {}),
        ...(typeof record.continuationSourceChatId === 'string' &&
        record.continuationSourceChatId.length > 0
          ? { continuationSourceChatId: record.continuationSourceChatId }
          : {}),
        ...(harnessSupport ? { harnessSupport } : {}),
      }
    : undefined;
}

function tryItFields(
  draft: Pick<
    GuestDraftSnapshot,
    'pluginSelections' | 'destination' | 'tryItLaunch'
  >,
): Pick<
  GuestDraftSnapshot,
  'pluginSelections' | 'destination' | 'tryItLaunch'
> {
  return {
    ...(draft.pluginSelections !== undefined
      ? { pluginSelections: draft.pluginSelections }
      : {}),
    ...(draft.destination === 'cloud' ? { destination: 'cloud' } : {}),
    ...(draft.tryItLaunch !== undefined
      ? { tryItLaunch: draft.tryItLaunch }
      : {}),
  };
}

export function peekPendingGuestSend(
  sessionId: string,
): { readonly tryItRequestId: string | null } | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
  } catch {
    return null;
  }
  const stored = raw ? parseStoredDraft(raw) : null;
  if (
    !stored ||
    (stored.autoSend !== true && stored.tryItLaunch === undefined) ||
    isStoredDraftExpired(stored, Date.now())
  ) {
    return null;
  }
  return { tryItRequestId: stored.tryItLaunch?.requestId ?? null };
}

export function hasRecoverableGuestDraft(sessionId: string): boolean | null {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
    const stored = raw ? parseStoredDraft(raw) : null;
    if (raw && !stored) return null;
    return (
      stored !== null &&
      !isStoredDraftExpired(stored, Date.now()) &&
      (stored.text.trim().length > 0 || stored.fileReferences.length > 0)
    );
  } catch {
    return null;
  }
}

export function writeGuestDraft(
  sessionId: string,
  snapshot: GuestDraftSnapshot,
): boolean {
  if (typeof window === 'undefined') return false;
  const savedId = snapshot.savedId ?? globalThis.crypto?.randomUUID?.();
  return storeGuestDraft(sessionId, { ...snapshot, savedId }, Date.now());
}

function storeGuestDraft(
  sessionId: string,
  snapshot: GuestDraftSnapshot,
  savedAtMs: number,
): boolean {
  const stored: StoredGuestDraft = {
    version: STORED_VERSION,
    savedId: snapshot.savedId,
    target: snapshot.target,
    text: snapshot.text,
    fileReferences: snapshot.fileReferences,
    ...(snapshot.autoSend === true ? { autoSend: true } : {}),
    ...(snapshot.awaitFunding === true ? { awaitFunding: true } : {}),
    ...(snapshot.modelId !== undefined ? { modelId: snapshot.modelId } : {}),
    ...tryItFields(snapshot),
    ...(snapshot.tryItLaunch?.intent === 'stage-draft' &&
    snapshot.text.trim().length === 0 &&
    snapshot.fileReferences.length === 0
      ? { tryItLaunch: { ...snapshot.tryItLaunch, draftCleared: true } }
      : {}),
    savedAtMs,
  };
  try {
    window.localStorage.setItem(
      guestDraftStorageKey(sessionId),
      JSON.stringify(stored),
    );
    publishGuestDraft(sessionId);
    return true;
  } catch {
    return false;
  }
}

export function clearGuestDraft(sessionId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(guestDraftStorageKey(sessionId));
    publishGuestDraft(sessionId);
  } catch {}
}

const GUEST_DRAFT_CHANGE_EVENT = 'canopy:guest-draft-change';

function publishGuestDraft(sessionId: string): void {
  window.dispatchEvent(
    new CustomEvent(GUEST_DRAFT_CHANGE_EVENT, { detail: sessionId }),
  );
}

export function subscribeGuestDraft(
  sessionId: string,
  listener: () => void,
): () => void {
  const onLocal = (event: Event): void => {
    if (event instanceof CustomEvent && event.detail === sessionId) listener();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === guestDraftStorageKey(sessionId))
      listener();
  };
  window.addEventListener(GUEST_DRAFT_CHANGE_EVENT, onLocal);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(GUEST_DRAFT_CHANGE_EVENT, onLocal);
    window.removeEventListener('storage', onStorage);
  };
}

function targetsMatch(a: GuestDraftTarget, b: GuestDraftTarget): boolean {
  if (a.kind === 'new-task') return b.kind === 'new-task';
  return b.kind === 'chat' && a.chatId === b.chatId;
}

export function takeGuestDraft(
  sessionId: string,
  expected?: GuestDraftTarget,
  owner?: { accountKey: string | undefined },
): GuestDraftSnapshot | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
  } catch {
    return null;
  }
  if (!raw) return null;
  const stored = parseStoredDraft(raw);
  if (!stored || isStoredDraftExpired(stored, Date.now())) {
    clearGuestDraft(sessionId);
    if (stored?.awaitFunding === true && stored.autoSend === true)
      recordPaidSendAction({
        name: 'paid_send:prompt_cancel',
        payload: { reason: 'expired', surface: 'handoff' },
      });
    return null;
  }
  if (expected && !targetsMatch(stored.target, expected)) return null;
  if (
    stored.tryItLaunch &&
    owner &&
    (!owner.accountKey || stored.tryItLaunch.accountKey !== owner.accountKey)
  )
    return null;
  if (stored.tryItLaunch) {
    if (
      !writeGuestDraft(sessionId, {
        ...stored,
        autoSend: Boolean(
          stored.autoSend === true &&
          stored.tryItLaunch.accountKey &&
          stored.tryItLaunch.chatId,
        ),
      })
    )
      return null;
  } else if (stored.awaitFunding === true && stored.autoSend === true) {
  } else {
    clearGuestDraft(sessionId);
  }
  return {
    savedId: stored.savedId,
    target: stored.target,
    text: stored.text,
    fileReferences: stored.fileReferences,
    ...(stored.autoSend === true && stored.tryItLaunch === undefined
      ? { autoSend: true }
      : {}),
    ...(stored.awaitFunding === true ? { awaitFunding: true } : {}),
    ...(stored.modelId !== undefined ? { modelId: stored.modelId } : {}),
    ...tryItFields(stored),
  };
}

export function claimPendingGuestSend(sessionId: string): boolean {
  if (typeof window === 'undefined') return false;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
  } catch {
    return false;
  }
  const stored = raw ? parseStoredDraft(raw) : null;
  if (
    !stored ||
    isStoredDraftExpired(stored, Date.now()) ||
    stored.tryItLaunch !== undefined ||
    stored.awaitFunding !== true ||
    stored.autoSend !== true
  )
    return false;
  if (
    !storeGuestDraft(
      sessionId,
      { ...stored, autoSend: false },
      stored.savedAtMs,
    )
  )
    clearGuestDraft(sessionId);
  return true;
}

export function peekGuestDraft(sessionId: string): GuestDraftSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
    const draft = raw ? parseStoredDraft(raw) : null;
    return draft && !isStoredDraftExpired(draft, Date.now()) ? draft : null;
  } catch {
    return null;
  }
}

export function cancelSavedGuestSend(
  sessionId: string,
  savedId: string | undefined,
): void {
  const stored = peekGuestDraft(sessionId);
  if (stored === null || stored.savedId !== savedId) return;
  if (savedId === undefined) claimPendingGuestSend(sessionId);
  else clearGuestDraft(sessionId);
}

export function acknowledgeGuestTryItDraft(
  sessionId: string,
  requestId: string,
): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
    const stored = raw ? parseStoredDraft(raw) : null;
    if (stored?.tryItLaunch?.requestId === requestId)
      clearGuestDraft(sessionId);
  } catch {}
}

export function bindGuestTryItWorkspace(
  sessionId: string,
  launch: GuestDraftTryItLaunch,
  workspaceLocalId: string,
): GuestDraftTryItLaunch {
  const bound = { ...launch, workspaceLocalId };
  const raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
  const stored = raw ? parseStoredDraft(raw) : null;
  if (
    !stored ||
    stored.tryItLaunch?.requestId !== launch.requestId ||
    (launch.workspaceLocalId && launch.workspaceLocalId !== workspaceLocalId) ||
    !writeGuestDraft(sessionId, { ...stored, tryItLaunch: bound })
  ) {
    throw new Error('Your saved chat could not be restored. Try again.');
  }
  return bound;
}

export function acknowledgeGuestTryItReceipt(
  sessionId: string,
  requestId: string,
  accountKey: string | undefined,
): void {
  if (!accountKey || typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(guestDraftStorageKey(sessionId));
    const draft = raw ? parseStoredDraft(raw) : null;
    const launch = draft?.tryItLaunch;
    if (
      !launch ||
      launch.requestId !== requestId ||
      launch.accountKey !== accountKey
    )
      return;
    settleTryItLaunch(launch, 'completed');
    acknowledgeGuestTryItDraft(sessionId, requestId);
  } catch {}
}
