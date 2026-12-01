import type {
  BotArchiveParams,
  BotArchiveProgressParams,
  BotArchiveStep,
  BotCreateParams,
  BotDeleteParams,
  BotOperationErrorReason,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotRecord,
  BotSetPinsParams,
  BotUnarchiveParams,
  BotUpdateParams,
} from '@canopy/protocol/canopy-core/core';

import type { Unsubscribe } from '../events/domain-events';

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
  | {
      readonly status: 'ready';
      readonly bots: readonly BotRecord[];
      readonly writable: boolean;
    };

/**
 * A write failure. `offline`: the host could not reach the registry, or the
 * write's outcome is unknown; replay it once with the same idempotency key.
 */
export type BotsWriteFailureReason =
  | BotOperationErrorReason
  | 'offline'
  | 'unavailable';

export type BotsWriteResult =
  | { readonly ok: true; readonly bot: BotRecord }
  | { readonly ok: false; readonly reason: BotsWriteFailureReason };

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
      readonly reason: BotsWriteFailureReason;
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
   * Notify after the snapshot may have changed: a registry revision, the
   * `bots` experiment turning on or off, or the paired computer's
   * connection changing. Consumers re-read through `list()`.
   */
  subscribe(listener: () => void): Unsubscribe;
}
