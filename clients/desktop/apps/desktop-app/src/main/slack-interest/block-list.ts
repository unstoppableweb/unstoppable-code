// ---------------------------------------------------------------------------
// Electron main's client for the Slack interest block list (CAN-9803,
// CAN-9847): the terms the person removed, so they never sync again. The
// core daemon serves it (`core.slack.interestBlockList.*`, CAN-9910) and is
// the one writer of `slack-interest-block-list.json`, with its serialized,
// atomic write queue.
//
// - Sent on main's route session: when a surviving daemon doesn't offer the
//   operations to it, one bounded owner handover and reprobe; every call has
//   a deadline the daemon checks.
// - No in-process fallback. A daemon that can't answer reads as an
//   unreadable list, which fails closed: no profile is shared and nothing is
//   listed. An add it can't answer rejects, so the Slack tab says refused.
// - Only this app's own peer holds the write grant, so every committed add
//   is answered here. After a committed add, or one whose answer was lost
//   (it may have committed), main tells its listeners (the profile sync) at
//   once and keeps a resync pending until the sync reports the web copy
//   matches a profile built from a block-list read taken after it, for the
//   account signed in when it was added: each minute (at most half an hour
//   from the latest such add), whenever the route recovers, and whenever the
//   daemon's lease is active again after a failed call. Another read (the
//   Slack tab's) or another account's profile never settles it.
// ---------------------------------------------------------------------------

import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS,
  SLACK_INTEREST_BLOCK_LIST_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  slackInterestAgentLabel,
  type SlackInterestSource,
} from './interest-terms';

/** The daemon serves the block list on every platform. */
export const DAEMON_SLACK_INTEREST_BLOCK_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const READ = 'core.slack.interestBlockList.read' as const;
const ADD = 'core.slack.interestBlockList.add' as const;

/** After an add whose answer was lost, the wait between profile syncs. */
const LOST_ANSWER_RESYNC_MS = 60_000;
/** The most of those syncs before the daily refresh takes over. */
const LOST_ANSWER_RESYNC_TRIES = 30;

function selected(): boolean {
  try {
    return (
      DAEMON_SLACK_INTEREST_BLOCK_LIST_PLATFORMS[
        hostPlatformOperatingSystem()
      ] === true
    );
  } catch {
    return false;
  }
}

// Created on first use, so importing the module opens nothing.
let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [READ, ADD],
    clientInstanceId: 'electron-main:slack-interest-block-list',
    grants: [
      CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.read,
      CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.write,
    ],
    selected,
    unavailable: () =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'The Slack interest block list is unavailable.',
        retry: { kind: 'same_request' },
      }),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "The app's background service does not serve the Slack interest block list.",
        retry: { kind: 'never' },
      }),
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('bots', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('bots', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));

/**
 * The removed terms' keys, or null when the list can't be read (or the
 * daemon can't answer): then no profile is shared, so a removed term never
 * syncs by accident.
 */
export async function readSlackInterestBlockList(): Promise<ReadonlySet<string> | null> {
  try {
    const read = await sessions().run(READ, (session, options) =>
      session.query(READ, {}, options),
    );
    return read.state === 'read' ? new Set(read.keys) : null;
  } catch {
    failedSinceLeaseActive = true;
    logMainProcessWarn('Slack interest block list unavailable');
    return null;
  }
}

/**
 * A call failed since the daemon's lease was last active: the next lease
 * activation (another route reopening the shared lane) retries a pending
 * resync once, even when this route's own session was closed.
 */
let failedSinceLeaseActive = false;

/** Only a confirmed sign-out (null) can be settled by any account. An
 * unreadable identity (undefined) stays pending on the bounded retry budget. */
type RemovalAccount = string | null | undefined;
let resyncAccount: () => Promise<RemovalAccount> = () => Promise.resolve(null);

const listeners = new Set<() => void>();

/** Calls `listener` after each removal commits; returns the unsubscribe. */
export function onSlackInterestBlockListChanged(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

interface PendingResync {
  /**
   * Each account owed a shared profile, with the add generation it must
   * cover (null: added signed out, so any account's profile settles it).
   */
  readonly owed: Map<RemovalAccount, number>;
  timer: ReturnType<typeof setTimeout> | null;
  tries: number;
  readonly schedule: () => void;
  readonly stopRecovery: () => void;
}

let resync: PendingResync | null = null;
let generations = 0;
let addsInFlight = 0;

function settleResync(): void {
  if (resync === null) return;
  if (resync.timer !== null) clearTimeout(resync.timer);
  resync.stopRecovery();
  resync = null;
}

/** Syncs now and keeps syncing until a shared profile reflects the list. */
function resyncUntilShared(account: RemovalAccount): void {
  generations += 1;
  notify();
  if (resync !== null) {
    // The newest add gets the whole budget, rearmed if an older one used it.
    resync.owed.set(account, generations);
    resync.tries = 0;
    if (resync.timer === null) resync.schedule();
    return;
  }
  const stopAdopted = sessions().onOwnerAdopted(() => {
    if (resync === pending) notify();
  });
  const stopLeaseActive = onElectronDaemonLeaseActive(() => {
    if (resync !== pending || !failedSinceLeaseActive) return;
    failedSinceLeaseActive = false;
    notify();
  });
  const pending: PendingResync = {
    owed: new Map([[account, generations]]),
    timer: null,
    tries: 0,
    schedule: (): void => {
      pending.timer = setTimeout(() => {
        if (resync !== pending) return;
        pending.tries += 1;
        pending.timer = null;
        notify();
        // Past half an hour only route recovery (and the daily refresh) retry.
        if (pending.tries < LOST_ANSWER_RESYNC_TRIES) pending.schedule();
      }, LOST_ANSWER_RESYNC_MS);
      pending.timer.unref?.();
    },
    stopRecovery: (): void => {
      stopAdopted();
      stopLeaseActive();
    },
  };
  resync = pending;
  pending.schedule();
}

/** The block list for the profile sync, with the lost-answer generation it covers. */
export async function readSlackInterestBlockListForSync(): Promise<{
  readonly keys: ReadonlySet<string>;
  readonly generation: number;
} | null> {
  // Taken before the read: a later lost answer isn't covered by it.
  const generation = generations;
  const keys = await readSlackInterestBlockList();
  return keys === null ? null : { keys, generation };
}

/**
 * `account`'s web copy matches a profile built from a read that covered
 * `generation` (pushed, or already shared unchanged), or was deleted
 * (`generation` null: it holds no term). What that covers is no longer
 * owed; the resync settles once nothing is.
 */
export function settleSlackInterestResync(
  generation: number | null,
  account: string,
): void {
  if (resync === null) return;
  for (const [owedTo, owedGeneration] of resync.owed)
    if (
      (owedTo === null || owedTo === account) &&
      (generation === null || generation >= owedGeneration)
    )
      resync.owed.delete(owedTo);
  if (resync.owed.size === 0) settleResync();
}

/**
 * The profile sync's `build` and `reflected` hooks over the block list
 * (CAN-9910): each build reads the list with the add generation it covers,
 * and an account's web copy matching that build settles what it owes that
 * account. A deleted web copy (Slack listening off) holds no term, so it
 * settles any generation for its account; listening on again syncs from a
 * fresh read. One sync builds at a time. `account` is the signed-in account
 * a removal is owed to.
 */
export function createSlackInterestResyncHooks<Build>(
  buildFrom: (keys: ReadonlySet<string>) => Promise<Build>,
  account: () => Promise<RemovalAccount>,
): {
  readonly build: () => Promise<Build | null>;
  readonly canShare: () => boolean;
  readonly reflected: (what: 'built' | 'deleted', account: string) => void;
} {
  resyncAccount = account;
  let builtGeneration: number | null = null;
  return {
    build: async (): Promise<Build | null> => {
      builtGeneration = null;
      const read = await readSlackInterestBlockListForSync();
      if (read === null) return null;
      builtGeneration = read.generation;
      return buildFrom(read.keys);
    },
    // A daemon write can commit before its answer (or timeout) reaches us.
    canShare: () => addsInFlight === 0 && builtGeneration === generations,
    reflected: (what, reflectedFor): void => {
      if (what === 'deleted') settleSlackInterestResync(null, reflectedFor);
      else if (builtGeneration !== null)
        settleSlackInterestResync(builtGeneration, reflectedFor);
    },
  };
}

const REFUSAL_CODES: ReadonlySet<string> = new Set(
  Object.values(SLACK_INTEREST_BLOCK_LIST_ERROR_CODES),
);

/**
 * The daemon refused the add before writing: a newer, unreadable or full
 * list (by its code), or bad input. Anything else may have committed.
 */
function isRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'invalid_argument' ||
    (payload?.kind === 'failed_precondition' &&
      payload.code !== undefined &&
      REFUSAL_CODES.has(payload.code))
  );
}

/**
 * Removes a term from the profile for good: it never syncs again. Rejects
 * when the daemon refuses it (a newer, unreadable or full list) or can't
 * answer.
 */
export async function blockSlackInterestTerm(
  source: SlackInterestSource,
  text: string,
  readAccount: () => Promise<RemovalAccount> = resyncAccount,
): Promise<void> {
  addsInFlight += 1;
  // Read first: a removal is owed to the account signed in as it is made.
  let account: RemovalAccount;
  try {
    account = await readAccount();
  } catch {
    account = undefined;
  }
  let outcome: 'added' | 'unchanged';
  try {
    ({ outcome } = await sessions().run(ADD, (session, options) =>
      session.instruction(
        ADD,
        { agent: slackInterestAgentLabel(source), text },
        options,
      ),
    ));
  } catch (error) {
    // A lost answer may follow a committed add; the sync rebuilds from the
    // daemon's list, so telling it is harmless. A typed refusal wrote nothing.
    if (!isRefusal(error)) {
      failedSinceLeaseActive = true;
      resyncUntilShared(account);
    }
    throw error;
  } finally {
    addsInFlight -= 1;
  }
  // The first sync after it can fail (the daemon gone again): retried too.
  if (outcome === 'added') resyncUntilShared(account);
}
