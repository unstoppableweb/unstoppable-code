import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import type {
  CanopyScopedAccess,
  CanopyScopedItem,
} from '@canopy/core-runtime/node';
import type {
  RemoteChatOrigin,
  RemoteChatOriginStore,
  RemoteControlHostState,
} from '@canopy/core-runtime/node/remote-control-host';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type {
  CanopyCallerDescriptor,
  CoreRemoteControlHostFile,
} from '@canopy/protocol/canopy-core';
import type { RemoteFilesOnlyFeature } from '@canopy/protocol/remote-control';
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
const OWN_CALLER = 'daemon:remote-device-chats';

export interface RemoteDevicePairing {
  readonly deviceId: string;
  readonly pairedAt: string;
}

export interface RemoteDeviceChatsOptions {
  readonly host: { readonly lifetime: 'service'; readonly relayEnabled: true };
  readonly state: Pick<RemoteControlHostState, 'store' | 'onHostChanged'>;
  readonly origins: RemoteChatOriginStore;
  readonly dispatcher: Pick<CanopyDispatcher, 'instruction'>;
  readonly authorityId: string;
  readonly projects: (
    workspaceIds: readonly string[],
  ) => Promise<RemoteFilesOnlyFeature['projects']>;
  readonly onProjectsChanged: (listener: () => void) => () => void;
  readonly onError: (error: unknown) => void;
  readonly limit?: number;
}

export interface RemoteDeviceChats {
  access(
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
  ): Promise<CanopyScopedAccess>;
  create(
    pairing: RemoteDevicePairing,
    request: ScopedCallerWorktree & { readonly commandId: string },
  ): Promise<{ readonly chatId: string }>;
  dispose(): void;
}

interface Caller {
  readonly pairing: RemoteDevicePairing;
  readonly place: ScopedCallerWorktree;
  readonly chatIds: Set<string>;
  readonly record: ScopedCallerRecord;
}

const NAMES_ITS_CHAT: ReadonlySet<string> = new Set([
  'core.chat.message.send',
  'core.chat.turn.launch',
  'core.chat.turn.cancel',
  'core.approval.pending.list',
  'core.approval.pending.events',
  'core.approval.pending.respond',
  'core.approval.pending.dismiss',
]);

const CHAT_FIELD_OF_CHANGE: ReadonlyMap<unknown, 'chatId' | 'tabId'> = new Map([
  ['transcript.updated', 'chatId'],
  ['message.upserted', 'chatId'],
  ['message.removed', 'chatId'],
  ['pending_question.removed', 'chatId'],
  ['runtime.patched', 'chatId'],
  ['chat.initiated', 'chatId'],
  ['tab.metadata_patched', 'tabId'],
  ['tab.removed', 'tabId'],
]);

function chatOfChange(change: unknown): unknown {
  if (!isRecord(change)) return undefined;
  if (change.type === 'pending_question.upserted')
    return isRecord(change.question) ? change.question.chatId : undefined;
  const field = CHAT_FIELD_OF_CHANGE.get(change.type);
  return field && change[field];
}

const ALLOW: ScopedCallerNarrowing = { allow: true };
const SKIP: CanopyScopedItem = { kind: 'skip' };

function narrowTo(
  chatIds: ReadonlySet<unknown>,
): (operation: string, params: unknown) => ScopedCallerNarrowing | undefined {
  const ownChanges = (item: unknown): CanopyScopedItem | undefined => {
    if (!isRecord(item) || !Array.isArray(item.changes)) return undefined;
    const changes = item.changes.filter((change) =>
      chatIds.has(chatOfChange(change)),
    );
    return changes.length === 0
      ? SKIP
      : { kind: 'item', item: { ...item, changes } };
  };
  const isOwnCard = (card: unknown): boolean =>
    isRecord(card) &&
    isRecord(card.presentation) &&
    chatIds.has(card.presentation.chatId);
  const ownCards = (result: unknown): unknown =>
    isRecord(result) && Array.isArray(result.pending)
      ? { ...result, pending: result.pending.filter(isOwnCard) }
      : undefined;
  const ownCardEvents = (): NonNullable<ScopedCallerNarrowing['item']> => {
    const shown = new Set<string>();
    return (item) => {
      if (!isRecord(item) || typeof item.requestId !== 'string')
        return undefined;
      if (item.kind === 'deliver' && isOwnCard(item))
        remember(shown, item.requestId, MAX_SHOWN_CARDS);
      else if (item.kind === 'deliver' || !shown.has(item.requestId))
        return SKIP;
      if (item.kind === 'settled') shown.delete(item.requestId);
      return { kind: 'item', item };
    };
  };
  return (operation, params) => {
    if (operation === 'core.events.ack') return ALLOW;
    if (operation === 'core.chat.events')
      return { allow: true, item: ownChanges };
    if (!isRecord(params)) return undefined;
    const named = NAMES_ITS_CHAT.has(operation)
      ? params
      : operation === 'core.events.subscribe'
        ? params.scope
        : undefined;
    if (!isRecord(named) || !chatIds.has(named.chatId)) return undefined;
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
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

const denied = (): CanopyOperationError =>
  refusal('permission_denied', "This device can't open this worktree.");

const samePairing = (a: RemoteDevicePairing, b: RemoteDevicePairing): boolean =>
  a.deviceId === b.deviceId && a.pairedAt === b.pairedAt;

const placeKey = ({ workspaceId, worktreeId }: ScopedCallerWorktree): string =>
  JSON.stringify([workspaceId, worktreeId]);

const callerKey = (
  { deviceId, pairedAt }: RemoteDevicePairing,
  place: ScopedCallerWorktree,
): string => JSON.stringify([deviceId, pairedAt, placeKey(place)]);

const approves = (
  { enabled, devices }: CoreRemoteControlHostFile,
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
  const callers = new Map<string, Caller>();
  const own: CanopyCallerDescriptor = {
    principalId: OWN_CALLER,
    clientInstanceId: OWN_CALLER,
    authorityId,
    interfaceKind: 'daemon',
    grants: ['core.chat.write'],
  };
  let disposed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const assertApproved = async (
    pairing: RemoteDevicePairing,
    { workspaceId }: ScopedCallerWorktree,
  ): Promise<void> => {
    if (!approves(await state.store.read(), pairing, workspaceId) || disposed)
      throw denied();
  };

  const chatsAt = async (
    pairing: RemoteDevicePairing,
    place: ScopedCallerWorktree,
  ): Promise<readonly RemoteChatOrigin[]> => {
    await assertApproved(pairing, place);
    if (
      isUnapprovableWorkspace(place.workspaceId) ||
      !isOrdinaryWorktree(place) ||
      !lists(await options.projects([place.workspaceId]), place)
    )
      throw denied();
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

  const hostChanged = async (): Promise<void> => {
    try {
      const file = await state.store.read();
      endCallers(
        ({ pairing, place }) => !approves(file, pairing, place.workspaceId),
      );
    } catch (error) {
      endCallers(() => true);
      throw error;
    }
    await exclusive(async () => {
      const { chats } = await origins.read();
      if ((await stillPaired(chats)).length < chats.length) await save(chats);
    });
  };
  const stopListening = state.onHostChanged(() => {
    hostChanged().catch(options.onError);
  });

  let projectChanges = 0;
  let readingProjects = false;
  const projectsChanged = async (): Promise<void> => {
    projectChanges += 1;
    if (readingProjects) return;
    readingProjects = true;
    try {
      for (let seen = 0; seen !== projectChanges && callers.size > 0;) {
        seen = projectChanges;
        const open = new Set(callers.values());
        const projects = await options.projects([
          ...new Set(Array.from(open, ({ place }) => place.workspaceId)),
        ]);
        endCallers(
          (caller) => open.has(caller) && !lists(projects, caller.place),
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

  const createChat = async (origin: RemoteChatOrigin): Promise<void> => {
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
          approvalMode: 'ask',
          activate: false,
        },
        _meta: { idempotencyKey: chatId },
      },
      { caller: own, metadata: { idempotencyKey: chatId } },
    );
    if (
      !isRecord(result) ||
      (result.outcome !== 'applied' && result.outcome !== 'already_applied')
    )
      throw refusal('unavailable', "The chat couldn't be created.");
  };

  return {
    access: (pairing, { workspaceId, worktreeId }) =>
      exclusive(async () => {
        const place = { workspaceId, worktreeId };
        const key = callerKey(pairing, place);
        let chats: readonly RemoteChatOrigin[];
        let seen: number;
        do {
          seen = projectChanges;
          chats = await chatsAt(pairing, place);
          await assertApproved(pairing, place);
        } while (seen !== projectChanges);
        const held = callers.get(key);
        if (held) return held.record.access;
        const mine = chats.filter((chat) => callerKey(chat, chat) === key);
        const chatIds = new Set(mine.map(({ chatId }) => chatId));
        const record = registry.approve({
          worktrees: [place],
          families: Object.values(SCOPED_CALLER_FAMILIES),
          launchAndRespond: true,
          narrow: narrowTo(chatIds),
        });
        callers.set(key, { pairing, place, chatIds, record });
        return record.access;
      }),
    create: (pairing, { commandId, workspaceId, worktreeId }) =>
      exclusive(async () => {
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
          await createChat(origin);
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
    dispose: () => {
      disposed = true;
      stopListening();
      stopListeningToProjects();
      endCallers(() => true);
    },
  };
}
