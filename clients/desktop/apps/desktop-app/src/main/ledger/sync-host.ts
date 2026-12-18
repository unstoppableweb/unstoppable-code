import { randomUUID } from 'node:crypto';
import { isOrgTeamsLapsed } from '@canopy/desktop-shared/lib/org-billing-state-parsing';
import type { LedgerWorkspaceOwner } from '@canopy/core-runtime/node/ledger/sync-policy';
import type {
  LedgerContainer,
  LedgerSyncControl,
  LedgerSyncControlOrder,
  LedgerSyncFacts,
} from '@canopy/protocol/canopy-core';
import { LEDGER_GLOBAL_CAPABILITY } from '@canopy/protocol/canopy-server';
import {
  assertCanopyCloudCapability,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { isE2eBuild } from '../lib/e2e-gate';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { readInstallationGeneration } from '../lib/installation-generation';
import { getInstallId } from '../lib/install-identity';
import {
  readWorkspaceOwnership,
  type WorkspaceOwnershipRead,
} from '../lib/workspace-persistence';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { controlLedgerSyncOnDaemon } from './daemon-ledger-lifecycle-route';
import { onLedgerHostChannelAttached } from './daemon-ledger-route';

/*
 * The desktop's Ledger sync (phase 13) runs on core-daemon since CAN-9905
 * LG-3b2 (Ruling 16:18 UK Dec 14), over the daemon's own cloud custody
 * (Ruling 12:00 R4). Main follows `canopy-ledger-enabled` and sends the
 * facts only it holds (Q7): this device's portal id and installation
 * generation, effective `summaries` sharing and the organizations whose
 * billing lapsed, again whenever they may have changed. It answers the
 * daemon's workspace-ownership and capability read-backs.
 */

/**
 * Only authoritative ownership can distinguish an organization from Personal.
 * The canonical reader reports malformed owner bindings as `unreadable`.
 */
export function toLedgerWorkspaceOwner(
  read: WorkspaceOwnershipRead,
): LedgerWorkspaceOwner {
  if (read.authority !== 'ok') return { kind: 'unknown' };
  const owner = read.owner;
  return owner === undefined
    ? { kind: 'personal' }
    : {
        kind: 'organization',
        organizationId: owner.organizationId,
        projectId: owner.projectId,
      };
}

export async function readLedgerWorkspaceOwner(
  container: LedgerContainer,
): Promise<LedgerWorkspaceOwner> {
  // App Advisor entries belong to no workspace; a global (workflow) Ledger's
  // owner is its container's, never a workspace's.
  if (container.kind === 'advisor_entry' || container.kind === 'global') {
    return { kind: 'personal' };
  }
  try {
    return toLedgerWorkspaceOwner(
      await readWorkspaceOwnership(container.workspaceId),
    );
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Whether the mirror advertises `ledger-global-v1`: what the account stored,
 * or the mirror's own answer, which `live` always asks for. Fails closed.
 */
export async function ledgerMirrorSupportsGlobalScopes(options: {
  readonly live: boolean;
}): Promise<boolean> {
  try {
    if (options.live) {
      // Without the stored list, the check asks the mirror itself.
      const credentials = await resolveCanopyCloudCredentialContext();
      await assertCanopyCloudCapability(LEDGER_GLOBAL_CAPABILITY, {
        ...credentials,
        capabilities: [],
      });
    } else {
      await assertCanopyCloudCapability(LEDGER_GLOBAL_CAPABILITY);
    }
    return true;
  } catch {
    return false;
  }
}

async function readLedgerSyncFacts(): Promise<LedgerSyncFacts> {
  const deviceId = await getInstallId().catch((): null => null);
  const installationGeneration =
    deviceId === null
      ? null
      : await readInstallationGeneration(deviceId).catch((): null => null);
  const sharing = getTelemetrySyncService().getSummariesSharing();
  const account = await readCanopyCloudAccountWithStatus().catch(() => null);
  const entry = account?.status === 'ok' ? account.entry : null;
  return {
    deviceId,
    installationGeneration,
    summaries: sharing.visibility,
    summariesProhibited: sharing.prohibited,
    lapsedOrganizationIds: (entry?.organizations ?? [])
      .map((organization) => organization.id)
      .filter((id) => isOrgTeamsLapsed(entry?.orgBillingStates, id)),
    fastTiming: isE2eBuild() && process.env.CANOPY_E2E_LEDGER_SYNC_FAST === '1',
  };
}

function send(
  control: LedgerSyncControl,
  order?: LedgerSyncControlOrder,
): Promise<void> {
  return controlLedgerSyncOnDaemon(control, order).catch((): void => undefined);
}

let reprobeEnforcedSettings: () => void = (): void => undefined;

/**
 * What the host does when the mirror refuses summaries before this device's
 * policy said so: read the organizations' enforced settings again.
 */
export function setLedgerSyncProhibitionHandler(handler: () => void): void {
  reprobeEnforcedSettings = handler;
}

/** The daemon's sync reported a summaries refusal (`core.ledger.changes`). */
export function noteLedgerSyncProhibited(): void {
  reprobeEnforcedSettings();
}

let enabled = false;
/**
 * Bumped when sync turns on or off and when it stops: a facts read that began
 * before sends nothing, so a late enable or facts never follows a newer
 * disable or stop to the daemon. It is also the `seq` of each On, Off and
 * stop in this run's `epoch`, so a daemon that serves ordering (CAN-9905 A2b)
 * refuses one from an older generation that arrives late. Facts, request and
 * guest rebind carry no order.
 */
let generation = 0;
/** This run of main: with `generation` it orders the daemon's on/off (A2b). */
const epoch = randomUUID();
const orderOf = (seq: number): LedgerSyncControlOrder => ({ epoch, seq });
/**
 * The last enable or facts send this generation scheduled. Each send waits for
 * the one before it to settle, so the daemon gets them in the order main saw
 * the changes even when a later facts read finishes first. Reset whenever the
 * generation changes, so a read the old one still waits on holds nothing up.
 */
let queued: Promise<void> = Promise.resolve();
/** Numbers the scheduled sends, in order, across generations. */
let scheduled = 0;
type OrderedFacts = { readonly order: number; readonly facts: LedgerSyncFacts };
/** This generation's newest successful facts read. */
let newest: OrderedFacts | null = null;
/** The order of the facts this generation last dispatched. */
let dispatched = 0;
/**
 * Sync turned on and the daemon has not accepted that enable yet, or main's
 * Ledger host channel (re)attached since (`resendEnable`): the next send of
 * this generation goes out as the enable.
 */
let enableOwed = false;
let unsubscribers: Array<() => void> = [];

/**
 * Starts the facts read now and takes the next place in this generation's
 * send order. A send is skipped when a newer one is already scheduled behind
 * it, so facts a later change made obsolete never reach the daemon first. A
 * send whose own read failed uses the newest facts read successfully this
 * generation, if those have not gone out yet. Nothing is sent without facts:
 * while an enable is owed (sync just turned on, or the host channel
 * (re)attached since), it goes out with the next facts this generation
 * dispatches, and is owed again if the daemon refuses it.
 */
function sendInOrder(): void {
  const started = generation;
  const order = ++scheduled;
  const read = readLedgerSyncFacts().then(
    (facts) => {
      if (started === generation && (newest?.order ?? 0) < order)
        newest = { order, facts };
      return facts;
    },
    (): null => null,
  );
  const previous = queued;
  queued = (async (): Promise<void> => {
    await previous;
    const facts = await read;
    if (started !== generation || scheduled > order) return;
    const latest = facts === null ? newest : { order, facts };
    if (latest === null || latest.order <= dispatched) return;
    dispatched = latest.order;
    const { facts: latestFacts } = latest;
    const enable = enableOwed;
    enableOwed = false;
    const accepted = await (
      enable
        ? controlLedgerSyncOnDaemon(
            { action: 'enable', enabled: true, facts: latestFacts },
            orderOf(started),
          )
        : controlLedgerSyncOnDaemon({ action: 'facts', facts: latestFacts })
    ).then(
      (): boolean => true,
      (): boolean => false,
    );
    if (enable && !accepted && started === generation) enableOwed = true;
  })();
}

function sendFacts(): void {
  if (enabled) sendInOrder();
}

/**
 * Main's Ledger host channel (re)attached. A restarted daemon has sync off
 * and no facts, so while sync is on the enable is owed again and goes out in
 * this generation's order. It also sends an enable the daemon could not take
 * before it was up. For sync already on, the daemon keeps it on and only
 * takes the facts again.
 */
function resendEnable(): void {
  if (!enabled) return;
  enableOwed = true;
  sendInOrder();
}

/**
 * Follows `canopy-ledger-enabled`: the daemon's sync starts when it turns on,
 * with main's facts, and stops when it turns off.
 */
export function setLedgerSyncEnabled(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  generation += 1;
  queued = Promise.resolve();
  newest = null;
  dispatched = 0;
  enableOwed = next;
  if (!next) {
    void send({ action: 'enable', enabled: false }, orderOf(generation));
    return;
  }
  // The enable takes the first place, ahead of any facts a change sends.
  sendInOrder();
  if (unsubscribers.length === 0) {
    unsubscribers = [
      subscribeCanopyCloudAccountChanges(sendFacts),
      getTelemetrySyncService().subscribeSummariesSharing(sendFacts),
      onLedgerHostChannelAttached(resendEnable),
    ];
  }
}

/** Something outside an entry command changed a scope's outbox: sync soon. */
export function requestLedgerSync(): void {
  if (enabled) void send({ action: 'request' });
}

/** Stops the daemon's sync before main's Ledger session closes. Never rejects. */
export async function stopLedgerSync(): Promise<void> {
  enabled = false;
  generation += 1;
  queued = Promise.resolve();
  newest = null;
  dispatched = 0;
  enableOwed = false;
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  await send({ action: 'stop' }, orderOf(generation));
}

/**
 * The server merged a guest account into the account signed in now: the
 * guest's scopes move to it and resume syncing (LD02). Resolves once the
 * daemon recorded the rebind durably. Never rejects.
 */
export function rebindLedgerGuestScopes(
  fromAccountId: string,
  toAccountId: string,
): Promise<void> {
  return send({ action: 'rebindGuest', fromAccountId, toAccountId });
}
