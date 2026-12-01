import { settleTryItLaunch } from '@/lib/try-it/try-it-launch-store';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';

/**
 * Which composer a stashed draft belongs to. `new-task` is the New Task view's
 * composer; `chat` is the shared chat panel for one specific chat, so a restore
 * cannot leak a draft into a sibling conversation.
 */
export type GuestDraftTarget =
  | { readonly kind: 'new-task' }
  | { readonly kind: 'chat'; readonly chatId: string };

/**
 * What the composer had in it at the moment a guest reached for an attachment.
 *
 * Binary files are deliberately absent, and nothing is lost by that: the guest
 * gate intercepts *before* the file is staged, so at the moment we navigate to
 * sign-in there is no `File` in flight — only typed text and `@`-mention pills.
 */
export interface GuestDraftSnapshot {
  readonly target: GuestDraftTarget;
  readonly text: string;
  readonly fileReferences: readonly SerializedFileReference[];
  /**
   * The draft is a send that already happened, not composer contents to
   * restore. The pre-session composer writes this when the guest presses send
   * and we navigate into the real chat shell: the far side routes it into the
   * queued-draft flusher so it sends itself, rather than dropping the text back
   * into an empty box for the guest to press send a second time.
   *
   * Absent (or `false`) is the original sign-in stash, which must stay in the
   * composer for the guest to review and send themselves.
   */
  readonly autoSend?: boolean;
  /**
   * The send waits on sign-in and, with `autoSend`, on a funded balance
   * (CAN-4769), so the take leaves it in place for
   * {@link claimPendingGuestSend}. Every draft keeps for
   * {@link PENDING_SEND_TTL_MS}, so this flag no longer changes the lifetime.
   */
  readonly awaitFunding?: true;
  /**
   * Model the guest picked in the pre-session composer. Model choice there is
   * local composer state with no session behind it, so without carrying it the
   * selection silently reverts to the catalog default across the navigation.
   */
  readonly modelId?: string;
  /**
   * Capabilities the send selects (detail-page Try it, CAN-4359), including
   * catalog identities that are not installed yet.
   */
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  /** The send must start a cloud chat, never a paired desktop's. */
  readonly destination?: 'cloud';
  /** The Try it launch this send belongs to, acknowledged once submitted. */
  readonly tryItLaunch?: GuestDraftTryItLaunch;
}

/** Identifies one Try it launch record; see `try-it-launch-store`. */
export interface GuestDraftTryItLaunch {
  readonly intent?: 'stage-draft';
  readonly capabilityName?: string;
  readonly editorAccepted?: boolean;
  /** The user cleared this starter; later typing is a new editable draft. */
  readonly draftCleared?: boolean;
  readonly storageKey: string;
  readonly requestId: string;
  /** Better Auth owner; absent legacy launches must not auto-restore. */
  readonly accountKey?: string;
  readonly chatId?: string;
  readonly workspaceLocalId?: string;
  /** Sign-in continuation handoff; readiness must be checked before auto-send. */
  readonly continuationSourceChatId?: string;
  /**
   * Harnesses the capability supports, when not all of them; `/chat` starts
   * the chat on a supported one (`resolveTryItModelId`).
   */
  readonly harnessSupport?: TryItCloudHarnessSupport;
}

/** The detail page's Claude and Codex Harness rows. */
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

/**
 * How long any stashed draft stays restorable, a sign-in stash or a send
 * waiting on sign-in and a purchase. Sign-up, account approval and checkout
 * all fit inside it, and a draft older than a day comes back as a clean
 * composer rather than a fragment the person no longer recognises.
 */
export const PENDING_SEND_TTL_MS = 24 * 60 * 60 * 1000;

/** Try it launches never age out here; their launch record owns expiry. */
function isStoredDraftExpired(
  stored: StoredGuestDraft,
  nowMs: number,
): boolean {
  if (stored.tryItLaunch !== undefined) return false;
  return nowMs - stored.savedAtMs > PENDING_SEND_TTL_MS;
}

/**
 * Keyed by the Chat shell session constant (`CHAT_SHELL_SESSION_ID`), not the
 * auth session: signing in *replaces* the guest's identity, so anything keyed
 * to the anonymous session would be unreadable on the far side of the very
 * navigation this exists to survive.
 */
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
    // A half-written or hand-edited entry is not worth surfacing; the draft is
    // a convenience, and a clean composer is the safe fallback.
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
    target,
    text: record.text,
    fileReferences,
    // Both are additive: a draft stored by an older build simply reads back
    // without them, which is the pre-existing sign-in-restore behavior.
    ...(autoSend &&
    (record.pluginSelections === undefined || selections?.ok) &&
    (record.tryItLaunch === undefined || tryItLaunch !== undefined)
      ? { autoSend: true }
      : {}),
    ...(record.awaitFunding === true ? { awaitFunding: true } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    // Malformed selections drop the selection, not the draft.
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

/** The Try it fields a draft carries, spread onto a snapshot only when set. */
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

/**
 * The send waiting in storage for `/chat`, read without consuming it: `null`
 * when none is, otherwise the Try it request it belongs to, or `null` inside
 * for an ordinary send.
 */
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

/** Protect ordinary editable drafts as well as sends from a Try it overwrite. */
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
    // Unknown storage cannot safely be overwritten.
    return null;
  }
}

/**
 * Stash the composer contents ahead of a navigation that would otherwise lose
 * them.
 *
 * Two writers, both one-shot, both consumed by the same {@link takeGuestDraft}
 * so they cannot stack:
 *
 * - **Sign-in stash** (`autoSend` absent). Called only when the guest actually
 *   activates "Sign in" — never when the prompt merely opens — so dismissing
 *   the prompt cannot leave a stale draft behind to ambush the next visit.
 * - **Send handoff** (`autoSend: true`). The pre-session composer's send, which
 *   navigates into the real chat shell. The guest already pressed send, so the
 *   far side must send it rather than re-present it. With `awaitFunding` it
 *   waits on sign-in and a funded balance first.
 */
export function writeGuestDraft(
  sessionId: string,
  snapshot: GuestDraftSnapshot,
): boolean {
  if (typeof window === 'undefined') return false;
  return storeGuestDraft(sessionId, snapshot, Date.now());
}

function storeGuestDraft(
  sessionId: string,
  snapshot: GuestDraftSnapshot,
  savedAtMs: number,
): boolean {
  const stored: StoredGuestDraft = {
    version: STORED_VERSION,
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
    // Sign-in callers deliberately ignore this result so blocked storage never
    // blocks authentication. Send handoffs require it so they can keep the
    // composer mounted instead of navigating away without the draft.
    return false;
  }
}

/** Drop any stashed draft for this session. */
export function clearGuestDraft(sessionId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(guestDraftStorageKey(sessionId));
    publishGuestDraft(sessionId);
  } catch {
    // Nothing actionable — the draft is already effectively unreachable.
  }
}

const GUEST_DRAFT_CHANGE_EVENT = 'canopy:guest-draft-change';

function publishGuestDraft(sessionId: string): void {
  window.dispatchEvent(
    new CustomEvent(GUEST_DRAFT_CHANGE_EVENT, { detail: sessionId }),
  );
}

/** Draft changes in this document and other tabs share one subscription. */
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

/**
 * Read the stashed draft and delete it in the same breath, so a restore happens
 * exactly once. Returns `null` when there is nothing to restore, when the entry
 * is unparseable, or when it aged out past {@link PENDING_SEND_TTL_MS}.
 *
 * Pass `expected` when the caller only wants its own composer's draft. A draft
 * addressed to a different composer is then left in place rather than consumed,
 * which is load-bearing: sign-in returns the guest to `/chat`, which lands on
 * the New Task view, so New Task always mounts before the chat panel does. A
 * take that consumed unconditionally would let New Task swallow and discard a
 * chat-addressed draft on the way past, and the chat composer would never see
 * it. Whatever is left over still ages out on {@link PENDING_SEND_TTL_MS}.
 *
 * A send that waits on funding (`awaitFunding` with `autoSend`) is the one
 * non-Try-it exception to clearing: the take returns it with `autoSend` and
 * leaves the entry untouched. The caller settles it with
 * {@link claimPendingGuestSend} once the balance check answers, so a view that
 * remounts during that check resumes the send instead of losing it.
 */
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
  // Unreadable or aged out: drop it either way, so a poisoned entry cannot sit
  // in storage failing every reader until the TTL lapses.
  if (!stored || isStoredDraftExpired(stored, Date.now())) {
    clearGuestDraft(sessionId);
    // A send that waited on sign-in and a purchase past the draft lifetime
    // is dropped unsent: the funnel counts it (CAN-7493).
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
    // Keep a recoverable draft until submission is acknowledged. A refresh
    // may restore it for inspection, but cannot auto-send an uncertain turn.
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
    // Left for `claimPendingGuestSend`, which consumes the auto-send flag.
  } else {
    clearGuestDraft(sessionId);
  }
  return {
    target: stored.target,
    text: stored.text,
    fileReferences: stored.fileReferences,
    // Spread rather than always-present: the two handoff fields are absent by
    // construction for a sign-in stash, and `autoSend: false` on the restored
    // snapshot would read as a deliberate "do not send" rather than as "this
    // was never a send".
    ...(stored.autoSend === true && stored.tryItLaunch === undefined
      ? { autoSend: true }
      : {}),
    ...(stored.awaitFunding === true ? { awaitFunding: true } : {}),
    ...(stored.modelId !== undefined ? { modelId: stored.modelId } : {}),
    ...tryItFields(stored),
  };
}

/**
 * Claim a taken funding-wait send (CAN-4769): consume its `autoSend` flag and
 * leave an editable stash with the original `savedAtMs`, so a reload or a
 * second tab restores the text without sending it again. Returns `false` when
 * nothing is left to claim (another tab or an earlier mount claimed it, or the
 * entry is gone), in which case the caller must not send.
 *
 * Synchronous read-rewrite, so of two tabs racing on the same entry at most
 * one claims it. If the stash cannot be written the entry is cleared, so the
 * flag still cannot fire twice.
 */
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

/** Non-consuming read used to check conflicts before a continuation handoff. */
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

/** Acknowledgement cannot remove a newer draft that occupies the same slot. */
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
  } catch {
    // Keeping the draft blocks a duplicate launch; never assume acknowledgement.
  }
}

/** Bind a launch to its first cloud destination before create can reach it. */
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

/** A canonical cloud turn receipt, never chat creation, completes Try it. */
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
  } catch {
    /* Keep the recoverable draft when its receipt cannot be applied. */
  }
}
