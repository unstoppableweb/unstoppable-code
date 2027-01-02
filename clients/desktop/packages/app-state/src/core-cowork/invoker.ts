import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

export interface CoreCoworkInvoker {
  request(
    method: string,
    params: Record<string, unknown>,
    options?: { readonly headers?: Readonly<Record<string, string>> },
  ): Promise<CanopyCoreRelayLikeReply>;
  openStream(
    method: string,
    params: Record<string, unknown>,
  ): Promise<CoreCoworkStream>;
}

export interface CoreCoworkStream {
  next(): Promise<{ done: true } | { done: false; value: unknown }>;
  close(): Promise<void>;
}

export type CanopyCoreRelayLikeReply =
  | { ok: true; value: unknown }
  | { ok: false; error: CanopyErrorPayload };

export class CoreCoworkRequestError extends Error {
  readonly payload: CanopyErrorPayload;

  constructor(payload: CanopyErrorPayload) {
    super(payload.message);
    this.name = 'CoreCoworkRequestError';
    this.payload = payload;
  }
}
