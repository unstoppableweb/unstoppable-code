import type { ChannelSetupNotice } from './ports';

export const CHANNEL_UNNAMED_COMPUTER = 'Computer';

export type ChannelId = 'slack' | 'discord' | 'telegram' | 'webhook' | 'test';

export interface ChannelCapabilities {
  readonly threads: 'native' | 'topics' | 'none';
  readonly groups: boolean;
  readonly historyRead: boolean;
  readonly editMessages: boolean;
  readonly maxMessageChars: number;
  readonly workingIndicator: 'reaction' | 'typing' | 'status' | 'none';
}

export type ChannelLinkFlow = 'oidc' | 'oauth' | 'deep_link' | 'code' | 'token';

export interface ConversationAddress {
  readonly channel: ChannelId;
  readonly realm: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly senderId: string;
}

export type ChannelMessageKind =
  | 'mention'
  | 'follow_up'
  | 'ambient'
  | 'direct_message';

export type ChannelSurface = 'thread' | 'dm';

export interface InboundMessage {
  readonly eventKey: string;
  readonly address: ConversationAddress;
  readonly messageId: string;
  readonly kind: ChannelMessageKind;
  readonly text: string;
  readonly fileCount: number;
  readonly sentAt: Date;
  readonly senderRealm?: string;
  readonly enterpriseId?: string;
}

export type ChannelIngressResult =
  | { readonly kind: 'challenge'; readonly body: string }
  | { readonly kind: 'message'; readonly message: InboundMessage }
  | { readonly kind: 'ignored'; readonly reason: string };

export type ChannelVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ChannelIngress {
  verify(headers: Headers, rawBody: string): ChannelVerifyResult;
  parse(rawBody: string): ChannelIngressResult;
}

export interface ChannelReplyTarget {
  readonly conversationId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly senderId: string;
}

export type ChannelPostAgent =
  | {
      readonly kind: 'orchestrator';
      readonly imageUrl?: string;
    }
  | {
      readonly kind: 'bot';
      readonly name: string;
      readonly imageUrl?: string;
    };

export interface ChannelPostAuthor {
  readonly userId: number;
  readonly agent: ChannelPostAgent;
}

export const CHANNEL_RATE_LIMITED = 'ratelimited';

export type ChannelCallResult =
  | { readonly ok: true; readonly ref: string | null }
  | {
      readonly ok: false;
      readonly error: string;
      readonly retryAfterMs?: number;
    };

export type ChannelFailureClass = 'permanent' | 'unknown' | 'transient';

export type ChannelFindResult =
  | {
      readonly found: true;
      readonly ref: string | null;
      readonly text?: string;
    }
  | { readonly found: false }
  | { readonly incomplete: true }
  | { readonly error: string; readonly retryAfterMs?: number };

export interface ChannelFindWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

export interface ChannelDispatchEgress<C> {
  postPrivate(
    credential: C,
    target: ChannelReplyTarget,
    text: string,
    surface: ChannelSurface,
  ): Promise<ChannelCallResult>;
  postKeyed(
    credential: C,
    target: ChannelReplyTarget,
    text: string,
    key: string,
    author: ChannelPostAuthor,
  ): Promise<ChannelCallResult>;
  findKeyed(
    credential: C,
    target: ChannelReplyTarget,
    key: string,
  ): Promise<
    'found' | 'not_found' | { readonly error: string; retryAfterMs?: number }
  >;
  mark(
    credential: C,
    target: ChannelReplyTarget,
    mark: 'pending' | 'stopped',
  ): Promise<ChannelCallResult>;
  setWorking(
    credential: C,
    target: ChannelReplyTarget,
    title: string | null,
  ): Promise<ChannelCallResult>;
  classifyFailure(error: string): ChannelFailureClass;
  isWorkingUnavailable(error: string): boolean;
}

export interface ChannelReplyEgress<C> {
  postKeyed(
    credential: C,
    target: ChannelReplyTarget,
    text: string,
    key: string,
    author: ChannelPostAuthor,
  ): Promise<ChannelCallResult>;
  findPosted(
    credential: C,
    target: ChannelReplyTarget,
    key: string,
    window: ChannelFindWindow,
  ): Promise<ChannelFindResult>;
  editPosted(
    credential: C,
    target: ChannelReplyTarget,
    ref: string,
    text: string,
    author: ChannelPostAuthor,
  ): Promise<ChannelCallResult>;
  markPending?(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  clearPending(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  endWorking(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  isUnknownDelivery(error: string): boolean;
  isPermanent(error: string): boolean;
  isPermanentEdit(error: string): boolean;
  isWorkingUnavailable(error: string): boolean;
}

export interface ChannelCopy {
  stale(surface: ChannelSurface): string;
  offline(computerName: string, surface: ChannelSurface): string;
  threadRefused(surface: ChannelSurface): string;
  desktopRefused(surface: ChannelSurface): string;
  busy(surface: ChannelSurface): string;
  gaveUp(surface: ChannelSurface): string;
  greeting(
    eventKey: string,
    target: ChannelReplyTarget,
    surface: ChannelSurface,
  ): string;
  setupNotice(notice: ChannelSetupNotice, surface: ChannelSurface): string;
  compose(
    prepared: string,
    input: {
      readonly kind: ChannelMessageKind;
      readonly threadReply: boolean;
      readonly fileCount: number;
    },
  ): string;
  sessionTitle(prepared: string): string | null;
  readonly replyBodyMax: number;
  readonly statusLineMax: number;
  render(markdown: string, budget: number): ChannelRenderedText;
  truncationNote(): string;
  handoffNote(title: string | null): string;
  handoffTitle(title: string): string;
  mentionPrefix(target: ChannelReplyTarget, surface: ChannelSurface): string;
  approval(target: ChannelReplyTarget, surface: ChannelSurface): string;
  status(
    target: ChannelReplyTarget,
    surface: ChannelSurface,
    kind: 'deadline' | 'turn_stopped' | 'not_found',
  ): string;
  statusLine(raw: string): string;
  cardText(base: string, line?: string): string;
  cardBase(text: string, edited: boolean): string;
  trackingLine(kind: ChannelTrackingLine): string;
  trackingExpiredPost(): string;
  trackingTurnStopped(
    target: ChannelReplyTarget,
    surface: ChannelSurface,
  ): string;
}

export type ChannelTrackingLine =
  | 'stopped'
  | 'finished'
  | 'superseded'
  | 'expired'
  | 'approval'
  | 'over_cap';

export interface ChannelRenderedText {
  readonly body: string;
  readonly truncated: boolean;
}

export interface ChannelAdapter<C> {
  readonly id: ChannelId;
  readonly capabilities: ChannelCapabilities;
  readonly linking: ChannelLinkFlow;
  readonly ingress?: ChannelIngress;
  prepareText(raw: string, credential: C): string;
  readonly copy: ChannelCopy;
  readonly dispatch: ChannelDispatchEgress<C>;
  readonly reply: ChannelReplyEgress<C>;
}
