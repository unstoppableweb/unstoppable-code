import {
  CanopyOperationError,
  canopyInternalError,
} from '@canopy/core-runtime/runtime/errors';
import { withSavedRemoteSelectionFields } from '@canopy/desktop-shared/lib/chat-plugin-selections-merge';
import {
  pluginSelectionsEqual,
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { markStagedTimeUnknown } from '@canopy/desktop-shared/lib/staged-send-time';
import type {
  ChatStateChangedEvent,
  ChatStateSnapshot,
  ChatTabMetadataPatch,
  ChatTabPluginSelections,
  ChatUpdatePluginsRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  isChatTabPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { noteWindowSendTime } from '../lib/unknown-send-time';
import type {
  HostedTurnField,
  HostedTurnSettings,
  ShownFile,
} from './daemon-chat-hosted-turn-settings';
import { mapWithConcurrency } from '../lib/concurrency';
import {
  answerTabFields,
  hasNoPluginPicks,
  isChatTabFieldRead,
} from './daemon-chat-tab-fields';
import {
  isDaemonRoutableCaller,
  isMainFeatureChatCaller,
} from './daemon-routable-caller';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { planRefusalsFor } from './window-plan-refusals';

type StoredSettingsReader = (
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly fileTab?: true;
  },
  options: { readonly timeoutMs?: number; readonly askOnce: true },
) => Promise<HostedTurnSettings>;

export interface ChatStateView {
  readonly tabsOnly?: boolean;
}

const WINDOW_FIELDS = [
  'pluginSelections',
  'disabledGlobalPluginSelections',
  'inheritedPluginDefaultsVersion',
  'deferredToolsAllowed',
  'selectedRepoId',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'scheduledSendDraft',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'latestRevisionNumber',
] as const satisfies readonly HostedTurnField[];
type WindowField = (typeof WINDOW_FIELDS)[number];

const FILE_FIELDS = [
  'filePath',
  'fileViewMode',
  'fileDiffContext',
] as const satisfies readonly (keyof ShownFile)[];

function readsForPairedWindow(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.grants.includes('core.chat.read') &&
    (typeof remoteBridgeOfCaller(caller)?.bridgeId === 'number' ||
      isMainFeatureChatCaller(caller, 'paired-chat-reads'))
  );
}
type WindowSettings = Pick<
  Partial<PersistedChatTab>,
  WindowField | 'terminalPlanDeliveries'
>;

const PLAN_REVIEW_SIGNS = [
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'trackedPlanId',
  'latestRevisionNumber',
  'planMode',
  'proposalMode',
] as const satisfies readonly (keyof ChatTabMetadataPatch)[];

const isWindowField = (field: HostedTurnField): field is WindowField =>
  WINDOW_FIELDS.some((candidate) => candidate === field);

export const MAX_WINDOW_SETTINGS_READS = 16;
const READ_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 300;

let running = 0;
const waiting: (() => void)[] = [];

async function withReadSlot<T>(read: () => Promise<T>): Promise<T> {
  if (running >= MAX_WINDOW_SETTINGS_READS)
    await new Promise<void>((resolve) => waiting.push(resolve));
  else running += 1;
  try {
    return await read();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

function unanswered(read: HostedTurnSettings): boolean {
  return (
    read.status === 'unread' &&
    (read.kind === undefined ||
      read.kind === 'unavailable' ||
      read.kind === 'cancelled')
  );
}

const timedOut = (read: HostedTurnSettings): boolean =>
  read.status === 'unread' && read.kind === 'deadline_exceeded';

const mayPass = (read: HostedTurnSettings): boolean =>
  unanswered(read) ||
  timedOut(read) ||
  (read.status === 'unread' && read.kind === 'resource_exhausted');

async function readForWindow(
  targets: readonly Parameters<StoredSettingsReader>[0][],
  readStored: StoredSettingsReader,
): Promise<HostedTurnSettings[]> {
  const read = (
    target: Parameters<StoredSettingsReader>[0],
  ): Promise<HostedTurnSettings> =>
    withReadSlot(() =>
      readStored(target, { timeoutMs: READ_TIMEOUT_MS, askOnce: true }),
    );
  const reads = await Promise.all(targets.map(read));
  const answering = !reads.every(mayPass);
  const again = (first: HostedTurnSettings): boolean =>
    mayPass(first) && !(answering && timedOut(first));
  if (reads.some(again)) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    await Promise.all(
      reads.map(async (first, index) => {
        const target = targets[index];
        if (target && again(first)) reads[index] = await read(target);
      }),
    );
  }
  if (reads.some(unanswered) || (reads.length > 0 && reads.every(timedOut)))
    throw canopyInternalError("This task's chats couldn't be read.");
  return reads;
}

function answeredSettings({
  stored,
  terminalPlanDeliveries,
  answered,
}: Extract<HostedTurnSettings, { status: 'read' }>): WindowSettings {
  const settings: WindowSettings = terminalPlanDeliveries
    ? { terminalPlanDeliveries }
    : {};
  for (const field of answered.filter(isWindowField))
    Reflect.set(
      settings,
      field,
      field === 'pluginSelections'
        ? normalizePluginSelections(stored.pluginSelections)
        : stored[field],
    );
  return settings;
}

export async function withWindowSettings(
  snapshot: ChatStateSnapshot,
  caller: CanopyCallerDescriptor | undefined,
  readStored: StoredSettingsReader,
  { tabsOnly = false }: ChatStateView = {},
): Promise<ChatStateSnapshot> {
  const ownWindow: boolean = isDaemonRoutableCaller(caller);
  if (!ownWindow && !(caller && readsForPairedWindow(caller))) return snapshot;
  const refusals =
    ownWindow && caller ? planRefusalsFor(caller, snapshot) : undefined;
  const { projectId, worktreeId, tabsFile } = snapshot;
  const chats = ownWindow
    ? tabsFile.tabs.filter(({ kind }) => kind !== 'file')
    : [];
  const reads = await readForWindow(
    chats.map(({ id }) => ({ projectId, worktreeId, chatId: id })),
    readStored,
  );
  const readById = new Map(chats.map(({ id }, index) => [id, reads[index]]));
  if (ownWindow && caller)
    for (const [chatId, read] of readById)
      noteWindowSendTime(
        caller.clientInstanceId,
        { projectId, worktreeId, chatId },
        read,
        readStored,
      );
  const withSettings = async (
    tab: PersistedChatTab,
  ): Promise<PersistedChatTab> => {
    if (tab.kind === 'file') {
      const file = await withReadSlot(() =>
        readStored(
          { projectId, worktreeId, chatId: tab.id, fileTab: true },
          { timeoutMs: READ_TIMEOUT_MS, askOnce: true },
        ),
      );
      return file.status === 'read' && file.file
        ? answerTabFields(tab, file.file, FILE_FIELDS, [])
        : tab;
    }
    if (!ownWindow) return tab;
    const read = readById.get(tab.id);
    if (read?.status !== 'read') return markStagedTimeUnknown(tab);
    const known = answerTabFields(
      tab,
      answeredSettings(read),
      [
        ...read.answered.filter(isWindowField),
        ...(read.terminalPlanDeliveries
          ? ['terminalPlanDeliveries' as const]
          : []),
      ],
      read.unreadable.filter(isWindowField),
    );
    return read.answered.includes('scheduledSendDraft')
      ? known
      : markStagedTimeUnknown(known);
  };
  try {
    const tabs = await Promise.all(tabsFile.tabs.map(withSettings));
    const recoveryError =
      snapshot.recoveryError ?? (tabsOnly ? undefined : refusals?.tell(tabs));
    return {
      ...snapshot,
      ...(recoveryError !== undefined && { recoveryError }),
      tabsFile: { ...tabsFile, tabs },
    };
  } finally {
    refusals?.end();
  }
}

const LISTED_PLUGIN_READS = 4;
const LISTED_PLUGINS_WAIT_MS = 2_000;

export async function withStoredPluginSelections(
  tabs: readonly PersistedChatTab[],
  scope: { readonly projectId: string; readonly worktreeId: string },
  readStored: StoredSettingsReader,
  waitMs = LISTED_PLUGINS_WAIT_MS,
): Promise<PersistedChatTab[]> {
  let late = false;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(undefined);
    }, waitMs);
  });
  try {
    return await mapWithConcurrency(
      [...tabs],
      LISTED_PLUGIN_READS,
      async (tab) => {
        if (
          tab.kind === 'file' ||
          isChatTabFieldRead(tab, 'pluginSelections') ||
          late
        )
          return tab;
        if (hasNoPluginPicks(tab))
          return answerTabFields(
            tab,
            { pluginSelections: normalizePluginSelections(undefined) },
            ['pluginSelections'],
            [],
          );
        const read = await Promise.race([
          readStored({ ...scope, chatId: tab.id }, { askOnce: true }),
          expired,
        ]);
        return read?.status === 'read' &&
          read.answered.includes('pluginSelections')
          ? answerTabFields(
              tab,
              { pluginSelections: read.stored.pluginSelections },
              ['pluginSelections'],
              [],
            )
          : tab;
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

const PUSHED_SETTINGS_WAIT_MS = 2_000;

const pushedSettings = new WeakMap<object, WindowSettings>();

type PushedChange = Extract<
  ChatStateChangedEvent['changes'][number],
  { type: 'tab.upserted' | 'tab.metadata_patched' }
>;
const isPushedChange = (
  change: ChatStateChangedEvent['changes'][number],
): change is PushedChange =>
  change.type === 'tab.upserted' || change.type === 'tab.metadata_patched';
const chatOf = (change: PushedChange): string =>
  change.type === 'tab.upserted' ? change.tab.id : change.tabId;
const holderOf = (change: PushedChange): object =>
  change.type === 'tab.upserted' ? change.tab : change.patch;

function touchesPlanReview(
  event: ChatStateChangedEvent,
  change: PushedChange,
): boolean {
  return (
    change.type === 'tab.metadata_patched' &&
    (PLAN_REVIEW_SIGNS.some((field) => field in change.patch) ||
      'inputDelivery' in change.patch ||
      event.changes.some(
        (other) =>
          other.type === 'message.upserted' &&
          other.chatId === change.tabId &&
          other.message.role === 'user',
      ))
  );
}

function chatsLackingSettings(event: ChatStateChangedEvent): string[] {
  const says = event.changes.filter(isPushedChange);
  const nothingShown = event.changes.every(
    (change) =>
      change.type === 'transcript.updated' ||
      (change.type === 'tab.metadata_patched' &&
        Object.keys(change.patch).length === 0),
  );
  return [
    ...new Set(
      says.flatMap((change) =>
        (change.type === 'tab.upserted' && change.tab.kind !== 'file') ||
        touchesPlanReview(event, change) ||
        nothingShown
          ? [chatOf(change)]
          : [],
      ),
    ),
  ];
}

export function readPushedSettings(
  event: ChatStateChangedEvent,
  readStored: StoredSettingsReader,
  waitMs = PUSHED_SETTINGS_WAIT_MS,
): Promise<ReadonlyMap<string, WindowSettings>> | null {
  const chatIds = chatsLackingSettings(event);
  if (chatIds.length === 0) return null;
  const { projectId, worktreeId } = event;
  const settings = new Map<string, WindowSettings>();
  const planChats = new Set(
    event.changes
      .filter(isPushedChange)
      .filter((change) => touchesPlanReview(event, change))
      .map(chatOf),
  );
  const readAll = Promise.all(
    chatIds.map(async (chatId) => {
      const target = { projectId, worktreeId, chatId };
      let read = await readStored(target, { askOnce: true });
      if (read.status === 'unread' && planChats.has(chatId))
        read = await readStored(target, { askOnce: true });
      if (read.status !== 'read') return;
      const answered = answeredSettings(read);
      delete answered.scheduledSendDraft;
      settings.set(chatId, answered);
    }),
  ).catch(() => undefined);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      resolve(new Map(settings));
    };
    const timer = setTimeout(done, waitMs);
    void readAll.then(done);
  });
}

export function notePushedSettings(
  event: ChatStateChangedEvent,
  settings: ReadonlyMap<string, WindowSettings>,
): void {
  for (const change of event.changes.filter(isPushedChange)) {
    const read = settings.get(chatOf(change));
    if (read) pushedSettings.set(holderOf(change), read);
  }
}

export function withPushedSettings(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  let added = false;
  const changes = event.changes.map((change) => {
    const settings = isPushedChange(change)
      ? pushedSettings.get(holderOf(change))
      : undefined;
    if (!settings || !isPushedChange(change)) return change;
    added = true;
    if (change.type === 'tab.upserted')
      return { ...change, tab: { ...change.tab, ...settings } };
    const patch = { ...change.patch };
    for (const [field, value] of Object.entries(settings))
      Reflect.set(patch, field, value ?? null);
    return { ...change, patch };
  });
  return added ? { ...event, changes } : event;
}

function withChange(
  stored: ChatTabPluginSelections,
  shown: ChatTabPluginSelections,
  chosen: ChatTabPluginSelections,
): ChatTabPluginSelections {
  return unionPluginSelections(
    subtractPluginSelections(stored, subtractPluginSelections(shown, chosen)),
    subtractPluginSelections(chosen, shown),
  );
}

const listed = (
  lists: Partial<ChatTabPluginSelections> | undefined,
): ChatTabPluginSelections => normalizePluginSelections(lists);

const PLUGINS_UNREAD_REASON =
  "This chat's plugins could not be read, so nothing was saved. Try again.";

function pluginsUnread(): Error {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.chat.plugins.unread',
    message: PLUGINS_UNREAD_REASON,
    details: { reason: 'chat_plugins_unread', effects: 'none' },
    retry: { kind: 'never' },
  });
}

function pluginsUnbased(): Error {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "This device didn't say which plugins it was showing, so nothing was saved. Update the app on this device, then try again.",
    retry: { kind: 'never' },
  });
}

const PLUGINS_DROPPED_REASON =
  "This would remove plugin choices this device didn't name, so nothing was saved. Change them on the computer that runs this chat.";

export async function pluginSaveOnStored(
  request: ChatUpdatePluginsRequest,
  readStored: StoredSettingsReader,
): Promise<ChatUpdatePluginsRequest> {
  const { basedOnChatPlugins: shown, ...save } = request;
  if (shown === undefined) throw pluginsUnbased();
  const read = await readStored(request, { askOnce: true });
  if (read.status === 'missing') return save;
  if (
    read.status === 'unread' ||
    !read.answered.includes('pluginSelections') ||
    (save.disabledGlobalPluginSelections !== undefined &&
      !read.answered.includes('disabledGlobalPluginSelections'))
  )
    throw pluginsUnread();
  const { stored } = read;
  const guessedToolsOn =
    shown.deferredToolsAllowed === undefined &&
    save.deferredToolsAllowed === true;
  if (guessedToolsOn && !read.answered.includes('deferredToolsAllowed'))
    delete save.deferredToolsAllowed;
  return {
    ...save,
    pluginSelections: withChange(
      listed(stored.pluginSelections),
      listed(shown.pluginSelections),
      listed(save.pluginSelections),
    ),
    ...(save.disabledGlobalPluginSelections !== undefined && {
      disabledGlobalPluginSelections: withChange(
        listed(stored.disabledGlobalPluginSelections),
        listed(shown.disabledGlobalPluginSelections),
        listed(save.disabledGlobalPluginSelections),
      ),
    }),
    ...(guessedToolsOn &&
      stored.deferredToolsAllowed === false && { deferredToolsAllowed: false }),
  };
}

function patchedLists(value: unknown): ChatTabPluginSelections | null {
  if (value === null) return listed(undefined);
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const lists: unknown = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    ...value,
  };
  return isChatTabPluginSelections(lists) ? listed(lists) : null;
}

const PLUGIN_LISTS = [
  'pluginSelections',
  'disabledGlobalPluginSelections',
] as const;

type PatchAction = Extract<
  CanopyInstructionParams<'core.chat.update'>['action'],
  { type: 'chat.patch_tab_settings' }
>;

export type PluginPatch =
  | { readonly refused: string }
  | { readonly patch: Readonly<Record<string, unknown>> };

export async function pluginPatchOnStored(
  target: { readonly projectId: string; readonly worktreeId: string },
  action: PatchAction,
  readStored: StoredSettingsReader,
): Promise<PluginPatch> {
  const { patch, tabId: chatId } = action;
  const fields = PLUGIN_LISTS.filter(
    (field) =>
      patch[field] !== undefined &&
      (field !== 'pluginSelections' ||
        action.expectedPluginSelections === undefined),
  );
  if (fields.length === 0) return { patch };
  const based =
    'basedOnChatPlugins' in action ? action.basedOnChatPlugins : undefined;
  if (based !== undefined && !isLists(based)) return { refused: MALFORMED };
  const read = await readStored({ ...target, chatId }, { askOnce: true });
  if (read.status === 'missing') return { patch };
  const next: Record<string, unknown> = { ...patch };
  for (const field of fields) {
    const chosen = patchedLists(patch[field]);
    if (chosen === null) continue;
    if (read.status === 'unread' || !read.answered.includes(field))
      return { refused: PLUGINS_UNREAD_REASON };
    const stored = listed(read.stored[field]);
    const kept = withSavedRemoteSelectionFields(chosen, stored);
    if (based === undefined) {
      if (
        !pluginSelectionsEqual(
          subtractPluginSelections(stored, kept),
          listed(undefined),
        )
      )
        return { refused: PLUGINS_DROPPED_REASON };
      next[field] = kept;
      continue;
    }
    const shown = patchedLists(based[field] ?? null);
    if (shown === null) return { refused: MALFORMED };
    next[field] = withChange(
      stored,
      withSavedRemoteSelectionFields(shown, stored),
      kept,
    );
  }
  if (
    based !== undefined &&
    patch.deferredToolsAllowed === (based.deferredToolsAllowed ?? true)
  ) {
    delete next.deferredToolsAllowed;
    if (
      read.status === 'read' &&
      read.answered.includes('deferredToolsAllowed') &&
      read.stored.deferredToolsAllowed !== undefined
    )
      next.deferredToolsAllowed = read.stored.deferredToolsAllowed;
  }
  return { patch: next };
}

const MALFORMED = 'action.basedOnChatPlugins is malformed.';

function isLists(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
