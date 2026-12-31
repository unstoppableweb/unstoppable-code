import { readdir } from 'node:fs/promises';
import { hasAnyDaemonChatTurn } from '../canopy-runtime/daemon-chat-work';
import { recordSkillSuggestionTelemetry } from '../lib/desktop-telemetry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspacesRootDir } from '../lib/paths';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  defaultBackfillSources,
  listRetainedChatIds,
  runBackfill,
} from './backfill';
import type { InventorySkill } from './clustering-generator';
import { skillSuggestionClient } from './daemon-client';
import { isSkillSuggestionScanEnabled } from './feature-gate';
import { getFingerprintStore, type RetainedChats } from './fingerprint-store';
import { readMemberOrganizations } from './owners';
import { runScanPass } from './scan';
import type { SchedulerRunContext } from './scheduler';

const BUSY_RECHECK_MS = 30_000;

async function loadInventorySkills(): Promise<InventorySkill[]> {
  try {
    const { loadCachedInventory } =
      await import('../plugins/invocable-inventory-service');
    const cache = await loadCachedInventory();
    const seen = new Set<string>();
    const skills: InventorySkill[] = [];
    for (const entry of cache?.entries ?? []) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      skills.push({ name: entry.name, description: entry.description });
    }
    return skills;
  } catch (error) {
    logMainProcessWarn('[skill-suggestions] inventory read failed', error);
    return [];
  }
}

async function liveWorkspaceIds(): Promise<ReadonlySet<string> | null> {
  try {
    const entries = await readdir(getWorkspacesRootDir(), {
      withFileTypes: true,
    });
    return new Set(
      entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );
  } catch (error) {
    logMainProcessWarn('[skill-suggestions] workspace listing failed', error);
    return null;
  }
}

async function retainedChats(
  now: number,
  isAllowed: () => boolean,
): Promise<RetainedChats | null> {
  try {
    return await listRetainedChatIds(now, isAllowed);
  } catch (error) {
    logMainProcessWarn('[skill-suggestions] chat listing failed', error);
    return null;
  }
}

export const scanReads = {
  readPreferences: readPreferencesFile,
  readOrganizations: readMemberOrganizations,
  loadInventory: loadInventorySkills,
  liveProjectIds: liveWorkspaceIds,
  retainedChats,
};

async function coreDaemonIsBusy(): Promise<boolean> {
  try {
    return await hasAnyDaemonChatTurn();
  } catch (error) {
    logMainProcessWarn(
      '[skill-suggestions] running chats could not be read',
      error,
    );
    return true;
  }
}

export async function runSkillSuggestionPass(
  { slicer, cancel }: Pick<SchedulerRunContext, 'slicer' | 'cancel'>,
  onRowsChanged: () => void,
): Promise<void> {
  const context = getWorkspaceContextService();
  await context.initialize();
  await context.whenIdle();
  const account = context.accountId();
  const generation = context.identityGeneration();
  if (
    !account ||
    context.adoptedIdentity().messageOwner !== `account:${account}`
  ) {
    cancel();
    return;
  }
  const isAllowed = (): boolean =>
    context.accountId() === account &&
    context.identityGeneration() === generation &&
    isSkillSuggestionScanEnabled() &&
    !slicer.stopped;
  if (!isAllowed()) return cancel();
  if ((await coreDaemonIsBusy()) || !isAllowed()) {
    cancel();
    return;
  }
  const recheck = setInterval(() => {
    void coreDaemonIsBusy().then((busy) => {
      if (busy) cancel();
    });
  }, BUSY_RECHECK_MS);
  recheck.unref?.();
  try {
    const store = getFingerprintStore();
    await skillSuggestionClient.purgeMissingWorkspaces();
    const before = await skillSuggestionClient.readScanState();
    if (!isAllowed()) return cancel();
    const waiveMinimum = !before.backfill.done;
    if (!before.backfill.done) {
      const result = await runBackfill({
        store,
        state: skillSuggestionClient,
        slicer,
        now: Date.now,
        isAllowed,
        ...defaultBackfillSources,
      });
      onRowsChanged();
      if (result === 'cancelled') {
        cancel();
        return;
      }
    }
    await runScanPass(
      {
        store,
        state: skillSuggestionClient,
        slicer,
        now: Date.now,
        isAllowed,
        loadGenerator: () => import('./clustering-generator'),
        onPartitionScanned: (outcome, candidateCount) =>
          recordSkillSuggestionTelemetry({
            action: 'scan',
            outcome,
            candidateCount,
          }),
        ...scanReads,
      },
      { waiveMinimum },
    );
  } finally {
    clearInterval(recheck);
  }
}
