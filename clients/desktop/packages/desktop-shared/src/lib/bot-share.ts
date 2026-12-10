/**
 * Sharing a Bot from this computer (CAN-9525): the person-only IPC between
 * the share dialog and main. Main builds the shared copy itself from the
 * Bot's files, so the window never sends Bot content.
 */
import type {
  BotContentFinding,
  SharedBotDocument,
  SharedBotScreeningResult,
  SharedBotSummary,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';

export type BotShareAudience = 'team' | 'organization' | 'public';

export interface BotShareInclude {
  readonly plugins: boolean;
  /** The Bot's chat routines (CAN-9528). */
  readonly routines: boolean;
}

export interface BotShareExclusionView {
  readonly kind: 'plugin' | 'routine';
  /** For a routine: its schedule's id, which tells same-name rows apart. */
  readonly id?: string;
  readonly label: string;
  readonly reason:
    | 'local-only'
    | 'project-target'
    | 'if-command'
    | 'one-time'
    | 'workflow'
    | 'needs-plugin'
    | 'plan-only'
    | 'approval-mode'
    | 'too-many'
    | 'not-installable';
  /** For `not-installable`: why a copy's app would refuse it. */
  readonly detail?: string;
}

/**
 * The Bot's share: the cloud's copy when the cloud read succeeded
 * (`remote.status === 'ok'`), otherwise this computer's record of it.
 */
export interface BotShareView {
  readonly sharedBotId: string;
  readonly audience: BotShareAudience;
  /** The shared copy's revision (`updatedAt`). */
  readonly publishedAt: string;
  readonly includePlugins: boolean;
  readonly includeRoutines: boolean;
  /** The share's web page, or null when the cloud address is unknown. */
  readonly link: string | null;
}

export interface BotShareStateRequest {
  readonly botId: string;
  /** Omitted: what the last share included, or everything. */
  readonly include?: BotShareInclude;
}

/**
 * Rule N (a′): only this computer's share record. No preview is built and
 * the cloud isn't asked, so Archive and Delete can name a Bot's share even
 * when the Bot can't be shared as it is now.
 */
export interface BotShareRecordRequest {
  readonly botId: string;
  readonly recordOnly: true;
}

export interface BotShareRecordState {
  /** The share this computer's record holds, or null for none. */
  readonly sharedBotId: string | null;
}

export interface BotShareState {
  readonly share: BotShareView | null;
  /**
   * The cloud's copy of the share: `unconfirmed` when the cloud answered
   * "not found", which may only mean this account lost access (no 404
   * proves a share gone), `unavailable` when it couldn't be read, and
   * `other_account` when this computer's record belongs to another account:
   * a known, read-only state (not a failure) with main's message. Only that
   * account can change or stop the share, so nothing is read or written.
   */
  readonly remote:
    | { readonly status: 'none' }
    | { readonly status: 'ok'; readonly summary: SharedBotSummary }
    | { readonly status: 'unconfirmed' }
    | { readonly status: 'unavailable' }
    | { readonly status: 'other_account'; readonly message: string };
  readonly include: BotShareInclude;
  /**
   * The hash of the copy Share would send now. Publish sends it back, and
   * main refuses a copy that differs from it (`content_changed`).
   */
  readonly currentContentHash: string;
  readonly changedSinceShared: boolean;
  /** The copy Share would send now, for the preview (CAN-9526). */
  readonly document: SharedBotDocument;
  readonly excluded: readonly BotShareExclusionView[];
  /** The same check the cloud runs: secrets block, the rest warn. */
  readonly screening: SharedBotScreeningResult;
  /**
   * Rule Q″: an earlier Share whose outcome was unknown is never resent;
   * the read cancels it (fences its create key) instead.
   * `earlier_share_cancelled`: it was cancelled, so the Bot isn't shared
   * and the dialog says "Your earlier share didn't finish, so it was
   * cancelled. Share again to share it."
   */
  readonly notice?: BotShareNotice;
  /**
   * Rule Q″: the earlier Share couldn't be cancelled yet, so whether the
   * Bot is shared is unknown (`share` stays, `remote` is `unavailable`).
   * Never reported as shared; the next read, Share or Stop cancels it again.
   */
  readonly earlierShareFailure?: {
    readonly reason: BotShareFailureReason;
    readonly message: string;
  };
}

/** A one-time note about what the share read did (rule Q″). */
export type BotShareNotice = 'earlier_share_cancelled';

export interface BotSharePublishRequest {
  readonly botId: string;
  readonly audience: BotShareAudience;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly include: BotShareInclude;
  /**
   * The cloud copy the dialog showed (`remote.summary`): its content hash,
   * its revision (`updatedAt`, which an audience change also moves) and its
   * public link (`publicShare?.externalId`, or null for none). Changing an
   * existing share needs all three, and main refuses with
   * `changed_elsewhere` when the cloud copy no longer matches them.
   */
  readonly expectedContentHash?: string;
  readonly expectedUpdatedAt?: string;
  readonly expectedPublicShareId?: string | null;
  /**
   * The share the dialog showed (`share.sharedBotId`), with the three parts
   * above. Main refuses with `changed_elsewhere` when this computer's share
   * record is another share by the time it writes (rule N). Alone, without
   * the three parts, it is Share again over an earlier share that didn't
   * finish (the publish answer's `savedShare`): main cancels that share's
   * create (rule Q″) and makes a new one.
   */
  readonly expectedSharedBotId?: string;
  /**
   * The signed-in account the dialog reviewed under. Main refuses with
   * `changed_elsewhere`, and sends nothing, when another account (or none)
   * is signed in by the time it writes (rule N).
   */
  readonly expectedAccountId: string;
  /** `BotShareState.currentContentHash` of the preview the person saw. */
  readonly previewContentHash: string;
  /**
   * Rule U′: Publish update. It names the share it updates and the cloud
   * copy reviewed (all four parts above); main refuses with
   * `changed_elsewhere`, and sends nothing, when that share is not this
   * computer's confirmed share any more (stopped elsewhere, or a create
   * that didn't finish). An update never creates a share.
   */
  readonly update?: true;
}

/**
 * Retry only the public link of the version already shared, after a share
 * whose link failed. Nothing is rebuilt or uploaded.
 */
export interface BotShareRetryLinkRequest {
  readonly botId: string;
  readonly retryPublicLink: true;
  /**
   * The share the dialog reviewed (`share.sharedBotId`, or the publish
   * answer's `savedShare`/`share`). Main refuses with `changed_elsewhere`
   * when this computer's share record is another share (rule N).
   */
  readonly expectedSharedBotId: string;
  /** The signed-in account the dialog reviewed under (rule N). */
  readonly expectedAccountId: string;
  /**
   * The shared version the dialog reviewed: the content hash and revision
   * of `remote.summary`, or of the publish answer's `share` (its
   * `publishedAt`, with the preview's hash) right after a failed link. Main
   * refuses with `changed_elsewhere` when the cloud copy is no longer that
   * version, so a newer share saved elsewhere is never published unreviewed.
   */
  readonly expectedContentHash: string;
  readonly expectedUpdatedAt: string;
  /**
   * The public link of that version: `remote.summary.publicShare?.externalId`,
   * or null (also right after a failed link, which published none). A link
   * revoked or replaced since the review is `changed_elsewhere`.
   */
  readonly expectedPublicShareId: string | null;
}

export interface BotShareStopRequest {
  readonly botId: string;
  /**
   * The share the dialog reviewed (`share.sharedBotId`), or null when it
   * saw a share record it couldn't read (`share_state_unreadable`). Main
   * refuses with `changed_elsewhere`, and stops or forgets nothing, when
   * this computer's record is another share by then (rule N), so a stale
   * Stop or Forget never reaches a share made since.
   */
  readonly expectedSharedBotId: string | null;
  /**
   * Forget this share: clear this computer's record without asking the
   * cloud, after the cloud couldn't confirm the share (`unconfirmed`).
   */
  readonly forget?: true;
}

export type BotShareFailureReason =
  | 'experiment_off'
  | 'not_allowed'
  | 'secret_detected'
  /** The Bot changed since its preview: review it again. */
  | 'content_changed'
  /**
   * The cloud couldn't confirm the share is gone, or that a public link was
   * published for the reviewed version; the record stays.
   */
  | 'unconfirmed'
  /**
   * The cloud copy changed (content, revision or audience) since the
   * person reviewed it, or a reviewed share was stopped elsewhere: review
   * it again.
   */
  | 'changed_elsewhere'
  /**
   * This computer's share record couldn't be read, so main can't tell
   * whether, or where, the Bot is shared. Nothing was shared or stopped;
   * on Stop the person may forget the share (`forget`) and go on.
   */
  | 'share_state_unreadable'
  /**
   * The share was made from another account; only that account may stop
   * it. On Stop the person may forget the share here (`forget`) and go on.
   */
  | 'other_account'
  | 'failed';

export type BotSharePublishResponse =
  | {
      readonly ok: true;
      readonly share: BotShareView;
      /** The public link could not be published; the share itself landed. */
      readonly publicLinkFailed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: BotShareFailureReason;
      readonly message: string;
      readonly findings?: readonly BotContentFinding[];
      /**
       * A partial result: the cloud copy was saved and recorded, and only
       * its public link was refused. The share exists, so the dialog shows
       * Stop sharing (and no Retry).
       */
      readonly savedShare?: BotShareView;
    };

export type BotShareStopResponse =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: BotShareFailureReason;
      readonly message: string;
    };

/**
 * Where a shared Bot is added from (CAN-9527): an Anyone-with-the-link
 * share's public id, or a Team or Organization share's shared Bot id.
 */
export type SharedBotSource =
  | { readonly kind: 'public'; readonly externalId: string }
  | { readonly kind: 'shared'; readonly sharedBotId: string };

/** What Add Bot would add, as the install modal shows it. */
export interface BotShareImportInspection {
  readonly document: SharedBotDocument;
  readonly authorUsername: string | null;
  /**
   * sha256 of the document's canonical bytes; Add sends it back. The
   * document's plugins are listed as shared: this computer's plugins are not
   * read, and Add sets none of them up (matching and install: CAN-9774).
   */
  readonly contentHash: string;
  /** This computer's active Bots already added from the same share. */
  readonly existingBotIds: readonly BotId[];
  /**
   * Its archived Bots added from the same share. They count as a copy the
   * person already has: Add offers only "Add another copy" (CAN-9527).
   */
  readonly archivedBotIds: readonly BotId[];
  /**
   * Rule S (CAN-9527): an earlier Add of this version, by the signed-in
   * account, left a Bot unfinished. Every Add finishes that Bot and makes
   * no new one, so the review offers only Finish adding.
   */
  readonly pendingImport: boolean;
  readonly botsEnabled: boolean;
  /**
   * A signed-in person's Canopy Cloud account is on this computer. A guest
   * or signed-out person sees the preview and the log-in gate; Add is
   * refused with `login_required`.
   */
  readonly signedIn: boolean;
}

export type BotShareImportFailureReason =
  | 'experiment_off'
  | 'login_required'
  /**
   * The account that read a Team or Organization share is no longer the one
   * signed in: nothing was written, and the share is read again.
   */
  | 'account_changed'
  | 'not_found'
  | 'not_installable'
  | 'name_conflict'
  /**
   * The only copy from this share is archived, and the Add was not "Add
   * another copy": nothing was written, and the share is read again.
   */
  | 'archived_copy'
  | 'failed';

interface BotShareImportRefusal {
  readonly status: 'refused';
  readonly reason: BotShareImportFailureReason;
  readonly message: string;
}

/**
 * What the install modal offers for a review (CAN-9527), with Bots on and
 * a signed-in person. Rule S: an unfinished earlier Add offers only
 * finishing it. Rule A: archived copies only offer another copy.
 */
export type SharedBotAddChoice =
  | { readonly kind: 'finish' }
  | { readonly kind: 'open_or_copy'; readonly botId: BotId }
  | { readonly kind: 'copy_only' }
  | { readonly kind: 'add' };

export function sharedBotAddChoice(
  inspection: Pick<
    BotShareImportInspection,
    'pendingImport' | 'existingBotIds' | 'archivedBotIds'
  >,
): SharedBotAddChoice {
  if (inspection.pendingImport) return { kind: 'finish' };
  const existing = inspection.existingBotIds[0];
  if (existing !== undefined) return { kind: 'open_or_copy', botId: existing };
  if (inspection.archivedBotIds.length > 0) return { kind: 'copy_only' };
  return { kind: 'add' };
}

export type BotShareInspectImportResponse =
  | ({ readonly status: 'ready' } & BotShareImportInspection)
  | BotShareImportRefusal;

export interface BotShareImportRequest {
  readonly source: SharedBotSource;
  /** The `contentHash` the modal showed; any other version is refused. */
  readonly expectedContentHash: string;
  /**
   * Add another copy. Otherwise a copy already added from this share is
   * returned instead, so a second click or window adds nothing. Rule S:
   * ignored while an earlier Add's Bot is unfinished; that Bot is finished
   * instead, and no new copy is made.
   */
  readonly addAnotherCopy: boolean;
  /** One per click; an unfinished Bot is finished under its own key. */
  readonly idempotencyKey: string;
  /**
   * The share link's audience, when this Add came from a share link. Only
   * then does the Add that created the copy count as an install (Rule O).
   */
  readonly linkAudience?: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
}

export type BotShareImportResponse =
  | {
      readonly status: 'imported';
      /**
       * `created`: this Add made the Bot, and counts as an install.
       * `existing`: a copy already added from this share was returned.
       */
      readonly outcome: 'created' | 'existing';
      readonly botId: BotId;
      /**
       * Rule S: the Bot is an earlier Add's, finished or found by this one,
       * and no new copy was made, even for "Add another copy".
       */
      readonly finishedEarlierAdd: boolean;
      /**
       * The share as the cloud resolved it: a public share's Bot id, even
       * when the link used its publication id. The install count uses it.
       */
      readonly source: SharedBotSource;
      /**
       * Always 0: Add ignores a shared Bot's routines until it can add them
       * paused (CAN-9833).
       */
      readonly routinesCreated: number;
    }
  /** The share changed since the modal showed it: nothing was written. */
  | ({ readonly status: 'changed' } & BotShareImportInspection)
  | BotShareImportRefusal;

export interface BotShareApi {
  /** What Share would send now, and the current share. Rejects on failure. */
  shareGetState(request: BotShareStateRequest): Promise<BotShareState>;
  /**
   * The share this computer's record holds, read only (rule N a′). Rejects
   * when the record can't be read.
   */
  shareGetRecord(request: BotShareRecordRequest): Promise<BotShareRecordState>;
  /** Shares or re-shares the Bot; never reachable remotely. */
  sharePublish(
    request: BotSharePublishRequest | BotShareRetryLinkRequest,
  ): Promise<BotSharePublishResponse>;
  /** Stops sharing the Bot; never reachable remotely. */
  shareStop(request: BotShareStopRequest): Promise<BotShareStopResponse>;
  /** Reads a share for the install modal; never reachable remotely. */
  shareInspectImport(request: {
    source: SharedBotSource;
  }): Promise<BotShareInspectImportResponse>;
  /** Adds a copy of a shared Bot; never reachable remotely. */
  shareImport(request: BotShareImportRequest): Promise<BotShareImportResponse>;
}
