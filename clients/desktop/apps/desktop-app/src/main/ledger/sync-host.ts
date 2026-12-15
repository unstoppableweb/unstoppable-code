import { isOrgTeamsLapsed } from '@canopy/desktop-shared/lib/org-billing-state-parsing';
import type { LedgerWorkspaceOwner } from '@canopy/core-runtime/node/ledger/sync-policy';
import type {
  LedgerContainer,
  LedgerSyncControl,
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

function send(control: LedgerSyncControl): Promise<void> {
  return controlLedgerSyncOnDaemon(control).catch((): void => undefined);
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
let unsubscribers: Array<() => void> = [];

async function sendFacts(): Promise<void> {
  if (enabled)
    await send({ action: 'facts', facts: await readLedgerSyncFacts() });
}

/**
 * Follows `canopy-ledger-enabled`: the daemon's sync starts when it turns on,
 * with main's facts, and stops when it turns off.
 */
export function setLedgerSyncEnabled(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  if (!next) {
    void send({ action: 'enable', enabled: false });
    return;
  }
  if (unsubscribers.length === 0) {
    unsubscribers = [
      subscribeCanopyCloudAccountChanges((): void => void sendFacts()),
      getTelemetrySyncService().subscribeSummariesSharing(
        (): void => void sendFacts(),
      ),
    ];
  }
  void readLedgerSyncFacts().then((facts) =>
    send({ action: 'enable', enabled: true, facts }),
  );
}

/** Something outside an entry command changed a scope's outbox: sync soon. */
export function requestLedgerSync(): void {
  if (enabled) void send({ action: 'request' });
}

/** Stops the daemon's sync before main's Ledger session closes. Never rejects. */
export async function stopLedgerSync(): Promise<void> {
  enabled = false;
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  await send({ action: 'stop' });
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
