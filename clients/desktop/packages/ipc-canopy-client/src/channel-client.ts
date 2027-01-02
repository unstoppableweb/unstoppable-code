import { OPERATION_UNSUPPORTED_CODE, type Unsubscribe } from '@canopy/app-core';
import { restoreIpcRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import type {
  REMOTE_IPC_CHANNELS,
  RemoteIpcChannel,
} from '@canopy/protocol/remote-control/channels';
import type {
  BrowserRemoteIpcTransport,
  InvokeDeadline,
} from '@canopy/protocol/remote-control';

export type Decoder<T> = (value: unknown) => value is T;

export const REMOTE_IPC_UNAUTHORIZED_CODE = 'remote_ipc_channel_unauthorized';
export const REMOTE_IPC_MALFORMED_REPLY_CODE = 'remote_ipc_malformed_reply';
export { OPERATION_UNSUPPORTED_CODE };

export class RemoteIpcChannelUnauthorizedError extends Error {
  readonly code = REMOTE_IPC_UNAUTHORIZED_CODE;
  constructor(readonly channel: string) {
    super(`This connection can't use "${channel}".`);
    this.name = 'RemoteIpcChannelUnauthorizedError';
  }
}

export class RemoteIpcMalformedReplyError extends Error {
  readonly code = REMOTE_IPC_MALFORMED_REPLY_CODE;
  constructor(readonly channel: string) {
    super(`Malformed reply on ${channel}`);
    this.name = 'RemoteIpcMalformedReplyError';
  }
}

export class UnsupportedOperationError extends Error {
  readonly code = OPERATION_UNSUPPORTED_CODE;
  constructor(
    readonly operation: string,
    message: string,
  ) {
    super(message);
    this.name = 'UnsupportedOperationError';
  }
}

export interface ChannelClient {
  invoke<T>(
    channel: RemoteIpcChannel,
    decode: Decoder<T>,
    ...args: unknown[]
  ): Promise<T>;
  invokeWithInstallRefreshToken(
    channel: typeof REMOTE_IPC_CHANNELS.pluginsInstallPlugin,
    args: readonly unknown[],
    installRefreshToken: string,
  ): Promise<unknown>;
  invokeWithDeadline?<T>(
    channel: RemoteIpcChannel,
    decode: Decoder<T>,
    deadline: InvokeDeadline,
    ...args: unknown[]
  ): Promise<T>;
  invokeVoid(channel: RemoteIpcChannel, ...args: unknown[]): Promise<void>;
  listen<T>(
    channel: RemoteIpcChannel,
    accept: Decoder<T>,
    listener: (payload: T) => void,
  ): Unsubscribe;
}

export interface ChannelClientOptions {
  readonly authorizedChannels?: ReadonlySet<string>;
}

export function createChannelClient(
  transport: BrowserRemoteIpcTransport,
  options: ChannelClientOptions = {},
): ChannelClient {
  const authorize = (channel: string): void => {
    if (
      options.authorizedChannels !== undefined &&
      !options.authorizedChannels.has(channel)
    ) {
      throw new RemoteIpcChannelUnauthorizedError(channel);
    }
  };
  const call = async (
    channel: RemoteIpcChannel,
    args: readonly unknown[],
    installRefreshToken?: string,
    deadline?: InvokeDeadline,
  ): Promise<unknown> => {
    try {
      authorize(channel);
    } catch (error) {
      deadline?.onSettled?.();
      throw error;
    }
    try {
      if (deadline !== undefined && transport.invokeWithDeadline)
        return await transport.invokeWithDeadline(channel, args, deadline);
      if (
        installRefreshToken !== undefined &&
        transport.invokeWithInstallRefreshToken !== undefined
      )
        return await transport.invokeWithInstallRefreshToken(
          channel,
          args,
          installRefreshToken,
        );
      return await transport.invoke(channel, ...args);
    } catch (error) {
      return restoreIpcRejection(error);
    }
  };
  return {
    async invoke<T>(
      channel: RemoteIpcChannel,
      decode: Decoder<T>,
      ...args: unknown[]
    ): Promise<T> {
      const reply = await call(channel, args);
      if (!decode(reply)) throw new RemoteIpcMalformedReplyError(channel);
      return reply;
    },
    ...(transport.invokeWithDeadline === undefined
      ? {}
      : {
          async invokeWithDeadline<T>(
            channel: RemoteIpcChannel,
            decode: Decoder<T>,
            deadline: InvokeDeadline,
            ...args: unknown[]
          ): Promise<T> {
            const reply = await call(channel, args, undefined, deadline);
            if (!decode(reply)) throw new RemoteIpcMalformedReplyError(channel);
            return reply;
          },
        }),
    invokeWithInstallRefreshToken: (channel, args, installRefreshToken) =>
      call(channel, args, installRefreshToken),
    async invokeVoid(
      channel: RemoteIpcChannel,
      ...args: unknown[]
    ): Promise<void> {
      await call(channel, args);
    },
    listen<T>(
      channel: RemoteIpcChannel,
      accept: Decoder<T>,
      listener: (payload: T) => void,
    ): Unsubscribe {
      authorize(channel);
      const remove = transport.on(channel, (payload: unknown): void => {
        if (accept(payload)) listener(payload);
      });
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        remove();
      };
    },
  };
}
