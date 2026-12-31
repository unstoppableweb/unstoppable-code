import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type ChatStateChange,
  type ChatStateChangedEvent,
  type ChatTabMetadataPatch,
  type ChatTabsFile,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  HostedTurnField,
  HostedTurnSettings,
} from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import {
  noteWindowSendTime,
  type SendTimeReader,
} from '../../lib/unknown-send-time';
import { rendererWantsScope } from '../../ipc/chat-state-delivery';
import { sendToWebContents } from '../../lib/web-contents-send';
import {
  remoteBridgeCommitGuard,
  remoteBridgeIsFullControl,
  remoteBridgeIsOneWindow,
  remoteBridgeWindows,
} from './bridge-window';
import {
  PairedChatRefusedError,
  pairedComputerHoldsGrant,
  pairedTaskOpen,
  type PairedChatRequest,
  type PairedChatTarget,
} from './paired-chat-access';
import {
  cutPairedPlan,
  cutPairedPlugins,
  revisionOfRead,
  UNREAD_TAB_FIELDS,
} from './paired-chat-fields';

type SendTime = NonNullable<PersistedChatTab['scheduledSendDraft']>;
interface PairedStoredSettings {
  readonly time?: SendTime | null;
  readonly fields: Partial<PersistedChatTab>;
  readonly unread: readonly string[];
}
export type PairedSendTimes = ReadonlyMap<string, PairedStoredSettings>;

interface TaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const NONE: PairedSendTimes = new Map();
const READ_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 300;
const OUT_OF_TIME: HostedTurnSettings = {
  status: 'unread',
  kind: 'deadline_exceeded',
};
const MAX_READS = 8;

const clientIdOf = (sender: { readonly id: number }): string =>
  `electron-web-contents:${String(sender.id)}`;

function readerFor(request: PairedChatRequest): SendTimeReader {
  return async (chat, options) => {
    const { readHostedTurnSettings } =
      await import('../../canopy-runtime/daemon-chat-hosted-turn-settings');
    const read = await readHostedTurnSettings(chat, options);
    if (!pairedComputerHoldsGrant(request, 'core.chat.read'))
      throw new PairedChatRefusedError();
    return read;
  };
}

function timeIn(read: HostedTurnSettings): SendTime | null | undefined {
  if (read.status !== 'read' || !read.answered.includes('scheduledSendDraft'))
    return undefined;
  const { scheduledSendDraft } = read.stored;
  return scheduledSendDraft ? { runAt: scheduledSendDraft.runAt } : null;
}

const NO_DEFAULTS_OFF = { disabledGlobalPluginSelections: undefined };
const PLUGINS_UNREAD = 'unread';

function pluginsIn(
  read: HostedTurnSettings,
  oneWindow: boolean,
): Partial<PersistedChatTab> {
  if (read.status === 'missing') return {};
  const unread: Partial<PersistedChatTab> = {};
  if (oneWindow) Reflect.set(unread, 'pluginSelections', PLUGINS_UNREAD);
  if (read.status !== 'read' || !read.answered.includes('pluginSelections'))
    return unread;
  const { pluginSelections, disabledGlobalPluginSelections } = read.stored;
  const lists = {
    pluginSelections: normalizePluginSelections(pluginSelections),
    ...(read.answered.includes('disabledGlobalPluginSelections') && {
      disabledGlobalPluginSelections,
    }),
  };
  const cut = cutPairedPlugins(lists);
  if (disabledGlobalPluginSelections && !cut.disabledGlobalPluginSelections)
    return unread;
  return {
    ...('disabledGlobalPluginSelections' in lists && NO_DEFAULTS_OFF),
    ...cut,
  };
}

const PLAN_FIELDS = [
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanSource',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'latestRevisionNumber',
  'hasOutstandingProposal',
] as const satisfies readonly (keyof PersistedChatTab)[];
const PUSHED_PLAN_FIELDS: ReadonlySet<string> = new Set(PLAN_FIELDS.slice(3));

function planIn(read: HostedTurnSettings): {
  readonly fields: Partial<PersistedChatTab>;
  readonly unread: readonly string[];
} {
  if (read.status === 'missing') return { fields: {}, unread: [] };
  const answered: readonly string[] =
    read.status === 'read' ? read.answered : [];
  const unreadable: readonly string[] =
    read.status === 'read' ? read.unreadable : [];
  const fields: Partial<PersistedChatTab> = {};
  const plan: Partial<PersistedChatTab> = {};
  for (const field of PLAN_FIELDS) {
    if (read.status !== 'read' || !answered.includes(field)) continue;
    Reflect.set(fields, field, undefined);
    const value: unknown = Reflect.get(read.stored, field);
    if (value !== undefined) Reflect.set(plan, field, value);
  }
  return {
    fields: { ...fields, ...cutPairedPlan(plan) },
    unread: PLAN_FIELDS.filter(
      (field) => read.status !== 'read' || unreadable.includes(field),
    ),
  };
}

function withPlan<T extends object>(
  tab: T,
  fields: Partial<PersistedChatTab>,
): T {
  const full = { ...tab };
  for (const field of PLAN_FIELDS) {
    if (!(field in fields)) continue;
    if (fields[field] === undefined && field === 'latestRevisionNumber')
      Reflect.deleteProperty(full, field);
    else Reflect.set(full, field, fields[field] ?? null);
  }
  return full;
}

interface PairedTask {
  readonly key: string;
  readonly request: PairedChatRequest;
  readonly scope: TaskScope;
  committed?: number;
  held: number;
  readonly owed: Set<string>;
  readonly changed: Map<string, number>;
  readonly told: Map<string, number>;
  tries: number;
  asking: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const pairedTasks = new Map<number, Map<string, PairedTask>>();
let readsBegun = 0;

const ASK_AGAIN_MS = 500;
const ASK_AGAIN_MAX_MS = 60_000;
const MAX_TASKS = 1_000;
const UPDATE_WAIT_MS = 250;

function forgetWindow(id: number): void {
  for (const task of pairedTasks.get(id)?.values() ?? [])
    clearTimeout(task.timer);
  pairedTasks.delete(id);
}

function makeRoom(tasks: Map<string, PairedTask>): void {
  if (tasks.size < MAX_TASKS) return;
  const all = Array.from(tasks.values());
  const task =
    all.find(
      ({ owed, held, committed: last }) =>
        owed.size === 0 && (last === undefined || held === last),
    ) ?? all[0];
  if (!task) return;
  clearTimeout(task.timer);
  tasks.delete(task.key);
}

const isPairedWindow = ({ sender }: PairedChatRequest): boolean =>
  remoteBridgeIsFullControl(sender) || remoteBridgeIsOneWindow(sender);

function taskOf(
  request: PairedChatRequest,
  { projectId, worktreeId }: TaskScope,
): PairedTask | undefined {
  const { sender } = request;
  if (!isPairedWindow(request)) return undefined;
  if (!pairedComputerHoldsGrant(request, 'core.chat.read')) {
    forgetWindow(sender.id);
    return undefined;
  }
  let tasks = pairedTasks.get(sender.id);
  if (!tasks) {
    tasks = new Map();
    pairedTasks.set(sender.id, tasks);
    remoteBridgeCommitGuard(sender)?.signal?.addEventListener(
      'abort',
      () => forgetWindow(sender.id),
      { once: true },
    );
  }
  const key = JSON.stringify([projectId, worktreeId]);
  const known = tasks.get(key);
  if (known) {
    tasks.delete(key);
    tasks.set(key, known);
    return known;
  }
  makeRoom(tasks);
  const task: PairedTask = {
    key,
    request,
    scope: { projectId, worktreeId },
    held: -1,
    owed: new Set(),
    changed: new Map(),
    told: new Map(),
    tries: 0,
    asking: false,
  };
  tasks.set(key, task);
  return task;
}

function mayTell(task: PairedTask): boolean {
  const { request, scope, key } = task;
  const { sender } = request;
  if (!pairedComputerHoldsGrant(request, 'core.chat.read')) {
    forgetWindow(sender.id);
    return false;
  }
  return (
    pairedTasks.get(sender.id)?.get(key) === task &&
    rendererWantsScope(sender, scope.projectId, scope.worktreeId)
  );
}

function owe(task: PairedTask, begun: number, chatIds: Iterable<string>): void {
  for (const chatId of chatIds)
    if (begun >= (task.changed.get(chatId) ?? 0)) task.owed.add(chatId);
  askAgainLater(task);
}

function noteRead(
  task: PairedTask,
  begun: number,
  settings: PairedSendTimes,
): void {
  for (const [chatId, { unread }] of settings) {
    if (begun < (task.changed.get(chatId) ?? 0)) continue;
    if (unread.length > 0 || begun < (task.told.get(chatId) ?? 0))
      task.owed.add(chatId);
    else task.owed.delete(chatId);
  }
  askAgainLater(task);
}

function askAgainLater(task: PairedTask): void {
  if (task.owed.size === 0) {
    task.tries = 0;
    return;
  }
  if (task.timer !== undefined || task.asking) return;
  task.timer = setTimeout(
    () => {
      task.timer = undefined;
      void askAgain(task);
    },
    Math.min(ASK_AGAIN_MS * 2 ** task.tries, ASK_AGAIN_MAX_MS),
  );
}

async function askAgain(task: PairedTask): Promise<void> {
  if (!mayTell(task)) {
    task.owed.clear();
    task.tries = 0;
    return;
  }
  readsBegun += 1;
  const begun = readsBegun;
  task.asking = true;
  task.tries += 1;
  try {
    const settings = await readSettings(task.request, task.scope, [
      ...task.owed,
    ]);
    const told = tellLate(task, begun, settings);
    task.asking = false;
    if (told) noteRead(task, begun, settings);
    else askAgainLater(task);
  } catch {
    forgetWindow(task.request.sender.id);
  } finally {
    task.asking = false;
  }
}

function tellLate(
  task: PairedTask,
  begun: number,
  settings: PairedSendTimes,
): boolean {
  if (!mayTell(task)) return true;
  const { request, scope, committed: last, held } = task;
  const fresh = new Map(
    Array.from(settings).filter(
      ([chatId, { unread }]) =>
        unread.length === 0 &&
        begun >= (task.changed.get(chatId) ?? 0) &&
        begun >= (task.told.get(chatId) ?? 0),
    ),
  );
  if (fresh.size === 0) return true;
  const bridge = remoteBridgeWindows().find(
    ({ webContents }) => webContents.id === request.sender.id,
  );
  if (last === undefined || !bridge) return false;
  const revision = held + (last + 1 - held) / 2;
  if (revision <= held || revision >= last + 1) return false;
  const event = eventWithSendTimes(
    {
      schemaVersion: 1,
      eventId: `paired-late-${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      ...scope,
      baseRevision: held,
      revision,
      changes: [],
    },
    remoteBridgeIsFullControl(request.sender) ? fresh : planOnly(fresh),
  );
  if (event.changes.length === 0) return true;
  for (const chatId of fresh.keys()) task.told.set(chatId, begun);
  task.held = revision;
  try {
    sendToWebContents(bridge.webContents, IPC_CHANNELS.chatStateChanged, event);
  } catch {}
  return true;
}

function committed(
  task: PairedTask,
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  const { committed: last, held } = task;
  if (last !== undefined && event.revision <= last) return event;
  task.committed = event.revision;
  task.held = event.revision;
  return last !== undefined && event.baseRevision === last
    ? { ...event, baseRevision: held }
    : event;
}

function settleUnread<T extends object>(
  value: T,
  { time, fields }: PairedStoredSettings,
  names: readonly string[],
): T {
  const named: unknown = Reflect.get(value, UNREAD_TAB_FIELDS);
  const sent: unknown[] | undefined = Array.isArray(named) ? named : undefined;
  const left = (sent ?? names).filter(
    (name) =>
      typeof name === 'string' &&
      (!(name in fields) || Reflect.get(fields, name) === PLUGINS_UNREAD) &&
      !(name === 'scheduledSendDraft' && time !== undefined),
  );
  if (sent || left.length > 0) Reflect.set(value, UNREAD_TAB_FIELDS, left);
  return value;
}

export async function readPairedSendTimes(
  request: PairedChatRequest,
  scope: TaskScope,
  chatIds: readonly string[],
): Promise<PairedSendTimes> {
  if (chatIds.length === 0) return NONE;
  readsBegun += 1;
  const begun = readsBegun;
  const settings = await readSettings(request, scope, chatIds, true);
  const revision = revisionOfRead(scope);
  const task = revision === undefined ? undefined : taskOf(request, scope);
  if (task && revision !== undefined) {
    if (revision >= (task.committed ?? -1)) {
      task.committed = revision;
      task.held = Math.max(task.held, revision);
    }
    const failed: string[] = [];
    for (const [chatId, { unread }] of settings)
      if (unread.length > 0) failed.push(chatId);
      else if (begun >= (task.changed.get(chatId) ?? 0))
        task.told.set(chatId, begun);
    owe(task, begun, failed);
  }
  return settings;
}

async function readSettings(
  request: PairedChatRequest,
  scope: TaskScope,
  chatIds: readonly string[],
  retry = false,
): Promise<PairedSendTimes> {
  const fullControl = remoteBridgeIsFullControl(request.sender);
  const oneWindow = remoteBridgeIsOneWindow(request.sender);
  if (chatIds.length === 0 || !(fullControl || oneWindow)) return NONE;
  const end = fullControl ? Infinity : Date.now() + READ_TIMEOUT_MS;
  const { projectId, worktreeId } = scope;
  const read = readerFor(request);
  const ask = (chat: PairedChatTarget): Promise<HostedTurnSettings> => {
    const timeoutMs = Math.min(READ_TIMEOUT_MS, end - Date.now());
    return timeoutMs > 0
      ? read(chat, { timeoutMs, askOnce: true })
      : Promise.resolve(OUT_OF_TIME);
  };
  const settings = new Map<string, PairedStoredSettings>();
  const left = [...chatIds];
  const work = async (): Promise<void> => {
    for (;;) {
      const chatId = left.shift();
      if (chatId === undefined) return;
      const chat = { projectId, worktreeId, chatId };
      let answer = await ask(chat);
      if (
        retry &&
        answer.status === 'unread' &&
        answer.kind !== 'deadline_exceeded'
      ) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        answer = await ask(chat);
      }
      const plan = planIn(answer);
      const fields = { ...pluginsIn(answer, oneWindow), ...plan.fields };
      if (fullControl)
        noteWindowSendTime(clientIdOf(request.sender), chat, answer, read);
      const time = fullControl ? timeIn(answer) : undefined;
      settings.set(chatId, {
        ...(time !== undefined && { time }),
        fields,
        unread: plan.unread,
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_READS, chatIds.length) }, work),
  );
  return settings;
}

const RESTORED_SETTINGS = [
  'pluginSelections',
  'disabledGlobalPluginSelections',
  'inheritedPluginDefaultsVersion',
  'deferredToolsAllowed',
  'proposalMode',
  'modelConfig',
  'codexFastModeEnabled',
  'selectedRepoId',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'scheduledSendDraft',
] as const satisfies readonly HostedTurnField[];

export async function readPairedRestoredSettings(
  request: PairedChatRequest,
  chat: PairedChatTarget,
): Promise<Partial<PersistedChatTab>> {
  if (!remoteBridgeIsFullControl(request.sender)) return {};
  const read = readerFor(request);
  const answer = await read(chat, {
    timeoutMs: READ_TIMEOUT_MS,
    askOnce: true,
  });
  noteWindowSendTime(clientIdOf(request.sender), chat, answer, read);
  if (answer.status !== 'read') return {};
  const { stored, answered } = answer;
  const settings: Partial<PersistedChatTab> = {};
  for (const field of RESTORED_SETTINGS)
    if (answered.includes(field) && stored[field] !== undefined)
      Reflect.set(settings, field, stored[field]);
  if (answered.includes('pluginSelections'))
    settings.pluginSelections = normalizePluginSelections(
      stored.pluginSelections,
    );
  return withPlan(settings, planIn(answer).fields);
}

export function noteUntoldSendTime(
  request: PairedChatRequest,
  chat: PairedChatTarget,
): void {
  noteWindowSendTime(
    clientIdOf(request.sender),
    chat,
    undefined,
    readerFor(request),
  );
}

export const chatIdsOf = ({ tabs }: ChatTabsFile): string[] =>
  tabs.flatMap(({ id, kind }) => (kind === 'file' ? [] : [id]));

export function withPairedSendTimes(
  tabsFile: ChatTabsFile,
  times: PairedSendTimes,
): ChatTabsFile {
  return {
    ...tabsFile,
    tabs: tabsFile.tabs.map((tab) => {
      const told = times.get(tab.id);
      if (!told) return tab;
      const full = withPlan(tab, told.fields);
      for (const [field, value] of Object.entries(told.fields))
        if (value !== undefined) Reflect.set(full, field, value);
      if (told.time) full.scheduledSendDraft = told.time;
      return settleUnread(full, told, told.unread);
    }),
  };
}

export function chatsWithUntoldTime(event: ChatStateChangedEvent): string[] {
  const chatIds = new Set<string>();
  for (const change of event.changes) {
    if (change.type === 'tab.upserted' && change.tab.kind !== 'file')
      chatIds.add(change.tab.id);
    if (
      change.type === 'tab.metadata_patched' &&
      Object.keys(change.patch).length === 0
    )
      chatIds.add(change.tabId);
  }
  return Array.from(chatIds);
}

const PLAN_SIGNS = [
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'trackedPlanId',
  'latestRevisionNumber',
  'planMode',
  'proposalMode',
] as const satisfies readonly (keyof ChatTabMetadataPatch)[];

function chatsWithChangedPlan({ changes }: ChatStateChangedEvent): string[] {
  const answered = new Set(
    changes.flatMap((change) =>
      change.type === 'message.upserted' && change.message.role === 'user'
        ? [change.chatId]
        : [],
    ),
  );
  return changes.flatMap((change) => {
    if (change.type === 'tab.upserted')
      return change.tab.kind === 'file' ? [] : [change.tab.id];
    return change.type === 'tab.metadata_patched' &&
      (answered.has(change.tabId) ||
        PLAN_SIGNS.some((field) => field in change.patch))
      ? [change.tabId]
      : [];
  });
}

const chatsRemoved = ({ changes }: ChatStateChangedEvent): string[] =>
  changes.flatMap((change) =>
    change.type === 'tab.removed' ? [change.tabId] : [],
  );

const planOnly = (settings: PairedSendTimes): PairedSendTimes =>
  new Map(
    Array.from(settings, ([chatId, { fields, unread }]) => {
      const plan: Partial<PersistedChatTab> = {};
      for (const field of PLAN_FIELDS)
        if (field in fields) Reflect.set(plan, field, fields[field]);
      return [chatId, { fields: plan, unread }];
    }),
  );

export function eventWithSendTimes(
  event: ChatStateChangedEvent,
  times: PairedSendTimes,
): ChatStateChangedEvent {
  const patched = new Set(
    event.changes.flatMap((change) =>
      change.type === 'tab.metadata_patched' ? [change.tabId] : [],
    ),
  );
  const whole = new Set(
    event.changes.flatMap((change) =>
      change.type === 'tab.upserted' && !patched.has(change.tab.id)
        ? [change.tab.id]
        : [],
    ),
  );
  const told = Array.from(times).flatMap(
    ([tabId, { time, fields }]): ChatStateChange[] => {
      const patch: ChatTabMetadataPatch = {
        ...(time !== undefined && { scheduledSendDraft: time }),
      };
      for (const [field, value] of Object.entries(fields))
        if (!whole.has(tabId) || !PLAN_FIELDS.some((name) => name === field))
          Reflect.set(patch, field, value ?? null);
      return Object.keys(patch).length === 0
        ? []
        : [{ type: 'tab.metadata_patched', tabId, patch }];
    },
  );
  const changes = event.changes.map((change) => {
    const read =
      change.type === 'tab.upserted' ? times.get(change.tab.id) : undefined;
    if (change.type !== 'tab.upserted' || !read) return change;
    return settleUnread(
      { ...change, tab: withPlan(change.tab, read.fields) },
      read,
      read.unread.filter((field) => !PUSHED_PLAN_FIELDS.has(field)),
    );
  });
  return { ...event, changes: [...changes, ...told] };
}

export class PairedUpdateQueue<Target extends object> {
  private readonly waiting = new WeakMap<Target, Map<string, Promise<void>>>();

  public send(
    target: Target,
    event: ChatStateChangedEvent,
    request: PairedChatRequest,
    deliver: (event: ChatStateChangedEvent) => void,
  ): void {
    if (!pairedTaskOpen(event)) return;
    const task = taskOf(request, event);
    if (task)
      for (const chatId of chatsRemoved(event)) {
        readsBegun += 1;
        task.changed.set(chatId, readsBegun);
        task.owed.delete(chatId);
        task.told.delete(chatId);
      }
    const untold =
      task && remoteBridgeIsFullControl(request.sender)
        ? chatsWithUntoldTime(event)
        : [];
    const chatIds = task
      ? Array.from(new Set([...untold, ...chatsWithChangedPlan(event)]))
      : [];
    const key = JSON.stringify([event.projectId, event.worktreeId]);
    const tasks = this.waiting.get(target) ?? new Map<string, Promise<void>>();
    const before = tasks.get(key);
    if (!task || chatIds.length === 0) {
      const send = (): void => deliver(task ? committed(task, event) : event);
      if (before === undefined) send();
      else this.follow(target, tasks, key, before.then(send));
      return;
    }
    readsBegun += 1;
    const begun = readsBegun;
    for (const chatId of chatIds) task.changed.set(chatId, begun);
    task.tries = 0;
    const whole = new Set(untold);
    const reading = readSettings(request, event, chatIds).then(
      (settings): PairedSendTimes => {
        const plans = planOnly(settings);
        return new Map(
          Array.from(settings, ([chatId, all]) => [
            chatId,
            whole.has(chatId) ? all : (plans.get(chatId) ?? all),
          ]),
        );
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), UPDATE_WAIT_MS);
    });
    const inTime = Promise.race([reading, waited]).catch(() => undefined);
    void reading.finally(() => clearTimeout(timer)).catch(() => undefined);
    this.follow(
      target,
      tasks,
      key,
      (before ?? Promise.resolve())
        .then(() => inTime)
        .then((settings) => {
          if (!settings)
            for (const chatId of untold)
              noteUntoldSendTime(request, { ...task.scope, chatId });
          const told = new Map(
            chatIds.map((chatId): [string, PairedStoredSettings] => {
              const read = settings?.get(chatId);
              if (read && begun >= (task.told.get(chatId) ?? 0)) {
                if (read.unread.length === 0) task.told.set(chatId, begun);
                return [chatId, read];
              }
              return [chatId, { fields: {}, unread: PLAN_FIELDS }];
            }),
          );
          deliver(committed(task, eventWithSendTimes(event, told)));
          if (settings) {
            noteRead(task, begun, settings);
            return;
          }
          reading.then(
            (late) => {
              if (tellLate(task, begun, late)) noteRead(task, begun, late);
              else owe(task, begun, late.keys());
            },
            () => forgetWindow(request.sender.id),
          );
        }),
    );
  }

  private follow(
    target: Target,
    tasks: Map<string, Promise<void>>,
    key: string,
    sent: Promise<void>,
  ): void {
    const done = sent.finally(() => {
      if (tasks.get(key) === done) tasks.delete(key);
    });
    tasks.set(key, done);
    this.waiting.set(target, tasks);
  }
}
