import type {
  BotSignInItem,
  BotSignInResolution,
} from '@canopy/protocol/canopy-core';

export interface BotSignInsApi {
  list(request: { readonly botId?: string }): Promise<BotSignInsListResponse>;
  resolve(request: {
    readonly botId: string;
    readonly itemId: string;
    readonly resolution: BotSignInResolution;
  }): Promise<BotSignInsResolveResponse>;
  onNeeded(callback: (event: BotSignInNeededNotice) => void): () => void;
}

export interface BotSignInNeededNotice {
  readonly itemId: string;
  readonly botId: string;
  readonly origin: string;
  readonly runTitle: string | null;
}

export type BotSignInsListResponse =
  | { readonly kind: 'ok'; readonly items: readonly BotSignInItem[] }
  | { readonly kind: 'unavailable' };

export type BotSignInsResolveResponse =
  | { readonly kind: 'ok'; readonly result: 'resolved' | 'not_found' }
  | { readonly kind: 'unavailable' };
