import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  withCanopyScopedAccess,
  type CanopyScopedAccess,
  type CanopyScopedItem,
} from '@canopy/core-runtime/node';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { CHAT_CHANGE_NOT_SAVED_REASON } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type {
  RemoteChatOrigin,
  RemoteChatOriginStore,
  RemoteControlHostState,
} from '@canopy/core-runtime/node/remote-control-host';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CORE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyQueryResult,
  type CoreRemoteControlHostFile,
} from '@canopy/protocol/canopy-core';
import {
  REMOTE_FILES_ONLY_MAX_PROJECTS,
  type RemoteFilesOnlyFeature,
} from '@canopy/protocol/remote-control';
import {
  refuseIfOver,
  untilOver,
  whenOver,
  type RemoteDeviceCallLimit,
  type RemoteDeviceFrameSink,
} from './remote-device-call';
import { limitChatUpdates } from './remote-device-chat-limit';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  daemonTurnAttemptStopRequestId,
  isReplyStop,
  stopUnconfirmed,
} from './chat-host-turn-cancel-stop';
import {
  createRemoteDeviceChatScreen,
  finishedPage,
  type RemoteDeviceChatViewOptions,
} from './remote-device-chat-view';
import {
  shownChange,
  shownQuestion,
  type ShownOperation,
} from './remote-device-chat-schemas';
import { HIDDEN } from './remote-device-saved-fields';
import {
  REMOTE_DEVICE_OPEN_CHAT_GROUPS,
  type RemoteDeviceChatGroup,
} from './remote-device-chat-open';
import { SCOPED_CALLER_FAMILIES } from './scoped-caller-families';
import {
  isOrdinaryWorktree,
  isUnapprovableWorkspace,
  type ScopedCallerWorktree,
} from './scoped-caller-places';
import {
  createScopedCallerRegistry,
  remember,
  type ScopedCallerNarrowing,
  type ScopedCallerRecord,
} from './scoped-callers';

const MAX_CHATS_PER_PAIRING = 200;
const MAX_SHOWN_CARDS = 4_096;
const MAX_LIST_PAGES = 20;
const OWN_CALLER = 'daemon:remote-device-chats';

type ChatList = CanopyQueryResult<'core.chat.list'>;

export interface RemoteDevicePairing {
  readonly deviceId: string;
  readonly pairedAt: string;
}

export interface RemoteDeviceChatsOptions extends RemoteDeviceChatViewOptions {
  readonly host: { readonly lifetime: 'service'; readonly relayEnabled: true };
  readonly state: Pick<RemoteControlHostState, 'store' | 'onHostChanged'>;
  readonly origins: RemoteChatOriginStore;
  readonly dispatcher: Pick<
    CanopyDispatcher,
    'instruction' | 'openStream' | 'query'
  >;
  readonly authorityId: string;
  readonly projects: (
    workspaceIds: readonly string[],
  ) => Promise<RemoteFilesOnlyFeature['projects']>;
  readonly onProjectsChanged: (listener: () => void) => () => void;
  readonly turnAttempts: ChatStateV2Repository['getTurnLaunchAttempts'];
  readonly limit?: number;
}

export interface RemoteDeviceChats {
  access(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
    call?: RemoteDeviceCallLimit,
  ): Promise<CanopyScopedAccess>;
  admitted<Call extends RemoteDeviceCallLimit>(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
    call: Call,
  ): Promise<Call & Pick<CanopyScopedAccess, 'caller'>>;
  create(
    pairing: RemoteDevicePairing,
    request: ScopedCallerWorktree & { readonly commandId: string },
    call?: RemoteDeviceCallLimit,
  ): Promise<{ readonly chatId: string }>;
  stop(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
    reply: { readonly chatId: string; readonly messageId: string },
    call?: RemoteDeviceCallLimit,
  ): Promise<void>;
  list(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
    call?: RemoteDeviceCallLimit,
  ): Promise<unknown>;
  openStream(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
    operation: 'core.chat.events' | 'core.approval.pending.events',
    params: unknown,
    onFrame: RemoteDeviceFrameSink,
    session?: AbortSignal,
    opening?: RemoteDeviceCallLimit,
  ): Promise<{ close(): void }>;
  dispose(): void;
}

interface Caller {
  readonly pairing: RemoteDevicePairing;
  readonly place: ScopedCallerWorktree;
  readonly chatIds: Set<string>;
  readonly record: ScopedCallerRecord;
}

const NAMES_ITS_CHAT: ReadonlySet<string> = new Set([
  'core.chat.snapshot.get',
  'core.chat.message.send',
  'core.chat.turn.launch',
  'core.chat.turn.cancel',
  'core.chat.question.respond',
  'core.approval.pending.list',
  'core.approval.pending.events',
  'core.approval.pending.respond',
  'core.approval.pending.dismiss',
]);

const ALLOW: ScopedCallerNarrowing = { allow: true };
const SKIP: CanopyScopedItem = { kind: 'skip' };
const STOP_TRIES = 2;
const RUNNING_ATTEMPTS: ReadonlySet<string> = new Set([
  'admitted',
  'claimed',
  'accepted',
]);

function isUnchanged(asked: unknown, shown: unknown): boolean {
  const sent = JSON.stringify(asked);
  return !sent.includes(HIDDEN) && isDeepStrictEqual(shown, JSON.parse(sent));
}

interface OwnReply {
  readonly start: ChatTurnLaunchAttemptRecord | undefined;
  readonly parkedRef: string | undefined;
  readonly hasEnded: boolean;
}

const isRunning = ({
  state,
  queueEntryId,
}: ChatTurnLaunchAttemptRecord): boolean =>
  RUNNING_ATTEMPTS.has(state) &&
  !(state === 'admitted' && queueEntryId !== undefined);

function narrowTo(
  chatIds: ReadonlySet<unknown>,
  screened: (operation: ShownOperation, value: unknown) => unknown,
  turn: RemoteDeviceChatsOptions['turn'],
): (operation: string, params: unknown) => ScopedCallerNarrowing | undefined {
  const allowable = new Set<string>();
  const showCards = (
    operation: ShownOperation,
    cards: readonly Record<string, unknown>[],
  ): unknown[] => {
    for (const { requestId } of cards) allowable.delete(String(requestId));
    const shown = cards.map((card) => screened(operation, card));
    cards.forEach((card, at) => {
      if (isUnchanged(card, shown[at]))
        remember(allowable, String(card.requestId), MAX_SHOWN_CARDS);
    });
    return shown.map((card, at) =>
      allowable.has(String(cards[at]?.requestId)) || !isRecord(card)
        ? card
        : { ...card, denyOnly: true },
    );
  };
  const answerable = (stored: unknown): boolean => {
    const question: unknown = JSON.parse(JSON.stringify(stored));
    if (!isRecord(question) || question.delivery === 'async') return false;
    const asked = { pendingQuestions: [shownQuestion(question)] };
    return isUnchanged(asked, screened('core.chat.question.respond', asked));
  };
  const withLimit = (question: unknown): unknown =>
    !isRecord(question) ||
    question.answeredAt !== undefined ||
    answerable(question)
      ? question
      : { ...question, dismissOnly: true };
  const ownChanges = (item: unknown): CanopyScopedItem | undefined => {
    if (!isRecord(item) || !Array.isArray(item.changes)) return undefined;
    const changes = item.changes.flatMap((change) => {
      const shown = shownChange(change, chatIds);
      if (!shown) return [];
      return shown.question === undefined
        ? shown
        : { ...shown, question: withLimit(shown.question) };
    });
    if (changes.length === 0) return SKIP;
    const shown = screened('core.chat.events', { ...item, changes });
    return { kind: 'item', item: shown };
  };
  const isOwnCard = (card: unknown): card is Record<string, unknown> =>
    isRecord(card) &&
    isRecord(card.presentation) &&
    chatIds.has(card.presentation.chatId);
  const ownCards = (result: unknown): unknown =>
    isRecord(result) && Array.isArray(result.pending)
      ? {
          pending: showCards(
            'core.approval.pending.list',
            result.pending.filter(isOwnCard),
          ),
        }
      : undefined;
  const ownCardEvents = (): NonNullable<ScopedCallerNarrowing['item']> => {
    const operation = 'core.approval.pending.events';
    const shown = new Set<string>();
    return (item) => {
      if (!isRecord(item) || typeof item.requestId !== 'string')
        return undefined;
      if (item.kind === 'deliver' && isOwnCard(item)) {
        remember(shown, item.requestId, MAX_SHOWN_CARDS);
        return { kind: 'item', item: showCards(operation, [item])[0] };
      }
      if (item.kind === 'deliver' || !shown.has(item.requestId)) return SKIP;
      if (item.kind === 'settled') shown.delete(item.requestId);
      return { kind: 'item', item: screened(operation, item) };
    };
  };
  return (operation, params) => {
    if (operation === 'core.events.ack') return ALLOW;
    if (operation === 'core.chat.events')
      return { allow: true, item: ownChanges };
    if (!isRecord(params)) return undefined;
    const isPage = operation === 'core.chat.transcript.page';
    const named = NAMES_ITS_CHAT.has(operation)
      ? params
      : isPage || operation === 'core.events.subscribe'
        ? params.scope
        : undefined;
    if (!isRecord(named) || !chatIds.has(named.chatId)) return undefined;
    if (isPage) {
      const result = finishedPage(
        turn,
        named,
        params.before !== undefined,
        (page) => screened(operation, page),
      );
      return { allow: true, result };
    }
    if (operation === 'core.chat.snapshot.get')
      return {
        allow: true,
        result: (snapshot) =>
          screened(
            operation,
            isRecord(snapshot) && Array.isArray(snapshot.pendingQuestions)
              ? {
                  ...snapshot,
                  pendingQuestions: snapshot.pendingQuestions.map(withLimit),
                }
              : snapshot,
          ),
      };
    if (
      operation === 'core.approval.pending.respond' &&
      !(isRecord(params.decision) && params.decision.behavior === 'deny') &&
      !allowable.has(String(params.requestId))
    )
      return undefined;
    if (operation === 'core.chat.question.respond')
      return { allow: true, accepts: answerable };
    if (operation === 'core.approval.pending.list')
      return { allow: true, result: ownCards };
    if (operation === 'core.approval.pending.events')
      return { allow: true, item: ownCardEvents() };
    return ALLOW;
  };
}

function refusal(
  kind: 'permission_denied' | 'conflict' | 'resource_exhausted' | 'unavailable',
  message: string,
  retry: 'never' | 'same_request' = 'never',
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: retry } });
}

const denied = (): CanopyOperationError =>
  refusal('permission_denied', "This device can't open this worktree.");

const notCreated = (): CanopyOperationError =>
  refusal('unavailable', "The chat couldn't be created.");

const samePairing = (a: RemoteDevicePairing, b: RemoteDevicePairing): boolean =>
  a.deviceId === b.deviceId && a.pairedAt === b.pairedAt;

const placeKey = ({ workspaceId, worktreeId }: ScopedCallerWorktree): string =>
  JSON.stringify([workspaceId, worktreeId]);

const callerKey = (
  { deviceId, pairedAt }: RemoteDevicePairing,
  place: ScopedCallerWorktree,
): string => JSON.stringify([deviceId, pairedAt, placeKey(place)]);

type PairedDevices = Pick<CoreRemoteControlHostFile, 'enabled' | 'devices'>;

const approves = (
  { enabled, devices }: PairedDevices,
  pairing: RemoteDevicePairing,
  workspaceId: string,
): boolean =>
  enabled &&
  devices.some(
    (device) =>
      samePairing(device, pairing) && device.workspaceIds.includes(workspaceId),
  );

const lists = (
  projects: RemoteFilesOnlyFeature['projects'],
  { workspaceId, worktreeId }: ScopedCallerWorktree,
): boolean =>
  projects.some(
    ({ id, worktrees }) =>
      id === workspaceId && worktrees.some((row) => row.id === worktreeId),
  );

type OneAtATime = <T>(
  task: () => Promise<T>,
  call?: RemoteDeviceCallLimit,
) => Promise<T>;

function oneAtATime(): OneAtATime {
  let waiting: (() => void)[] = [];
  let isBusy = false;
  const next = (): void => {
    const start = waiting.shift();
    isBusy = start !== undefined;
    start?.();
  };
  const turn = (call: RemoteDeviceCallLimit): Promise<void> =>
    new Promise((resolve, reject) => {
      const start = (): void => {
        stay();
        resolve();
      };
      const stay = whenOver(call, (error) => {
        waiting = waiting.filter((one) => one !== start);
        reject(error);
      });
      waiting.push(start);
      if (!isBusy) next();
    });
  return async (task, call = {}) => {
    refuseIfOver(call);
    await turn(call);
    try {
      refuseIfOver(call);
      return await task();
    } finally {
      next();
    }
  };
}

function assertServed(host: {
  readonly lifetime: string;
  readonly relayEnabled: boolean;
}): void {
  if (host.lifetime !== 'service' || host.relayEnabled !== true)
    throw new Error(
      'Paired browsers can start chats only on a service with browser connections on.',
    );
}

export function createRemoteDeviceChats(
  options: RemoteDeviceChatsOptions,
): RemoteDeviceChats {
  const { state, origins, dispatcher, authorityId } = options;
  assertServed(options.host);
  const limit = options.limit ?? MAX_CHATS_PER_PAIRING;
  const registry = createScopedCallerRegistry({ authorityId });
  const groups = REMOTE_DEVICE_OPEN_CHAT_GROUPS;
  const mayLaunch = groups.has('launch') && groups.has('approvalRespond');
  const families = Array.from(groups).flatMap((group) =>
    group === 'create' || (group === 'launch' && !mayLaunch)
      ? []
      : [SCOPED_CALLER_FAMILIES[group]],
  );
  const assertOpen = (group: RemoteDeviceChatGroup): void => {
    if (!groups.has(group)) throw denied();
  };
  const view = createRemoteDeviceChatScreen(options);
  let hostFile: CoreRemoteControlHostFile | undefined;
  const callers = new Map<string, Caller>();
  const own: CanopyCallerDescriptor = {
    principalId: OWN_CALLER,
    clientInstanceId: OWN_CALLER,
    authorityId,
    interfaceKind: 'daemon',
    grants: ['core.chat.write'],
  };
  let openable = new Set<string>();
  let projectChanges = 0;
  let disposed = false;
  const exclusive = oneAtATime();
  const turns = new Map<string, { run: OneAtATime; calls: number }>();
  const inTurn = async <T>(
    { deviceId }: RemoteDevicePairing,
    call: RemoteDeviceCallLimit,
    task: () => Promise<T>,
  ): Promise<T> => {
    const turn = turns.get(deviceId) ?? { run: oneAtATime(), calls: 0 };
    turns.set(deviceId, turn);
    turn.calls += 1;
    try {
      return await turn.run(task, call);
    } finally {
      turn.calls -= 1;
      if (turn.calls === 0) turns.delete(deviceId);
    }
  };
  const toWrite: typeof inTurn = (pairing, call, task) =>
    inTurn(pairing, call, () => exclusive(task, call));

  const assertApproved = async (
    pairing: RemoteDevicePairing,
    { workspaceId }: ScopedCallerWorktree,
  ): Promise<void> => {
    hostFile = await state.store.read();
    if (!approves(hostFile, pairing, workspaceId) || disposed) throw denied();
  };

  const servedFor = async (
    workspaceIds: readonly string[],
  ): Promise<RemoteFilesOnlyFeature['projects']> => {
    const seen = projectChanges;
    const approved = hostFile?.devices.flatMap((one) => one.workspaceIds) ?? [];
    const ids = [...new Set([...workspaceIds, ...approved])];
    const [open, read] = [new Set(callers.values()), new Set(ids)];
    const projects: RemoteFilesOnlyFeature['projects'] = [];
    while (ids.length > 0)
      projects.push(
        ...(await options.projects(
          ids.splice(0, REMOTE_FILES_ONLY_MAX_PROJECTS),
        )),
      );
    if (seen === projectChanges) {
      for (const id of read) openable.delete(id);
      for (const { id, worktrees } of projects)
        if (worktrees.length > 0 && !isUnapprovableWorkspace(id))
          openable.add(id);
    }
    endCallers(
      (caller) =>
        open.has(caller) &&
        read.has(caller.place.workspaceId) &&
        !lists(projects, caller.place),
    );
    return projects;
  };

  const chatsAt = async (
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
  ): Promise<readonly RemoteChatOrigin[]> => {
    await assertApproved(pairing, place);
    if (
      isUnapprovableWorkspace(place.workspaceId) ||
      !isOrdinaryWorktree(place)
    )
      throw denied();
    if (!lists(await servedFor([place.workspaceId]), place)) throw denied();
    return (await origins.read()).chats;
  };

  const stillPaired = async (
    chats: readonly RemoteChatOrigin[],
  ): Promise<RemoteChatOrigin[]> => {
    const { devices } = await state.store.read();
    return chats.filter((chat) =>
      devices.some(({ deviceId }) => deviceId === chat.deviceId),
    );
  };

  const save = async (chats: readonly RemoteChatOrigin[]): Promise<void> =>
    await origins.write({ version: 1, chats: await stillPaired(chats) });

  const endCallers = (ends: (caller: Caller) => boolean): void => {
    for (const [key, caller] of Array.from(callers))
      if (ends(caller)) {
        callers.delete(key);
        caller.record.revoke();
      }
  };

  const endUnapproved = (host: PairedDevices): void =>
    endCallers(
      ({ pairing, place }) => !approves(host, pairing, place.workspaceId),
    );

  const hostChanged = async (): Promise<void> => {
    try {
      hostFile = await state.store.read();
      endUnapproved(hostFile);
    } catch (error) {
      endCallers(() => true);
      throw error;
    }
    await exclusive(async () => {
      const { chats } = await origins.read();
      if ((await stillPaired(chats)).length < chats.length) await save(chats);
    });
  };
  const stopListening = state.onHostChanged((saved) => {
    endUnapproved(saved);
    hostChanged().catch(options.onError);
  });

  let readingProjects = false;
  const projectsChanged = async (): Promise<void> => {
    projectChanges += 1;
    openable = new Set();
    if (readingProjects) return;
    readingProjects = true;
    try {
      for (let seen = 0; seen !== projectChanges && callers.size > 0;) {
        seen = projectChanges;
        await servedFor(
          Array.from(callers.values(), ({ place }) => place.workspaceId),
        );
      }
    } catch (error) {
      endCallers(() => true);
      throw error;
    } finally {
      readingProjects = false;
    }
  };
  const stopListeningToProjects = options.onProjectsChanged(() => {
    projectsChanged().catch(options.onError);
  });

  const createChat = async (
    origin: RemoteChatOrigin,
  ): Promise<'created' | 'refused'> => {
    const { workspaceId: projectId, worktreeId, chatId } = origin;
    const result = await dispatcher.instruction(
      'core.chat.create',
      {
        projectId,
        worktreeId,
        commandId: chatId,
        action: {
          type: 'chat.create_tab',
          tabId: chatId,
          providerType: 'claude',
          approvalMode: 'ask',
          activate: false,
        },
        _meta: { idempotencyKey: chatId },
      },
      { caller: own, metadata: { idempotencyKey: chatId } },
    );
    const { outcome, reason } = isRecord(result) ? result : {};
    if (outcome === 'applied' || outcome === 'already_applied')
      return 'created';
    if (outcome === 'rejected' && reason !== CHAT_CHANGE_NOT_SAVED_REASON)
      return 'refused';
    throw notCreated();
  };

  const ownReply = async (
    { workspaceId: projectId, worktreeId }: ScopedCallerWorktree,
    chatId: string,
    messageId: string,
  ): Promise<OwnReply> => {
    const stored = await options.turnAttempts({ projectId, worktreeId });
    const starts = new ChatTurnLaunchAttemptsView(stored, 0);
    const [running] = starts
      .toLedger()
      .records.filter(
        (record) =>
          record.chatId === chatId &&
          record.messageId === messageId &&
          isRunning(record),
      )
      .sort((a, b) => b.admissionGeneration - a.admissionGeneration);
    const newest = starts.forMessage(chatId, messageId);
    const start =
      running ?? (newest?.outcome === 'failed' ? newest : undefined);
    return {
      start,
      parkedRef: newest?.state === 'parked' ? newest.attemptRef : undefined,
      hasEnded:
        !start &&
        (newest?.state === 'ended' ||
          (newest?.state === 'stopped' && isReplyStop(newest.stopRequestId))),
    };
  };

  const readList = async (
    scope: ScopedCallerWorktree,
  ): Promise<ChatList['items']> => {
    const { result } = CORE_QUERY_DEFINITIONS['core.chat.list'];
    const caller: CanopyCallerDescriptor = {
      ...own,
      grants: ['core.chat.read'],
    };
    let items: ChatList['items'] = [];
    let cursor: string | undefined;
    let changed = false;
    for (let read = 0; read < MAX_LIST_PAGES; read += 1) {
      try {
        const page = result.parse(
          await dispatcher.query(
            'core.chat.list',
            { scope, pageSize: 500, ...(cursor && { cursor }) },
            { caller },
          ),
        );
        items.push(...page.items);
        if (page.nextCursor === null) return items;
        cursor = page.nextCursor;
      } catch (error) {
        if (
          !(error instanceof CanopyOperationError) ||
          error.payload.kind !== 'conflict'
        )
          throw error;
        [items, cursor, changed] = [[], undefined, true];
      }
    }
    throw changed
      ? refusal(
          'conflict',
          'The chats in this worktree changed while they were read. Try again.',
          'same_request',
        )
      : refusal(
          'resource_exhausted',
          'This worktree has too many chats to look through.',
        );
  };

  const register = (
    pairing: RemoteDevicePairing,
    { workspaceId, worktreeId }: ScopedCallerWorktree,
    call: RemoteDeviceCallLimit,
  ): Promise<CanopyScopedAccess> =>
    inTurn(pairing, call, async () => {
      const place = { workspaceId, worktreeId };
      const key = callerKey(pairing, place);
      let chats: readonly RemoteChatOrigin[];
      let seen: number;
      do {
        seen = projectChanges;
        chats = await chatsAt(pairing, place);
        await assertApproved(pairing, place);
        refuseIfOver(call);
      } while (seen !== projectChanges);
      const held = callers.get(key);
      if (held) return held.record.access;
      const mine = chats.filter((chat) => callerKey(chat, chat) === key);
      const chatIds = new Set(mine.map(({ chatId }) => chatId));
      const mayOpen = (projectId: string): boolean =>
        hostFile !== undefined &&
        openable.has(projectId) &&
        approves(hostFile, pairing, projectId);
      const record = registry.approve({
        worktrees: [place],
        families,
        ...(mayLaunch && { launchAndRespond: true }),
        browser: JSON.stringify([pairing.deviceId, pairing.pairedAt]),
        narrow: narrowTo(
          chatIds,
          (operation, value) => view.screened(operation, value, mayOpen),
          options.turn,
        ),
      });
      callers.set(key, { pairing, place, chatIds, record });
      return record.access;
    });

  const chats: RemoteDeviceChats = {
    access: async (pairing, place, call = {}) => {
      refuseIfOver(call);
      await untilOver(call, view.refresh());
      const access = await register(pairing, place, call);
      refuseIfOver(call);
      return access;
    },
    admitted: async (pairing, place, call) => {
      const access = await chats.access(pairing, place, call);
      const { caller } = access;
      return withCanopyScopedAccess({ ...call, caller }, access);
    },
    openStream: async (
      pairing,
      place,
      operation,
      params,
      onFrame,
      session = new AbortController().signal,
      opening = { signal: session },
    ) => {
      const stop = new AbortController();
      let limit: ReturnType<typeof limitChatUpdates> | undefined;
      let access: AbortSignal | undefined;
      const close = (): void => {
        session.removeEventListener('abort', close);
        limit?.close();
        stop.abort();
      };
      const send = (frame: unknown): void => {
        try {
          onFrame(frame, access);
        } catch (error) {
          if (!stop.signal.aborted) options.onError(error);
          close();
        }
        if (isRecord(frame) && frame.kind === 'end') close();
      };
      session.addEventListener('abort', close);
      if (session.aborted) close();
      try {
        const allowed = await chats.access(pairing, place, opening);
        view.assertReady();
        refuseIfOver(opening);
        const { caller } = allowed;
        access = allowed.signal;
        const signal = AbortSignal.any([access, stop.signal]);
        if (operation === 'core.chat.events')
          limit = limitChatUpdates(send, signal, params);
        await dispatcher.openStream(
          operation,
          params,
          withCanopyScopedAccess(
            { caller, onFrame: limit?.onFrame ?? send, signal: stop.signal },
            allowed,
          ),
        );
        return { close };
      } catch (error) {
        close();
        throw error;
      }
    },
    list: async (pairing, { workspaceId, worktreeId }, call) => {
      assertOpen('history');
      const place = { workspaceId, worktreeId };
      await chats.access(pairing, place, call);
      const all = await readList(place);
      await chats.access(pairing, place, call);
      const chatIds = callers.get(callerKey(pairing, place))?.chatIds;
      if (!chatIds) throw denied();
      const items = all.filter(({ chatId }) => chatIds.has(chatId));
      const list = { items, nextCursor: null };
      return view.screened('core.chat.list', list, () => false);
    },
    create: (pairing, { commandId, workspaceId, worktreeId }, call = {}) =>
      toWrite(pairing, call, async () => {
        assertOpen('create');
        const place = { workspaceId, worktreeId };
        const chats = await chatsAt(pairing, place);
        const known = chats.find(
          (chat) => samePairing(chat, pairing) && chat.commandId === commandId,
        );
        if (known && placeKey(known) !== placeKey(place))
          throw refusal(
            'conflict',
            'This request was already used for another worktree.',
          );
        const { deviceId, pairedAt } = pairing;
        const origin = known ?? {
          deviceId,
          pairedAt,
          commandId,
          ...place,
          chatId: randomUUID(),
          created: false,
        };
        if (
          !known &&
          chats.filter((chat) => samePairing(chat, pairing)).length >= limit
        )
          throw refusal(
            'resource_exhausted',
            `This browser has started ${limit} chats on this computer, the most allowed. Pair it again to start more. It will no longer see these chats.`,
          );
        if (!origin.created) {
          await save(known ? chats : [...chats, origin]);
          await assertApproved(pairing, place);
          callers.get(callerKey(pairing, place))?.chatIds.add(origin.chatId);
          if ((await createChat(origin)) === 'refused') {
            if (!known) await save(chats);
            throw notCreated();
          }
          await save(
            (await origins.read()).chats
              .filter(
                (chat) =>
                  chat.deviceId !== deviceId || samePairing(chat, pairing),
              )
              .map((chat) => ({
                ...chat,
                created: chat.created || chat.chatId === origin.chatId,
              })),
          );
        }
        await assertApproved(pairing, place);
        return { chatId: origin.chatId };
      }),
    stop: async (pairing, { workspaceId, worktreeId }, reply, call = {}) => {
      assertOpen('stop');
      const scope = { workspaceId, worktreeId };
      const { chatId, messageId } = reply;
      const allowed = await register(pairing, scope, call);
      if (!callers.get(callerKey(pairing, scope))?.chatIds.has(chatId))
        throw denied();
      let { start, hasEnded } = await ownReply(scope, chatId, messageId);
      refuseIfOver(call);
      const limit = start ? {} : call;
      for (let tries = 0; start && tries < STOP_TRIES; tries += 1) {
        const { attemptRef, admissionGeneration, eventNamespace } = start;
        const answer = await dispatcher.instruction(
          'core.chat.turn.cancel',
          {
            chatId,
            reason: 'user',
            attempt: {
              scope,
              messageId,
              eventNamespace,
              attemptRef,
              admissionGeneration,
              turnRunId: start.claim?.turnRunId ?? attemptRef,
              stopRequestId: daemonTurnAttemptStopRequestId(attemptRef),
            },
          },
          withCanopyScopedAccess({ caller: allowed.caller }, allowed),
        );
        const outcome = isRecord(answer) ? answer.attemptStop : undefined;
        const now = await ownReply(scope, chatId, messageId);
        const isOther = now.start && now.start.attemptRef !== attemptRef;
        const isStopped =
          outcome === 'stopped' ||
          (outcome === 'already_settled' && now.parkedRef !== attemptRef);
        hasEnded = now.hasEnded || (isStopped && !isOther);
        start = hasEnded ? undefined : now.start;
      }
      if ((await register(pairing, scope, limit)) !== allowed) throw denied();
      if (!hasEnded) throw stopUnconfirmed();
    },
    dispose: () => {
      disposed = true;
      stopListening();
      stopListeningToProjects();
      endCallers(() => true);
    },
  };
  return chats;
}
