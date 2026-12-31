import type {
  CanopyErrorPayload,
  CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';

export interface CanopyChannelCapsInput {
  readonly maxChunkBytes: number;
  readonly maxBufferedChunks: number;
}

export interface CanopyChannelOpenRequest {
  readonly kind: string;
  readonly leaseId: string;
  readonly caps: CanopyChannelCapsInput;
}

export interface CanopyChannelOpenAttempt extends CanopyChannelOpenRequest {
  readonly channelId: string;
}

export interface CanopyChannelListenerOptions {
  readonly admit?: (
    attempt: CanopyChannelOpenAttempt,
  ) => CanopyErrorPayload | null;
}

export interface CanopyByteChannel {
  readonly channelId: string;
  readonly kind: string;
  readonly leaseId: string;
  readonly caps: CanopyChannelCapsInput;
  readonly signal: AbortSignal;
  write(bytes: Uint8Array): Promise<void>;
  read(options?: { readonly signal?: AbortSignal }): Promise<Uint8Array | null>;
  close(error?: CanopyErrorPayload): void;
}

export interface CanopyConnectionPeer {
  readonly uid: number;
  readonly pid: number;
}

export interface CanopyFramedConnection {
  readonly connectionId: string;
  readonly transportClosed?: Promise<void>;
  readonly peer?: CanopyConnectionPeer | null;
  readonly livingPeer?: (() => CanopyConnectionPeer | null) | undefined;
  readonly signal: AbortSignal;
  readonly maxMessageBytes?: number;
  allowPeerMessageBytes?(bytes: number): void;
  send(
    message: CanopyJsonRpcMessage,
    options?: {
      readonly beforeWrite?: () => void;
      readonly headers?: Readonly<Record<string, string>>;
      readonly background?: boolean;
      readonly keepalive?: boolean;
    },
  ): Promise<void>;
  receive(options?: {
    readonly signal?: AbortSignal;
  }): Promise<CanopyJsonRpcMessage>;
  receivedBytes?(message: CanopyJsonRpcMessage): number | undefined;
  openChannel(request: CanopyChannelOpenRequest): Promise<CanopyByteChannel>;
  onChannel(
    listener: (channel: CanopyByteChannel) => void,
    options?: CanopyChannelListenerOptions,
  ): () => void;
  close(error?: CanopyErrorPayload): void;
}
