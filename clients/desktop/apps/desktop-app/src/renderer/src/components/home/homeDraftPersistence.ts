import {
  isChatAttachmentPromptKind,
  type AttachmentMeta,
  type FileReference,
} from '@canopy/desktop-shared/types';
import {
  cloudAccountIdentityKey,
  signedOutBecameGuest,
} from '@canopy/desktop-shared/lib/guest-account';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import { isWebCoreScope, webCoreLocalId } from '@/lib/chat-authority';
import {
  readWebCoreSendReceipt,
  supersedeWebCoreSend,
} from '@/stores/chat/web-core';
import {
  useHomeComposerStore,
  type HomeCloudDestination,
  type HomeComposerMode,
  type HomeKeptDraft,
  type HomeOutboxCard,
  type HomeOutboxEntry,
} from '@/stores/homeComposerStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { getHomeScope } from './homeScope';

const KEY_PREFIX = 'canopy:home-draft:v1:';
const SIGNED_OUT = 'signed-out';

function keyFor(recordOwner: string): string {
  return `${KEY_PREFIX}${recordOwner}`;
}
const WRITE_DELAY_MS = 500;
const RETRY_DELAY_MS = 30_000;

interface DraftSnapshot {
  readonly workspaceId: string | null;
  readonly mode: HomeComposerMode;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly attachments: readonly AttachmentMeta[];
  readonly cloudFileNames: readonly string[];
  readonly scheduledSendDraft?: { readonly runAt: string };
}

interface HomeDraftRecord {
  readonly version: 1;
  readonly owner: string;
  readonly draft?: DraftSnapshot;
  readonly outbox?: readonly HomeOutboxEntry[];
  readonly kept?: readonly HomeKeptDraft[];
}

interface HomeSentDraft {
  readonly workspaceId: string;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly cloudFileNames: readonly string[];
}

let owner: string | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let installed: (() => void) | null = null;
const live = new Map<string, HomeOutboxEntry>();
const checking = new Set<string>();
const unsettled = new Map<string, number>();
const awaitingOwner = new Map<string, HomeOutboxEntry>();
const quiet = new Map<string, HomeOutboxEntry>();
const UNSETTLED_CHECK_DELAYS_MS = [2_000, 10_000, 30_000, 60_000, 120_000];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function destinationOf(value: unknown): HomeCloudDestination | undefined {
  if (!isRecord(value)) return undefined;
  const { projectId, worktreeId, chatId } = value;
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string'
    ? { projectId, worktreeId, chatId }
    : undefined;
}

function fileReferencesOf(value: unknown): FileReference[] | null {
  if (!Array.isArray(value)) return null;
  const references: FileReference[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const { displayPath, absolutePath, repoName, kind, textStart } = item;
    if (typeof displayPath !== 'string' || typeof absolutePath !== 'string')
      return null;
    references.push({
      displayPath,
      absolutePath,
      ...(typeof repoName === 'string' ? { repoName } : {}),
      ...(typeof kind === 'string' ? { kind } : {}),
      ...(typeof textStart === 'number' && Number.isInteger(textStart)
        ? { textStart }
        : {}),
    });
  }
  return references;
}

function attachmentsOf(value: unknown): AttachmentMeta[] | null {
  if (!Array.isArray(value)) return null;
  const attachments: AttachmentMeta[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const { filename, absolutePath, sizeBytes, promptKind } = item;
    if (typeof filename !== 'string' || typeof absolutePath !== 'string')
      return null;
    attachments.push({
      filename,
      absolutePath,
      ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      ...(isChatAttachmentPromptKind(promptKind) ? { promptKind } : {}),
    });
  }
  return attachments;
}

function snapshotOf(value: unknown): DraftSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const { workspaceId, mode, text, cloudFileNames } = value;
  const fileReferences = fileReferencesOf(value.fileReferences);
  const attachments = attachmentsOf(value.attachments);
  const scheduled = value.scheduledSendDraft;
  if (
    (workspaceId !== null && typeof workspaceId !== 'string') ||
    (mode !== 'chat' && mode !== 'pipeline') ||
    typeof text !== 'string' ||
    !strings(cloudFileNames) ||
    fileReferences === null ||
    attachments === null
  )
    return undefined;
  return {
    workspaceId,
    mode,
    text,
    fileReferences,
    attachments,
    cloudFileNames,
    ...(isRecord(scheduled) &&
      typeof scheduled.runAt === 'string' && {
        scheduledSendDraft: { runAt: scheduled.runAt },
      }),
  };
}

function entryOf(value: unknown): HomeOutboxEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { id, userMessageId, workspaceId, text } = value;
  const destination = destinationOf(value.destination);
  const fileReferences = fileReferencesOf(value.fileReferences);
  if (
    typeof id !== 'string' ||
    typeof userMessageId !== 'string' ||
    typeof workspaceId !== 'string' ||
    typeof text !== 'string' ||
    destination === undefined ||
    !isWebCoreScope(destination.projectId) ||
    fileReferences === null
  )
    return undefined;
  return {
    id,
    userMessageId,
    workspaceId,
    destination,
    text,
    fileReferences,
    cloudFileNames: strings(value.cloudFileNames) ? value.cloudFileNames : [],
  };
}

function readRecord(recordOwner: string): HomeDraftRecord | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(keyFor(recordOwner));
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (typeof parsed.owner !== 'string') return null;
  const draft = snapshotOf(parsed.draft);
  const outbox = Array.isArray(parsed.outbox)
    ? parsed.outbox.flatMap((each) => {
        const entry = entryOf(each);
        return entry === undefined ? [] : [entry];
      })
    : [];
  const kept = Array.isArray(parsed.kept)
    ? parsed.kept.flatMap((each): HomeKeptDraft[] => {
        const snapshot = snapshotOf(each);
        const id: unknown = isRecord(each) ? each.id : undefined;
        return snapshot === undefined || typeof id !== 'string'
          ? []
          : [{ id, ...snapshot }];
      })
    : [];
  return recordOf(parsed.owner, { draft, outbox, kept });
}

function ownRecord(): HomeDraftRecord | null {
  if (owner === null) return null;
  const record = readRecord(owner);
  return record?.owner === owner ? record : null;
}

function recordOf(
  recordOwner: string,
  parts: {
    readonly draft?: DraftSnapshot | undefined;
    readonly outbox?: readonly HomeOutboxEntry[] | undefined;
    readonly kept?: readonly HomeKeptDraft[] | undefined;
  },
): HomeDraftRecord {
  return {
    version: 1,
    owner: recordOwner,
    ...(parts.draft === undefined ? {} : { draft: parts.draft }),
    ...(parts.outbox === undefined || parts.outbox.length === 0
      ? {}
      : { outbox: parts.outbox }),
    ...(parts.kept === undefined || parts.kept.length === 0
      ? {}
      : { kept: parts.kept }),
  };
}

function writeRecord(record: HomeDraftRecord): boolean {
  try {
    const key = keyFor(record.owner);
    if (
      record.draft === undefined &&
      record.outbox === undefined &&
      record.kept === undefined
    )
      window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(record));
    return true;
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

function updateRecord(
  change: (record: HomeDraftRecord) => HomeDraftRecord,
): void {
  if (owner === null) return;
  writeRecord(change(ownRecord() ?? { version: 1, owner }));
}

function dropAccountsExcept(...owners: readonly string[]): void {
  const keep = owners.map(keyFor);
  try {
    for (const key of Object.keys(window.localStorage))
      if (key.startsWith(KEY_PREFIX) && !keep.includes(key))
        window.localStorage.removeItem(key);
  } catch (error) {
    reportClientAppError(error);
  }
}

function giveSignedOutDraftsTo(guest: string): boolean {
  const record = readRecord(SIGNED_OUT);
  if (record === null) return true;
  const own = readRecord(guest);
  const { draft, kept = [] } = record;
  const beside =
    draft !== undefined && own?.draft !== undefined
      ? [{ id: crypto.randomUUID(), ...draft }]
      : [];
  return writeRecord(
    recordOf(guest, {
      draft: own?.draft ?? draft,
      outbox: own?.outbox,
      kept: [...(own?.kept ?? []), ...kept, ...beside],
    }),
  );
}

function hasContent(snapshot: DraftSnapshot): boolean {
  return (
    snapshot.text.trim().length > 0 ||
    snapshot.fileReferences.length > 0 ||
    snapshot.attachments.length > 0 ||
    snapshot.cloudFileNames.length > 0
  );
}

function currentSnapshot(): DraftSnapshot {
  const state = useHomeComposerStore.getState();
  const held = state.cloudFiles.map(({ file }) => file.name);
  const toAttach = (state.restoreNotice?.fileNames ?? []).filter(
    (name) => !held.includes(name),
  );
  return {
    workspaceId: state.workspaceId,
    mode: state.mode,
    text: state.text,
    fileReferences: state.fileReferences,
    attachments: state.attachments,
    cloudFileNames: [...held, ...toAttach],
  };
}

function flushHomeDraftWrite(): void {
  if (writeTimer !== null) clearTimeout(writeTimer);
  writeTimer = null;
  const snapshot = currentSnapshot();
  const draft = hasContent(snapshot) ? snapshot : undefined;
  updateRecord((record) => recordOf(record.owner, { ...record, draft }));
}

function scheduleDraftWrite(): void {
  if (writeTimer !== null) clearTimeout(writeTimer);
  writeTimer = setTimeout(flushHomeDraftWrite, WRITE_DELAY_MS);
}

function writeEntry(entry: HomeOutboxEntry): void {
  updateRecord((record) =>
    recordOf(record.owner, {
      ...record,
      outbox: [
        ...(record.outbox ?? []).filter((each) => each.id !== entry.id),
        entry,
      ],
    }),
  );
}

function removeEntry(id: string): void {
  updateRecord((record) =>
    recordOf(record.owner, {
      ...record,
      outbox: (record.outbox ?? []).filter((each) => each.id !== id),
    }),
  );
}

export function noteHomeSendDispatched(send: {
  readonly userMessageId: string;
  readonly destination: HomeCloudDestination;
  readonly message: HomeSentDraft;
  readonly accountEpoch: number;
  readonly commandId?: string;
  readonly replaces?: string;
  readonly leaveNewTask?: () => void;
}): void {
  if (useWorkspaceContextStore.getState().accountEpoch !== send.accountEpoch)
    return;
  const entry: HomeOutboxEntry = {
    id: send.commandId ?? send.userMessageId,
    userMessageId: send.userMessageId,
    workspaceId: send.message.workspaceId,
    destination: send.destination,
    text: send.message.text,
    fileReferences: send.message.fileReferences,
    cloudFileNames: send.message.cloudFileNames,
  };
  live.set(send.userMessageId, entry);
  writeEntry(entry);
  send.leaveNewTask?.();
  flushHomeDraftWrite();
  if (send.replaces !== undefined) dropHomeOutboxEntry(send.replaces);
  show({ entry, state: 'sending' });
}

export function clearHomeSend(userMessageId: string): void {
  const entry = live.get(userMessageId);
  live.delete(userMessageId);
  if (entry === undefined) return;
  removeEntry(entry.id);
  useHomeComposerStore.getState().removeOutboxCard(entry.id);
}

export function keepHomeSendPending(
  userMessageId: string,
  options?: { readonly show?: boolean },
): void {
  const entry = live.get(userMessageId);
  live.delete(userMessageId);
  if (entry === undefined) return;
  if (owner === null) awaitingOwner.set(entry.id, entry);
  if (options?.show === true) {
    show({ entry, state: 'missing' });
    return;
  }
  quiet.set(entry.id, entry);
  useHomeComposerStore.getState().removeOutboxCard(entry.id);
  if (owner !== null) checkUnsettledLater(entry, 0);
}

export function showHomeSendPending(id: string): void {
  const entry = quiet.get(id);
  if (entry === undefined) return;
  quiet.delete(id);
  unsettled.delete(id);
  show({ entry, state: 'missing' });
}

function checkUnsettledLater(entry: HomeOutboxEntry, attempt: number): void {
  const delay = UNSETTLED_CHECK_DELAYS_MS[attempt];
  if (delay === undefined) {
    unsettled.delete(entry.id);
    quiet.delete(entry.id);
    return;
  }
  unsettled.set(entry.id, attempt);
  setTimeout(() => {
    void checkUnsettled(entry, attempt);
  }, delay);
}

async function checkUnsettled(
  entry: HomeOutboxEntry,
  attempt: number,
): Promise<void> {
  if (unsettled.get(entry.id) !== attempt) return;
  const epoch = useWorkspaceContextStore.getState().accountEpoch;
  const outcome = await outcomeOf(entry);
  if (
    unsettled.get(entry.id) !== attempt ||
    useWorkspaceContextStore.getState().accountEpoch !== epoch
  )
    return;
  if (outcome === 'taken') {
    unsettled.delete(entry.id);
    quiet.delete(entry.id);
    removeEntry(entry.id);
    return;
  }
  checkUnsettledLater(entry, attempt + 1);
}

export function returnHomeDraft(draft: {
  readonly workspaceId: string | null;
  readonly mode: HomeComposerMode;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly attachments: readonly AttachmentMeta[];
  readonly scheduledSendDraft?: { readonly runAt: string };
}): void {
  const piece: DraftSnapshot = { ...draft, cloudFileNames: [] };
  if (!hasContent(piece)) return;
  if (
    !hasContent(currentSnapshot()) &&
    scopeKnown() &&
    entersNewTaskHere(piece.workspaceId)
  ) {
    bringIntoNewTask(piece);
    flushHomeDraftWrite();
    return;
  }
  setKept([
    ...useHomeComposerStore.getState().keptDrafts,
    { id: crypto.randomUUID(), ...piece },
  ]);
}

export function dropHomeOutboxEntry(id: string): void {
  unsettled.delete(id);
  quiet.delete(id);
  awaitingOwner.delete(id);
  removeEntry(id);
  useHomeComposerStore.getState().removeOutboxCard(id);
}

function cloudTaskListed(destination: HomeCloudDestination): boolean {
  const worktreeId = webCoreLocalId(destination.worktreeId);
  if (worktreeId === null) return false;
  return (
    cloudCoworkStore
      .getState()
      .tasksByProject[destination.projectId]?.some(
        (task) =>
          task.worktreeId === worktreeId &&
          task.deleted !== true &&
          task.creation !== 'failed',
      ) === true
  );
}

type EntryOutcome = 'taken' | 'refused' | 'not_taken' | 'gone' | 'unknown';

async function outcomeOf(entry: HomeOutboxEntry): Promise<EntryOutcome> {
  const { destination } = entry;
  if (cloudCoworkStore.getState().status !== 'online') return 'unknown';
  if (!cloudTaskListed(destination)) return 'gone';
  return readWebCoreSendReceipt(destination, entry.id);
}

function bringIntoNewTask(piece: DraftSnapshot): void {
  useHomeComposerStore.getState().restoreDraft({
    workspaceId: piece.workspaceId,
    mode: piece.mode,
    text: piece.text,
    fileReferences: piece.fileReferences,
    attachments: piece.attachments,
    notice:
      piece.cloudFileNames.length > 0
        ? { fileNames: piece.cloudFileNames }
        : null,
    ...(piece.scheduledSendDraft && {
      scheduledSendDraft: piece.scheduledSendDraft,
    }),
  });
}

function draftOfEntry(entry: HomeOutboxEntry): DraftSnapshot {
  return {
    workspaceId: entry.workspaceId,
    mode: 'chat',
    text: entry.text,
    fileReferences: entry.fileReferences,
    attachments: [],
    cloudFileNames: entry.cloudFileNames,
  };
}

function entersNewTaskHere(workspaceId: string | null): boolean {
  return workspaceId === null || !getHomeScope().isOutOfScope(workspaceId);
}

function scopeKnown(): boolean {
  return (
    useWorkspaceContextStore.getState().hydrated &&
    useProjectsStore.getState().hasHydratedProjects
  );
}

function comesBackHere(workspaceId: string | null): boolean {
  return scopeKnown() && canMoveIntoNewTask(workspaceId);
}

export function canMoveIntoNewTask(workspaceId: string | null): boolean {
  const state = useHomeComposerStore.getState();
  return (
    !state.isSending &&
    !hasContent(currentSnapshot()) &&
    entersNewTaskHere(workspaceId)
  );
}

function setKept(kept: readonly HomeKeptDraft[]): void {
  updateRecord((record) => recordOf(record.owner, { ...record, kept }));
  useHomeComposerStore.setState({ keptDrafts: kept });
}

export function keepHomeDraftApart(): boolean {
  const piece = currentSnapshot();
  if (!hasContent(piece)) return false;
  setKept([
    ...useHomeComposerStore.getState().keptDrafts,
    { id: crypto.randomUUID(), ...piece },
  ]);
  useHomeComposerStore.getState().setRestoreNotice(null);
  return true;
}

export function moveKeptDraftIntoNewTask(id: string): boolean {
  const kept = useHomeComposerStore.getState().keptDrafts;
  const draft = kept.find((each) => each.id === id);
  if (draft === undefined || !canMoveIntoNewTask(draft.workspaceId))
    return false;
  bringIntoNewTask(draft);
  flushHomeDraftWrite();
  setKept(kept.filter((each) => each.id !== id));
  return true;
}

export function dropKeptDraft(id: string): void {
  setKept(
    useHomeComposerStore.getState().keptDrafts.filter((each) => each.id !== id),
  );
}

export function moveHomeOutboxEntryIntoNewTask(id: string): boolean {
  const card = useHomeComposerStore
    .getState()
    .outboxCards.find(
      (each) => each.entry.id === id && each.state === 'returned',
    );
  if (card === undefined || !canMoveIntoNewTask(card.entry.workspaceId))
    return false;
  bringIntoNewTask(draftOfEntry(card.entry));
  flushHomeDraftWrite();
  removeEntry(id);
  useHomeComposerStore
    .getState()
    .setOutboxCard({ entry: card.entry, state: 'restored' });
  return true;
}

export function outboxCardShowsIn(
  card: HomeOutboxCard,
  workspaceId: string | null,
): boolean {
  return card.state === 'missing' || card.state === 'checking'
    ? card.entry.workspaceId === workspaceId
    : true;
}

function show(card: HomeOutboxCard): void {
  useHomeComposerStore.getState().setOutboxCard(card);
}

function scheduleRetry(): void {
  if (retryTimer !== null) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    checkEarlierSends();
  }, RETRY_DELAY_MS);
}

async function settleEntry(
  entry: HomeOutboxEntry,
): Promise<EntryOutcome | null> {
  if (checking.has(entry.id)) return null;
  checking.add(entry.id);
  const epoch = useWorkspaceContextStore.getState().accountEpoch;
  try {
    const outcome = await outcomeOf(entry);
    if (
      useWorkspaceContextStore.getState().accountEpoch !== epoch ||
      !(ownRecord()?.outbox ?? []).some((each) => each.id === entry.id)
    )
      return null;
    switch (outcome) {
      case 'taken':
        removeEntry(entry.id);
        show({ entry, state: 'sent' });
        break;
      case 'refused':
        show({ entry, state: 'returned' });
        if (scopeKnown()) moveHomeOutboxEntryIntoNewTask(entry.id);
        break;
      case 'not_taken':
        show({ entry, state: 'missing' });
        break;
      case 'gone':
        show({ entry, state: 'missing', taskGone: true });
        break;
      case 'unknown':
        show({ entry, state: 'checking' });
        scheduleRetry();
        break;
    }
    return outcome;
  } finally {
    checking.delete(entry.id);
  }
}

export async function stillMissingBeforeSendAgain(
  entry: HomeOutboxEntry,
): Promise<'missing' | 'gone' | 'settled' | 'unknown'> {
  const outcome = await settleEntry(entry);
  if (outcome === 'not_taken') return 'missing';
  if (outcome === 'gone') return 'gone';
  if (outcome === 'unknown' || outcome === null) {
    if (outcome === 'unknown') show({ entry, state: 'missing' });
    return 'unknown';
  }
  return 'settled';
}

export async function supersedeHomeOutboxEntry(
  entry: HomeOutboxEntry,
): Promise<'superseded' | 'settled' | 'gone' | 'unfenced' | 'unknown'> {
  const epoch = useWorkspaceContextStore.getState().accountEpoch;
  const outcome = await supersedeWebCoreSend(entry.destination, entry.id);
  if (useWorkspaceContextStore.getState().accountEpoch !== epoch)
    return 'unknown';
  switch (outcome) {
    case 'applied':
      useHomeComposerStore.setState({ sendAgainMayDuplicate: false });
      removeEntry(entry.id);
      show({ entry, state: 'sent' });
      return 'settled';
    case 'superseded':
      useHomeComposerStore.setState({ sendAgainMayDuplicate: false });
      return cloudTaskListed(entry.destination) ? 'superseded' : 'gone';
    case 'unfenced':
      useHomeComposerStore.setState({ sendAgainMayDuplicate: true });
      return 'unfenced';
    case 'chatUnfenced':
      useHomeComposerStore.setState((state) => ({
        sendAgainMayDuplicateChats: state.sendAgainMayDuplicateChats.includes(
          entry.destination.chatId,
        )
          ? state.sendAgainMayDuplicateChats
          : [...state.sendAgainMayDuplicateChats, entry.destination.chatId],
      }));
      return 'unfenced';
    case 'gone':
    case 'unknown':
      return outcome;
  }
}

function checkEarlierSends(options?: { readonly missing?: boolean }): void {
  const cards = useHomeComposerStore.getState().outboxCards;
  const liveIds = new Set([
    ...[...live.values()].map((entry) => entry.id),
    ...unsettled.keys(),
  ]);
  for (const entry of ownRecord()?.outbox ?? []) {
    if (liveIds.has(entry.id)) continue;
    const card = cards.find((each) => each.entry.id === entry.id);
    if (
      card === undefined ||
      card.state === 'checking' ||
      (options?.missing === true && card.state === 'missing')
    )
      void settleEntry(entry);
  }
}

function bringKeptIntoNewTask(): void {
  const kept = useHomeComposerStore.getState().keptDrafts;
  const index = kept.findIndex((each) => comesBackHere(each.workspaceId));
  const piece = kept[index];
  if (piece === undefined) return;
  bringIntoNewTask(piece);
  flushHomeDraftWrite();
  setKept(kept.filter((_, each) => each !== index));
}

function restoreEarlierRun(alreadyShown = false): void {
  const record = ownRecord();
  const draft = record?.draft;
  const saved = record?.kept ?? [];
  const savedIds = new Set(saved.map((each) => each.id));
  const kept: HomeKeptDraft[] = [
    ...saved,
    ...useHomeComposerStore
      .getState()
      .keptDrafts.filter((each) => !savedIds.has(each.id)),
  ];
  if (draft !== undefined && hasContent(draft)) {
    if (comesBackHere(draft.workspaceId)) bringIntoNewTask(draft);
    else kept.push({ id: crypto.randomUUID(), ...draft });
  }
  flushHomeDraftWrite();
  setKept(kept);
  if (!alreadyShown) bringKeptIntoNewTask();
  for (const entry of live.values()) writeEntry(entry);
  const waited = [...awaitingOwner.values()];
  awaitingOwner.clear();
  for (const entry of waited) {
    writeEntry(entry);
    const card = useHomeComposerStore
      .getState()
      .outboxCards.find((each) => each.entry.id === entry.id);
    if (card === undefined) checkUnsettledLater(entry, 0);
  }
  checkEarlierSends();
}

async function resolveOwner(isCurrent: () => boolean): Promise<string | null> {
  const load = window.api?.loadCanopyCloudAccount;
  if (typeof load !== 'function') return null;
  try {
    const account = await load();
    if (account.read !== undefined && account.read !== 'ok') return null;
    const identity = cloudAccountIdentityKey(account);
    if (identity !== null) return identity;
    if (!account.hasApiKey) return SIGNED_OUT;
    if (isCurrent()) dropAccountsExcept();
    return null;
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

export function installHomeDraftPersistence(): () => void {
  if (installed !== null) return installed;
  let active = true;
  const flushOnHide = (): void => {
    flushHomeDraftWrite();
  };
  window.addEventListener('pagehide', flushOnHide);
  window.addEventListener('beforeunload', flushOnHide);
  const stopDraft = useHomeComposerStore.subscribe((state, previous) => {
    if (
      state.text !== previous.text ||
      state.fileReferences !== previous.fileReferences ||
      state.attachments !== previous.attachments ||
      state.cloudFiles !== previous.cloudFiles ||
      state.workspaceId !== previous.workspaceId ||
      state.mode !== previous.mode ||
      state.restoreNotice !== previous.restoreNotice
    )
      scheduleDraftWrite();
  });
  let accountUnread = false;
  const adoptSignedOut = (): void => {
    if (
      !accountUnread ||
      owner !== null ||
      useWorkspaceContextStore.getState().messageOwner !== SIGNED_OUT
    )
      return;
    owner = SIGNED_OUT;
    restoreEarlierRun();
  };
  const begin = (from: {
    readonly signedOut: boolean;
    readonly alreadyShown: boolean;
  }): void => {
    const epoch = useWorkspaceContextStore.getState().accountEpoch;
    const isCurrent = (): boolean =>
      active && useWorkspaceContextStore.getState().accountEpoch === epoch;
    accountUnread = false;
    void resolveOwner(isCurrent).then((resolved) => {
      if (!isCurrent()) return;
      if (resolved === null) {
        accountUnread = true;
        adoptSignedOut();
        return;
      }
      const takesDraft =
        from.signedOut && signedOutBecameGuest(SIGNED_OUT, resolved);
      if (from.alreadyShown && !takesDraft) return;
      const movesDraft = takesDraft && !from.alreadyShown;
      if (movesDraft) dropAccountsExcept(resolved, SIGNED_OUT);
      if (!movesDraft || giveSignedOutDraftsTo(resolved))
        dropAccountsExcept(resolved);
      owner = resolved;
      restoreEarlierRun(from.alreadyShown);
    });
  };
  const stopAccount = useWorkspaceContextStore.subscribe((state, previous) => {
    if (state.accountEpoch === previous.accountEpoch) {
      adoptSignedOut();
      return;
    }
    const signedOut = signedOutBecameGuest(
      previous.messageOwner,
      state.messageOwner,
    );
    const alreadyShown = signedOut && owner === SIGNED_OUT;
    if (alreadyShown) flushHomeDraftWrite();
    if (writeTimer !== null) clearTimeout(writeTimer);
    writeTimer = null;
    owner = null;
    live.clear();
    unsettled.clear();
    quiet.clear();
    awaitingOwner.clear();
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    begin({ signedOut, alreadyShown });
  });
  let waitingForScope = !scopeKnown();
  const onScope = (): void => {
    if (!waitingForScope || !scopeKnown()) return;
    waitingForScope = false;
    if (owner !== null) bringKeptIntoNewTask();
  };
  const stopProjects = useProjectsStore.subscribe(onScope);
  const stopContext = useWorkspaceContextStore.subscribe(onScope);
  const stopCloud = cloudCoworkStore.subscribe((state, previous) => {
    if (state.status === 'online' && previous.status !== 'online')
      checkEarlierSends({ missing: true });
  });
  begin({ signedOut: true, alreadyShown: false });
  installed = (): void => {
    active = false;
    window.removeEventListener('pagehide', flushOnHide);
    window.removeEventListener('beforeunload', flushOnHide);
    stopDraft();
    stopAccount();
    stopProjects();
    stopContext();
    stopCloud();
    if (writeTimer !== null) clearTimeout(writeTimer);
    if (retryTimer !== null) clearTimeout(retryTimer);
    writeTimer = null;
    retryTimer = null;
    owner = null;
    live.clear();
    unsettled.clear();
    quiet.clear();
    awaitingOwner.clear();
    checking.clear();
    installed = null;
  };
  return installed;
}
