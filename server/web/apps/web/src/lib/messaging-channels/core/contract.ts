// ---------------------------------------------------------------------------
// The messaging channel adapter contract (CAN-9003).
//
// A messaging channel lets a person talk to their own computer's Orchestrator
// from a chat app. The shared channel core (this directory) owns everything
// that doesn't depend on the app: recording each message once with its text
// encrypted, the IDs-only jobs, the sender's link to an account and one
// computer, sending to the Orchestrator without ever starting a turn twice,
// waiting for and reading the answer, the sleeping computer, the follow-up
// window and the stop command, setup notices and posting a handed-off task's
// result. An adapter (`../adapters/<id>`) owns only what the app decides:
// verifying and parsing its webhook, how linking works, rendering and
// splitting text, and the calls that post, read back and show "working".
//
// The boundary is enforced in ESLint: the core never imports a platform SDK
// or an adapter, and an adapter never imports Prisma, Pub/Sub or Remote
// Control. Every adapter call returns a typed result and never throws.
// ---------------------------------------------------------------------------

import type { ChannelSetupNotice } from './ports';

/**
 * The name a linked computer gets when neither presence nor pairing names it
 * (CAN-7607). Slack's `SLACK_UNNAMED_COMPUTER` is this value.
 */
export const CHANNEL_UNNAMED_COMPUTER = 'Computer';

/** The channels the core knows. `test` is the local test adapter's. */
export type ChannelId = 'slack' | 'discord' | 'telegram' | 'webhook' | 'test';

/** What a channel can do; the core and the desktop read it, never the id. */
export interface ChannelCapabilities {
  /** Slack threads; Telegram forum topics; none for a flat chat. */
  readonly threads: 'native' | 'topics' | 'none';
  /** Whether the bot can be addressed in a group, not only one-on-one. */
  readonly groups: boolean;
  /** Whether the bot can read earlier messages of a conversation. */
  readonly historyRead: boolean;
  readonly editMessages: boolean;
  /** The longest message the app accepts, in characters. */
  readonly maxMessageChars: number;
  /** How "working on it" shows while the Orchestrator answers. */
  readonly workingIndicator: 'reaction' | 'typing' | 'status' | 'none';
}

/**
 * How a person proves they own an identity on the app. `oauth` is an OAuth
 * sign-in that only reads who the person is (Discord, CAN-9007). `token` is
 * the personal webhook's (CAN-9006): a token created in settings is the link.
 */
export type ChannelLinkFlow = 'oidc' | 'oauth' | 'deep_link' | 'code' | 'token';

/**
 * Where a message was said. Provider, realm, conversation, thread and sender
 * are separate fields, and a tab is derived from all of them, so two bots
 * that see the same numeric chat id never collide and two people in one
 * group get two tabs.
 */
export interface ConversationAddress {
  readonly channel: ChannelId;
  /** The app-side tenant: a Slack team and app, a Telegram bot id. */
  readonly realm: string;
  readonly conversationId: string;
  /** The thread's root message; the message's own id at the top level. */
  readonly threadId: string;
  readonly senderId: string;
}

/**
 * Which kind of message a row is. `mention` addresses the bot in a group,
 * `follow_up` continues a live conversation without a mention, `ambient` is
 * someone else's message in a thread an owner's agent is in, handled by
 * that owner's agent with restricted tools and posting nothing but a useful
 * reply (CAN-9801), and `direct_message` is a one-on-one conversation with
 * the bot.
 */
export type ChannelMessageKind =
  | 'mention'
  | 'follow_up'
  | 'ambient'
  | 'direct_message';

/** Where the sender reads what the core posts for a message. */
export type ChannelSurface = 'thread' | 'dm';

/** A message as every adapter's ingress normalizes it. */
export interface InboundMessage {
  /** The provider's dedupe key: one row per realm and key. */
  readonly eventKey: string;
  readonly address: ConversationAddress;
  /** The message's own id; the thread root when it starts a thread. */
  readonly messageId: string;
  readonly kind: ChannelMessageKind;
  readonly text: string;
  /** How many files the app listed; nothing is downloaded at ingress. */
  readonly fileCount: number;
  readonly sentAt: Date;
  /**
   * The sender's own realm when it differs from the conversation's (a Slack
   * user from another team in a shared channel), for the channel's resolver.
   */
  readonly senderRealm?: string;
  /** An app-level group spanning realms (Slack Enterprise Grid's id). */
  readonly enterpriseId?: string;
}

/** An adapter's answer to one verified webhook body. */
export type ChannelIngressResult =
  /** A URL check the endpoint answers with this body. */
  | { readonly kind: 'challenge'; readonly body: string }
  | { readonly kind: 'message'; readonly message: InboundMessage }
  /** Something the core drops with a 200; `reason` is logged. */
  | { readonly kind: 'ignored'; readonly reason: string };

export type ChannelVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** Verifies and parses an app's webhook. Pure apart from the secret. */
export interface ChannelIngress {
  verify(headers: Headers, rawBody: string): ChannelVerifyResult;
  parse(rawBody: string): ChannelIngressResult;
}

/** The message a post or a working signal is about. */
export interface ChannelReplyTarget {
  readonly conversationId: string;
  readonly threadId: string;
  /** The person's message, which carries a reaction. */
  readonly messageId: string;
  readonly senderId: string;
}

/**
 * The agent a visible post speaks for (CAN-9800): the Orchestrator, or the
 * named Bot the owner's computer routed the message to, with its own name
 * (CAN-9804).
 */
export type ChannelPostAgent =
  | {
      readonly kind: 'orchestrator';
      /** The Orchestrator's picture; see the Bot's `imageUrl`. */
      readonly imageUrl?: string;
    }
  | {
      readonly kind: 'bot';
      readonly name: string;
      /**
       * The Bot's picture in its owner's cloud account, as the turn status
       * gave it: an https URL the adapter shows only when it is one of the
       * owner's own Bot pictures.
       */
      readonly imageUrl?: string;
    };

/**
 * Whose agent wrote a visible post (CAN-9800): the linked owner and the
 * agent. The adapter words it (Slack's "Aaron's agent" line); the model never
 * writes it. A notice only the sender sees, or one for a sender with no
 * link, has no author.
 */
export interface ChannelPostAuthor {
  /** The owner's account. */
  readonly userId: number;
  readonly agent: ChannelPostAgent;
}

/**
 * The error an adapter reports for a rate limit, with `retryAfterMs`. The
 * core waits out a short one once and stores a long one.
 */
export const CHANNEL_RATE_LIMITED = 'ratelimited';

/** One app call's answer. A post's `ref` is the posted message's id. */
export type ChannelCallResult =
  | { readonly ok: true; readonly ref: string | null }
  | {
      readonly ok: false;
      readonly error: string;
      readonly retryAfterMs?: number;
    };

/** How a failed call reads, so the core knows whether to retry or read back. */
export type ChannelFailureClass = 'permanent' | 'unknown' | 'transient';

/**
 * A keyed read-back's answer. `found: false` only when the read reached the
 * end of its window; stopping early is `incomplete`, never "not found".
 */
export type ChannelFindResult =
  | {
      readonly found: true;
      readonly ref: string | null;
      /**
       * The message's current text as the app returns it, without what the
       * adapter added for the author (CAN-9800).
       */
      readonly text?: string;
    }
  | { readonly found: false }
  | { readonly incomplete: true }
  | { readonly error: string; readonly retryAfterMs?: number };

/** A read-back window around the latest send, epoch milliseconds. */
export interface ChannelFindWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/**
 * The calls the dispatch worker makes, after it read the realm's credential
 * (a Slack bot token, a Telegram bot token). Never throw.
 */
export interface ChannelDispatchEgress<C> {
  /**
   * A status or setup notice only the sender sees: a Slack ephemeral in a
   * group, an in-thread message in a DM, where only the sender is.
   */
  postPrivate(
    credential: C,
    target: ChannelReplyTarget,
    text: string,
    surface: ChannelSurface,
  ): Promise<ChannelCallResult>;
  /**
   * A visible post in the thread, tagged with an idempotency key, for the
   * resolved owner's agent.
   */
  postKeyed(
    credential: C,
    target: ChannelReplyTarget,
    text: string,
    key: string,
    author: ChannelPostAuthor,
  ): Promise<ChannelCallResult>;
  /** Reads the thread for the keyed post, from the person's message on. */
  findKeyed(
    credential: C,
    target: ChannelReplyTarget,
    key: string,
  ): Promise<
    'found' | 'not_found' | { readonly error: string; retryAfterMs?: number }
  >;
  /**
   * The quiet "seen" mark (a reaction) or the stop acknowledgment. An app
   * without reactions answers `{ ok: true, ref: null }`.
   */
  mark(
    credential: C,
    target: ChannelReplyTarget,
    mark: 'pending' | 'stopped',
  ): Promise<ChannelCallResult>;
  /** The conversation's "working" status, titled for a DM's first message. */
  setWorking(
    credential: C,
    target: ChannelReplyTarget,
    title: string | null,
  ): Promise<ChannelCallResult>;
  classifyFailure(error: string): ChannelFailureClass;
  /** Whether a failed `setWorking` only means the app has no such status. */
  isWorkingUnavailable(error: string): boolean;
}

/** The calls the reply worker makes. Never throw. */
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
  /**
   * Edits one of the bot's own posts (a tracked row's status card). It keeps
   * the post's key, so a later keyed read still finds it; repeating an edit
   * with the same text is safe. `text` is the body as `findPosted` read it
   * back, without what the adapter adds for the author.
   */
  editPosted(
    credential: C,
    target: ChannelReplyTarget,
    ref: string,
    text: string,
    author: ChannelPostAuthor,
  ): Promise<ChannelCallResult>;
  /**
   * Adds the "seen" mark to a follow-up once its turn decided to reply
   * (CAN-9846); a mark already there reads as success. A channel without it
   * never shows a follow-up's mark.
   */
  markPending?(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  /** Removes the "seen" mark; a missing mark reads as success. */
  clearPending(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  /** Ends the conversation's "working" status. */
  endWorking(
    credential: C,
    target: ChannelReplyTarget,
  ): Promise<ChannelCallResult>;
  /** A post whose delivery is unknown: kept and read back before a re-send. */
  isUnknownDelivery(error: string): boolean;
  isPermanent(error: string): boolean;
  /** Whether an edit can never land (a permanent error, or no edits). */
  isPermanentEdit(error: string): boolean;
  isWorkingUnavailable(error: string): boolean;
}

/**
 * What the core posts, worded by the channel. Each text is final: escaped,
 * rendered and addressed to the sender as the app expects.
 */
export interface ChannelCopy {
  stale(surface: ChannelSurface): string;
  offline(computerName: string, surface: ChannelSurface): string;
  threadRefused(surface: ChannelSurface): string;
  desktopRefused(surface: ChannelSurface): string;
  gaveUp(surface: ChannelSurface): string;
  /** A greeting for an empty message; the same line for the same event. */
  greeting(
    eventKey: string,
    target: ChannelReplyTarget,
    surface: ChannelSurface,
  ): string;
  setupNotice(notice: ChannelSetupNotice, surface: ChannelSurface): string;
  /**
   * The text sent to the Orchestrator: context notes (a reply inside a
   * thread, attached files) and the kind's framing (follow-up, DM).
   */
  compose(
    prepared: string,
    input: {
      readonly kind: ChannelMessageKind;
      readonly threadReply: boolean;
      readonly fileCount: number;
    },
  ): string;
  /** A DM's session title from its first message; null sends none. */
  sessionTitle(prepared: string): string | null;
  /** The longest reply body the app takes, before notes. */
  readonly replyBodyMax: number;
  /** The longest status line a tracked row's card shows. */
  readonly statusLineMax: number;
  /** Renders model Markdown for the app, cut to `budget` characters. */
  render(markdown: string, budget: number): ChannelRenderedText;
  /** Appended when a reply was cut. */
  truncationNote(): string;
  /** Appended when the turn started a task; `title` is already escaped. */
  handoffNote(title: string | null): string;
  /** A task title from a handoff, escaped for the app. */
  handoffTitle(title: string): string;
  /** What a post that addresses the sender starts with; '' where none. */
  mentionPrefix(target: ChannelReplyTarget, surface: ChannelSurface): string;
  approval(target: ChannelReplyTarget, surface: ChannelSurface): string;
  status(
    target: ChannelReplyTarget,
    surface: ChannelSurface,
    kind: 'deadline' | 'turn_stopped' | 'not_found',
  ): string;
  /** A model's status line as the card shows it: one escaped line. */
  statusLine(raw: string): string;
  /** The card text: its base, then the labelled status line. */
  cardText(base: string, line?: string): string;
  /** The card's base from the app's copy of the (maybe edited) card. */
  cardBase(text: string, edited: boolean): string;
  /** A fixed card line for a tracking state. */
  trackingLine(kind: ChannelTrackingLine): string;
  /** The one post after the tracking limit. */
  trackingExpiredPost(): string;
  /** The final post when the update turn that ended tracking failed. */
  trackingTurnStopped(
    target: ChannelReplyTarget,
    surface: ChannelSurface,
  ): string;
}

/** The card's fixed lines while and after a row tracks its work. */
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

/** One app's adapter. */
export interface ChannelAdapter<C> {
  readonly id: ChannelId;
  readonly capabilities: ChannelCapabilities;
  readonly linking: ChannelLinkFlow;
  /**
   * Webhook intake for the core's generic endpoint. A channel whose events
   * arrive through a worker the web runs (a Discord gateway connection)
   * passes them to the workers' `receiveTrustedEvent` instead, already
   * normalized; it needs no `ingress`. Slack's endpoint predates the core
   * and keeps its own intake.
   */
  readonly ingress?: ChannelIngress;
  /** The text as the Orchestrator reads it: the bot's own mention removed. */
  prepareText(raw: string, credential: C): string;
  readonly copy: ChannelCopy;
  readonly dispatch: ChannelDispatchEgress<C>;
  readonly reply: ChannelReplyEgress<C>;
}
