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
} from '@canopy/core-runtime/node/slack-interest/interest-terms';

export const DAEMON_SLACK_INTEREST_BLOCK_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const READ = 'core.slack.interestBlockList.read' as const;
const ADD = 'core.slack.interestBlockList.add' as const;

const LOST_ANSWER_RESYNC_MS = 60_000;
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

let failedSinceLeaseActive = false;

type RemovalAccount = string | null | undefined;
let resyncAccount: () => Promise<RemovalAccount> = () => Promise.resolve(null);

const listeners = new Set<() => void>();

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

function resyncUntilShared(account: RemovalAccount): void {
  generations += 1;
  notify();
  if (resync !== null) {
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

export async function readSlackInterestBlockListForSync(): Promise<{
  readonly keys: ReadonlySet<string>;
  readonly generation: number;
} | null> {
  const generation = generations;
  const keys = await readSlackInterestBlockList();
  return keys === null ? null : { keys, generation };
}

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

export async function blockSlackInterestTerm(
  source: SlackInterestSource,
  text: string,
  readAccount: () => Promise<RemovalAccount> = resyncAccount,
): Promise<void> {
  addsInFlight += 1;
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
    if (!isRefusal(error)) {
      failedSinceLeaseActive = true;
      resyncUntilShared(account);
    }
    throw error;
  } finally {
    addsInFlight -= 1;
  }
  if (outcome === 'added') resyncUntilShared(account);
}
