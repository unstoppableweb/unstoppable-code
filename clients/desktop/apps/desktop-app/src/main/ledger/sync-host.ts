import { randomUUID } from 'node:crypto';
import { isOrgTeamsLapsed } from '@canopy/desktop-shared/lib/org-billing-state-parsing';
import type { LedgerWorkspaceOwner } from '@canopy/core-runtime/node/ledger/sync-policy';
import { readLedgerWorkspaceOwner as readLedgerWorkspaceOwnerWith } from '@canopy/core-runtime/node/ledger/workspace-owner';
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
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { readInstallationGeneration } from '../lib/installation-generation';
import { getInstallId } from '../lib/install-identity';
import { readWorkspaceOwnership } from '../lib/workspace-persistence';
import { getTelemetrySyncPort } from '../services/telemetry-sync-port';
import { controlLedgerSyncOnDaemon } from './daemon-ledger-lifecycle-route';
import { onLedgerHostChannelAttached } from './daemon-ledger-route';

export function readLedgerWorkspaceOwner(
  container: LedgerContainer,
): Promise<LedgerWorkspaceOwner> {
  return readLedgerWorkspaceOwnerWith(container, readWorkspaceOwnership);
}

export async function ledgerMirrorSupportsGlobalScopes(options: {
  readonly live: boolean;
}): Promise<boolean> {
  try {
    if (options.live) {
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
  const sharing = getTelemetrySyncPort().getSummariesSharing();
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
    fastTiming: false,
  };
}

function send(
  control: LedgerSyncControl,
  order?: LedgerSyncControlOrder,
): Promise<void> {
  return controlLedgerSyncOnDaemon(control, order).catch((): void => undefined);
}

let reprobeEnforcedSettings: () => void = (): void => undefined;

export function setLedgerSyncProhibitionHandler(handler: () => void): void {
  reprobeEnforcedSettings = handler;
}

export function noteLedgerSyncProhibited(): void {
  reprobeEnforcedSettings();
}

let enabled = false;
let generation = 0;
const epoch = randomUUID();
const orderOf = (seq: number): LedgerSyncControlOrder => ({ epoch, seq });
let queued: Promise<void> = Promise.resolve();
let scheduled = 0;
type OrderedFacts = { readonly order: number; readonly facts: LedgerSyncFacts };
let newest: OrderedFacts | null = null;
let dispatched = 0;
let enableOwed = false;
let unsubscribers: Array<() => void> = [];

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

function resendEnable(): void {
  if (!enabled) return;
  enableOwed = true;
  sendInOrder();
}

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
  sendInOrder();
  if (unsubscribers.length === 0) {
    unsubscribers = [
      subscribeCanopyCloudAccountChanges(sendFacts),
      getTelemetrySyncPort().subscribeSummariesSharing(sendFacts),
      onLedgerHostChannelAttached(resendEnable),
    ];
  }
}

export function requestLedgerSync(): void {
  if (enabled) void send({ action: 'request' });
}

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

export function rebindLedgerGuestScopes(
  fromAccountId: string,
  toAccountId: string,
): Promise<void> {
  return send({ action: 'rebindGuest', fromAccountId, toAccountId });
}
