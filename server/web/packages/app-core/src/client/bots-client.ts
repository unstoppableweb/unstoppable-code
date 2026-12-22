import type {
  BotArchiveParams,
  BotArchiveProgressParams,
  BotArchiveStep,
  BotCreateParams,
  BotDeleteParams,
  BotHeldTask,
  BotMonitor,
  BotMonitorStopParams,
  BotOperationErrorReason,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotRecord,
  BotSetPinsParams,
  BotUnarchiveParams,
  BotUpdateParams,
} from '@canopy/protocol/canopy-core/core';

import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type {
  BotActiveHours,
  BotWorkItem,
  BotWorkPersonStatus,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { BotTemplateRef } from '@canopy/protocol/bots/bot-templates';
import type {
  RemoteSuggestedBotsReply,
  RemoteSuggestedBotsRequest,
} from '@canopy/protocol/remote-control/suggested-bots';
import type { RemoteBotTriggersReadReply } from '@canopy/protocol/remote-control/bot-triggers-read';
import type { GmailTriggerStatusReply } from '@canopy/protocol/bots/gmail-trigger-status';
import type { RemoteBotSchedulesReadReply } from '@canopy/protocol/remote-control/bot-schedules-read';

import type { Unsubscribe } from '../events/domain-events';
import type { OrchestratorSettingsDraftClient } from './orchestrator-settings';

/**
 * The Bot registry as the shared Bots surfaces read it (BOTS-08).
 *
 * `unavailable`: the host does not serve Bots now (the `bots` Labs
 * experiment is off, or the paired computer does not announce Bots). Shared
 * UI renders exactly as it does without Bots.
 *
 * `ready`: live registry rows. `writable: false` means the rows are the
 * last-known list and every write control is read-only (the web while the
 * paired computer is offline). Rows are display data and placement, never a
 * permission; deleted records are never listed.
 */
export type BotsSnapshot =
  | { readonly status: 'unavailable' }
  /**
   * Bots are on, but the registry could not be read. Distinct from
   * `unavailable` so a host keeps the Bots section and says so, and the
   * snapshot hook keeps the rows it last read.
   */
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly bots: readonly BotRecord[];
      readonly writable: boolean;
      /**
       * The Bots last read, kept after a later read failed: still listed,
       * with the failure said beside them. Never set by a host.
       */
      readonly stale?: true;
    };

/**
 * A write failure. `offline`: the host could not reach the registry, or the
 * write's outcome is unknown; replay it once with the same idempotency key.
 */
export type BotsWriteFailureReason =
  | BotOperationErrorReason
  | 'offline'
  | 'unavailable'
  /**
   * CAN-9525: the Bot's settings file couldn't be read, so a settings save
   * wrote nothing rather than replace a file that may hold a share record.
   */
  | 'settings_unreadable';

/**
 * A Bot settings save the host refused for a known reason. A settings draft
 * client throws it, so Bot settings can say why the save failed.
 */
export class BotsWriteRefusedError extends Error {
  constructor(readonly reason: BotsWriteFailureReason) {
    super(`The Bot settings save was refused (${reason}).`);
    this.name = 'BotsWriteRefusedError';
  }
}

export type BotsWriteResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

/**
 * The person's New Bot dialog (BOTS-26). One request per Create, keyed so a
 * replay after an unknown outcome returns the Bot already created.
 * `instructions` is sent only when the person changed the prefilled
 * template; without it the new Bot's home starts from the same template.
 */
export interface BotsNewBotRequest {
  readonly idempotencyKey: string;
  readonly name: string;
  readonly description: string | null;
  readonly glyph?: BotGlyph;
  /** Project ids to pin the new Bot to, in order. */
  readonly pins: readonly string[];
  readonly instructions?: string;
  /**
   * The built-in template the Bot starts from (CAN-10494), by id and version
   * only: the host checks both against its own list and takes everything
   * else from there.
   */
  readonly template?: BotTemplateRef;
}

/**
 * `instructionsSaved: false`: the Bot exists, but the person's instructions
 * were not written; replaying the same request saves them.
 * `templateSetupSaved` (only when the request named a template): false when
 * the Bot exists but doesn't yet record its template or hold all of its
 * routines; replaying the same request finishes it.
 */
export type BotsNewBotResult =
  | {
      readonly ok: true;
      readonly bot: BotRecord;
      readonly instructionsSaved: boolean;
      readonly templateSetupSaved?: boolean;
    }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

/**
 * The person's Bot settings Save for a custom Bot's name, description, avatar
 * and pinned projects (BOTS-26). Only the parts that changed are sent; the
 * revision is the one the dialog shows, so an edit made elsewhere meanwhile
 * is refused (`revision_conflict`) rather than overwritten.
 */
export interface BotsEditRequest {
  readonly botId: string;
  readonly expectedRevision: number;
  readonly idempotencyKey: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly glyph?: BotGlyph;
  /** Project ids to pin the Bot to, in order. */
  readonly pins?: readonly string[];
  /**
   * CAN-10684: move the Bot to this scope (Move to…, or confirming where it
   * belongs). Sent alone; the host unpins the projects outside it.
   */
  readonly ownerScope?: WorkspaceContext;
}

/**
 * An archive or unarchive (BOTS-56). A failure carries the registry's own
 * sentence when it sent one: for `archive_incomplete`, which activity could
 * not be stopped and that the Bot was not archived. `offline` means the
 * outcome is unknown (the host could not be reached, or its deadline passed
 * while the archive may still run).
 */
export type BotsArchiveResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | {
      readonly ok: false;
      readonly reason: BotsArchiveFailureReason;
      readonly message: string | null;
    };

/**
 * CAN-9988: beyond a write failure, an archive that stops sharing is
 * refused when the share couldn't be stopped (`sharing_not_stopped`) or
 * couldn't be read or confirmed gone (`share_unconfirmed`); the Bot stays
 * active. Its sentence is the host's own.
 */
export type BotsArchiveFailureReason =
  | BotsWriteFailureReason
  | 'sharing_not_stopped'
  | 'share_unconfirmed';

/**
 * BOTS-27: why the person's delete was refused. Beyond a write failure: the
 * Bot has a running chat (nothing changed), or it is archived but some of
 * its Tasks are not archived yet (deleting again finishes the job). Or its
 * share couldn't be stopped (CAN-9594); for `share_unconfirmed` the person may
 * forget the share and delete anyway.
 */
export type BotsDeleteFailureReason =
  | BotsWriteFailureReason
  | 'turns_running'
  | 'tasks_incomplete'
  | 'sharing_not_stopped'
  | 'share_unconfirmed';

/** A delete (BOTS-27); a failure may carry the host's own sentence. */
export type BotsDeleteResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | {
      readonly ok: false;
      readonly reason: BotsDeleteFailureReason;
      readonly message: string | null;
    };

/**
 * The running archive of one Bot: its steps in order (`running`), none
 * running (`idle`), or the read failed (`unavailable`).
 */
export type BotsArchiveProgress =
  | { readonly status: 'running'; readonly steps: readonly BotArchiveStep[] }
  | { readonly status: 'idle' }
  | { readonly status: 'unavailable' };

/**
 * Every live Bot's task monitors (BOTS-21): `ready` with the active rows,
 * `failed` when the host serves monitors but could not read them (the
 * monitor store or the relay failed), or `unavailable` when the host does
 * not serve them (Bots off, or a host without monitors).
 */
export type BotMonitorsSnapshot =
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly monitors: readonly BotMonitor[] };

/**
 * The Bot tasks the host holds until their Bot has a free slot (CAN-10290):
 * `ready` with the waiting tasks, `failed` when the host serves them but
 * could not read them, or `unavailable` (Bots off, or a host without them).
 */
export type BotHeldTasksSnapshot =
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly tasks: readonly BotHeldTask[] };

/** A monitored task: its project and its worktree or Work Entry id. */
export interface BotMonitoredTask {
  readonly projectId: string;
  readonly taskId: string;
}

/**
 * The person's Stop monitoring. `not_monitoring`: there was no such monitor.
 * `offline`: the outcome is unknown; stopping again is harmless.
 */
export type BotMonitorStopOutcome =
  | { readonly ok: true; readonly state: 'stopped' | 'not_monitoring' }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

/**
 * Host adapter for the Bot registry (`core.bots.*`). Present only on hosts
 * that report `capabilities.bots`; shared UI renders nothing for Bots when
 * it is absent. Writes go through the registry authority with optimistic
 * revisions; a failure is a typed result, never a local fallback write.
 */
export interface BotsClient {
  /** The current registry snapshot. */
  list(): Promise<BotsSnapshot>;
  /**
   * `core.bots.create`, the person's own action. Agents never reach it
   * through this client.
   */
  create(params: BotCreateParams): Promise<BotsWriteResult>;
  /**
   * The person's New Bot (BOTS-26): `core.bots.create` as the person, then
   * the instructions they edited. Absent where the host has no route for the
   * person's own create (the web over Remote Control, for now); shared UI
   * then offers no New Bot.
   */
  readonly newBot?: (request: BotsNewBotRequest) => Promise<BotsNewBotResult>;
  /**
   * The person's Bot settings Save (BOTS-26): `core.bots.update` and
   * `core.bots.pins.set` as the person. Absent where the host has no route
   * for the person's own edit (the web over Remote Control, for now); shared
   * UI then shows Bot settings read-only.
   */
  readonly editBot?: (request: BotsEditRequest) => Promise<BotsWriteResult>;
  /**
   * The person's Delete in Bot settings (BOTS-26, BOTS-27): refused while
   * the Bot has a running chat; otherwise stops everything else it is doing
   * first, as Archive does, moves its Tasks to Archived and deleted and
   * deletes it. Never the default Bot. Absent where the host has no route
   * for the person's own delete.
   */
  readonly deleteBot?: (botId: string) => Promise<BotsDeleteResult>;
  /**
   * A custom Bot's instructions and chat retention, read and saved as the
   * Orchestrator's are (BOTS-26). Absent where the host cannot read them.
   */
  readonly botSettings?: (botId: string) => OrchestratorSettingsDraftClient;
  /**
   * Set where the host routes the person's sidebar placement writes
   * (`updatePlacement`, `setPlacementPins`). Absent where it has no route
   * (the web over Remote Control, for now): those writes answer
   * `unavailable` without a send, and shared UI offers no Pin to top, Pin to
   * project, Hide from sidebar or Hidden Bots.
   */
  readonly servesPlacement?: true;
  /** `core.bots.update`: name, description, glyph, `showInSidebar`, `pinnedToTop`. */
  update(params: BotUpdateParams): Promise<BotsWriteResult>;
  /** `core.bots.pins.set`: the ordered project pins of one Bot. */
  setPins(params: BotSetPinsParams): Promise<BotsWriteResult>;
  /**
   * `core.bots.placement.update`: the person's sidebar placement only
   * (`pinnedToTop`, `showInSidebar`), under its own narrow grant. Pin to top,
   * Archive, Also show under Bots and showing a hidden Bot again.
   */
  updatePlacement(params: BotPlacementUpdateParams): Promise<BotsWriteResult>;
  /**
   * `core.bots.placement.pins.set`: the person's ordered project pins of one
   * Bot (Pin to project, Unpin from this project).
   */
  setPlacementPins(params: BotPlacementPinsSetParams): Promise<BotsWriteResult>;
  /**
   * `core.bots.delete`, the person's own action. The registry refuses the
   * default Bot (`default_bot_protected`).
   */
  delete(params: BotDeleteParams): Promise<BotsWriteResult>;
  /**
   * `core.bots.archive`, the person's own action (BOTS-56): stops all of a
   * custom Bot's activity first and archives it only when all of it stopped.
   * Under its own narrow grant, `core.bots.archive.write`.
   */
  archive(params: BotArchiveParams): Promise<BotsArchiveResult>;
  /** `core.bots.unarchive`: brings an archived Bot back; its schedules stay off. */
  unarchive(params: BotUnarchiveParams): Promise<BotsArchiveResult>;
  /**
   * `core.bots.archive.progress`: the running archive's steps. After an
   * `archive` whose outcome was unknown (`offline`), the read that finds no
   * archive running notifies subscribers, so every Bots surface re-reads
   * where the Bot settled.
   */
  archiveProgress(
    params: BotArchiveProgressParams,
  ): Promise<BotsArchiveProgress>;
  /**
   * `core.bots.monitors.list` (BOTS-21): every live Bot's task monitors, for
   * the sidebar creator mark and the monitor listings. Absent on hosts that
   * do not serve monitors; the mark then shows no monitoring state.
   */
  monitors?(): Promise<BotMonitorsSnapshot>;
  /**
   * `core.bots.heldTasks.list` (CAN-10290): the Bot tasks waiting for a free
   * slot, for the Waiting line and row status. Absent where the host has no
   * route to them (the web over Remote Control, for now); nothing shows then.
   */
  heldTasks?(): Promise<BotHeldTasksSnapshot>;
  /**
   * `core.bots.monitors.stop`: the person's Stop monitoring, under its own
   * narrow grant `core.bots.monitors.write`. It never starts a monitor.
   */
  stopMonitor?(params: BotMonitorStopParams): Promise<BotMonitorStopOutcome>;
  /**
   * Opens a monitored task (a worktree or Work Entry) from a monitor
   * listing. Present only where this window can show that task; the
   * listings then offer no Open. Navigation only: it reads and writes
   * nothing.
   */
  openMonitoredTask?(target: BotMonitoredTask): void;
  /**
   * The organization's suggested Bots this person hasn't hidden or added on
   * the paired computer (CAN-9877), for the account and organization named.
   * Null when the computer can't say: it is older, offline or the read
   * failed; nothing is suggested then. Never rejects. `subscribe` also
   * notifies when the list may have changed. Absent where the host reads its
   * suggestions another way.
   */
  suggestedBots?(
    request: RemoteSuggestedBotsRequest,
  ): Promise<RemoteSuggestedBotsReply['bots'] | null>;
  /**
   * A custom Bot's triggers as the paired computer stores them (CAN-10466),
   * for read-only Bot settings: the webhook only says whether its URL is
   * set. `unsupported` when the computer didn't announce the read (it is
   * older); null when it can't say now (offline, or the read failed). Never
   * rejects. Absent where the host reads triggers another way.
   */
  botTriggers?(botId: string): Promise<BotTriggersRead | null>;
  /**
   * CAN-10506: this computer's Gmail poller status (one for every Bot), with
   * its switches as they are now. `unavailable` when it can't be read here.
   * Never rejects. Absent where the host has no Gmail poller; a paired
   * computer's status comes with `botTriggers` instead.
   */
  gmailTriggerStatus?(): Promise<GmailTriggerStatusReply>;
  /**
   * CAN-10506: check now on this computer: one poll at most, joined with any
   * poll under way and none within 2 minutes of the last, then the status.
   * Never rejects. Absent where the host can't check (the web Portal).
   */
  checkGmailTriggers?(): Promise<GmailTriggerStatusReply>;
  /**
   * A custom Bot's schedules as the paired computer lists them (CAN-10512),
   * for read-only Bot settings, with the computer's time zone: no prompt,
   * run message or inputs. `unsupported` when the computer didn't announce
   * the read (it is older); null when it can't say now (offline, or the read
   * failed). Never rejects. Absent where the host reads schedules another
   * way.
   */
  botSchedules?(botId: string): Promise<BotSchedulesRead | null>;
  /**
   * A Bot's work record for its Work panel: every item, and its check-ins. `unsupported` when the host can't read it (a paired
   * computer that didn't announce the read); null when it can't say now.
   * Never rejects. Absent where the host has no Work panel.
   */
  botWork?(botId: string): Promise<BotWorkRead | null>;
  /**
   * The person's Pause, Resume, Mark as done, Stop or Delete of one work
   * item, at the revision they saw. Never rejects. Absent where the panel is
   * read-only (web Remote Control).
   */
  applyBotWork?(
    botId: string,
    change: BotWorkPersonChange,
  ): Promise<BotWorkApplyOutcome>;
  /**
   * Turns a Bot's check-ins on or off, or records Not now on the chat's
   * check-in offer. True when saved. Never rejects. Absent where the host
   * can't change them.
   */
  setBotCheckIns?(botId: string, change: BotCheckInsChange): Promise<boolean>;
  /**
   * Notify after the snapshot may have changed: a registry revision, the
   * `bots` experiment turning on or off, or the paired computer's
   * connection changing. Consumers re-read through `list()`.
   */
  subscribe(listener: () => void): Unsubscribe;
}

/** A Bot's work record as its Work panel reads it. */
export type BotWorkRead =
  | {
      readonly status: 'ok';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: BotWorkCheckIns;
    }
  | { readonly status: 'unsupported' };

/** A Bot's check-ins as its work read reports them. */
export interface BotWorkCheckIns {
  readonly enabled: boolean;
  /** The person chose Not now on the chat's check-in offer. */
  readonly offerDismissed: boolean;
  /** When the Bot may check in; null is any time. */
  readonly activeHours: BotActiveHours | null;
}

/** The person's change to one work item from the Work panel. */
export type BotWorkPersonChange =
  | {
      readonly kind: 'set_status';
      readonly itemId: string;
      readonly status: BotWorkPersonStatus;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'delete';
      readonly itemId: string;
      readonly expectedRevision: number;
    };

export type BotWorkApplyOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** `changed`: the item changed or is gone; the panel reloads it. */
      readonly reason: 'changed' | 'failed';
    };

/** A change to a Bot's check-ins. */
export interface BotCheckInsChange {
  readonly enabled?: boolean;
  readonly dismissOffer?: true;
  /** Where the person changed it, for the host's telemetry only. */
  readonly surface?: 'chat_card' | 'item' | 'settings';
}

/** A paired computer's answer to a Bot's schedules read (CAN-10512). */
export type BotSchedulesRead =
  | RemoteBotSchedulesReadReply
  | { readonly status: 'unsupported' };

/** A paired computer's answer to a Bot's triggers read (CAN-10466). */
export type BotTriggersRead =
  | RemoteBotTriggersReadReply
  | { readonly status: 'unsupported' };
