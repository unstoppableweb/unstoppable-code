import {
  canopyInvalidArgumentError,
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  RemoteDeviceCallLimit,
  RemoteDeviceFrameSink,
} from './remote-device-call';
import type {
  RemoteDeviceChats,
  RemoteDevicePairing,
} from './remote-device-chat';
import {
  REMOTE_DEVICE_OPEN_CHAT_GROUPS,
  type RemoteDeviceChatGroup,
} from './remote-device-chat-open';
import type { ScopedCallerWorktree } from './scoped-caller-places';

const READS = [
  ['core.chat.list', 'history'],
  ['core.chat.snapshot.get', 'history'],
  ['core.chat.transcript.page', 'history'],
] as const;

const INSTRUCTIONS = [
  ['core.chat.create', 'create'],
  ['core.chat.message.send', 'send'],
  ['core.chat.turn.launch', 'launch'],
  ['core.chat.turn.cancel', 'stop'],
  ['core.chat.question.respond', 'answer'],
  ['core.approval.pending.respond', 'approvalRespond'],
] as const;

const STREAMS = [
  ['core.chat.events', 'events'],
  ['core.approval.pending.events', 'approvalRead'],
] as const;

function open<Name extends string>(
  operations: readonly (readonly [Name, RemoteDeviceChatGroup])[],
): Name[] {
  return operations
    .filter(([, group]) => REMOTE_DEVICE_OPEN_CHAT_GROUPS.has(group))
    .map(([name]) => name);
}

export function remoteDeviceChatOperations(): {
  readonly reads: (typeof READS)[number][0][];
  readonly instructions: (typeof INSTRUCTIONS)[number][0][];
  readonly streams: (typeof STREAMS)[number][0][];
} {
  return {
    reads: open(READS),
    instructions: open(INSTRUCTIONS),
    streams: open(STREAMS),
  };
}

const isChatCall = (name: string): boolean =>
  /^core\.(?:chat|approval)\./u.test(name);

const text = (value: unknown): string => {
  if (typeof value === 'string' && value !== '' && value.length <= 512)
    return value;
  throw canopyInvalidArgumentError('Invalid operation parameters.');
};

const placeOf = (params: unknown): ScopedCallerWorktree => {
  const outer = isRecord(params) ? params : {};
  const at = isRecord(outer.scope) ? outer.scope : outer;
  const { workspaceId = at.projectId, worktreeId } = at;
  return { workspaceId: text(workspaceId), worktreeId: text(worktreeId) };
};

const PLACE = ['workspaceId', 'worktreeId'];
const withOnly = (
  value: unknown,
  ...names: string[]
): Record<string, unknown> => {
  if (isRecord(value) && Object.keys(value).every((key) => names.includes(key)))
    return value;
  throw canopyInvalidArgumentError('Invalid operation parameters.');
};
const commandWith = (
  params: unknown,
  ...names: string[]
): Record<string, unknown> => {
  const own = withOnly(params, ...PLACE, '_meta', ...names);
  withOnly(own._meta ?? {}, 'idempotencyKey');
  return own;
};

export interface RemoteDeviceCalls {
  readonly dispatcher: Pick<
    CanopyDispatcher,
    'query' | 'instruction' | 'openStream'
  >;
  readonly chats?: RemoteDeviceChats;
}

interface RemoteDeviceCall extends RemoteDeviceCallLimit {
  readonly caller: CanopyCallerDescriptor;
  readonly signal: AbortSignal;
}

type Call = (
  name: string,
  params: unknown,
  call: RemoteDeviceCall,
) => Promise<unknown>;

export function routeRemoteDeviceCalls(
  { dispatcher, chats }: RemoteDeviceCalls,
  pairing: RemoteDevicePairing,
): {
  readonly query: Call;
  readonly instruction: Call;
  readonly openStream: (
    name: string,
    params: unknown,
    call: RemoteDeviceCall & { readonly onFrame: RemoteDeviceFrameSink },
    opening?: RemoteDeviceCallLimit,
  ) => Promise<{ close(): void }>;
} {
  const available = (): RemoteDeviceChats => {
    if (chats) return chats;
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: "Chats aren't available on this computer right now.",
      retry: { kind: 'never' },
    });
  };
  const admitted = async (
    name: string,
    params: unknown,
    call: RemoteDeviceCall,
  ): Promise<RemoteDeviceCall> => {
    if (!isChatCall(name)) return call;
    const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {};
    const { idempotencyKey } = meta;
    const metadata = {
      ...call.metadata,
      ...(typeof idempotencyKey === 'string' && { idempotencyKey }),
    };
    const own = { ...call, metadata };
    return await available().admitted(pairing, placeOf(params), own);
  };
  return {
    query: async (name, params, call) => {
      if (name === 'core.chat.list') {
        const { scope } = withOnly(params, 'scope');
        const place = placeOf(withOnly(scope, ...PLACE));
        return await available().list(pairing, place, call);
      }
      const options = await admitted(name, params, call);
      return await dispatcher.query(name, params, options);
    },
    instruction: async (name, params, call) => {
      if (name === 'core.chat.create') {
        const { commandId } = commandWith(params, 'commandId');
        const request = { ...placeOf(params), commandId: text(commandId) };
        return await available().create(pairing, request, call);
      }
      if (name === 'core.chat.turn.cancel') {
        const own = commandWith(params, 'chatId', 'messageId');
        const reply = {
          chatId: text(own.chatId),
          messageId: text(own.messageId),
        };
        return await available().stop(pairing, placeOf(params), reply, call);
      }
      const options = await admitted(name, params, call);
      return await dispatcher.instruction(name, params, options);
    },
    openStream: async (name, params, call, opening) => {
      if (
        name !== 'core.chat.events' &&
        name !== 'core.approval.pending.events'
      )
        return await dispatcher.openStream(name, params, call);
      const { signal, onFrame } = call;
      const at = placeOf(params);
      const own = available();
      return await own.openStream(
        pairing,
        at,
        name,
        params,
        onFrame,
        signal,
        opening,
      );
    },
  };
}
