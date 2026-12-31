import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  ACTIVATION_CAMPAIGN_IDS,
  ACTIVATION_SIGNAL_NAMES,
  CAMPAIGN_SUPPRESSION_REASONS,
} from '@canopy/desktop-shared/types';
import type {
  ActivationCampaignId,
  ActivationCampaignRecord,
  ActivationJourneyMutationResult,
  ActivationJourneyPersistedState,
  ActivationSignalName,
  CampaignSuppressionReason,
  LegacyPromotionalSendHistory,
} from '@canopy/desktop-shared/types';
import { getActivationJourneyFilePath } from '../../lib/paths';

const ACTIVATION_JOURNEY_FILE_VERSION = 1;
const LEGACY_SEND_IDS = [
  'start-chat',
  'connect-accounts',
  'add-capability',
  'create-account',
] as const;

interface ActivationJourneyFile extends ActivationJourneyPersistedState {
  version: number;
  updatedAt: string;
}

let stateCache: ActivationJourneyPersistedState | null = null;
let stateLoad: Promise<ActivationJourneyPersistedState> | null = null;
let writeChain: Promise<void> = Promise.resolve();

function emptyState(): ActivationJourneyPersistedState {
  return {
    firstOpenAt: null,
    lastActiveAt: null,
    holdout: null,
    campaigns: {},
    signals: {},
    gettingStarted: { steps: {} },
  };
}

function cloneState(
  state: ActivationJourneyPersistedState,
): ActivationJourneyPersistedState {
  const campaigns: Partial<
    Record<ActivationCampaignId, ActivationCampaignRecord>
  > = {};
  for (const [id, record] of Object.entries(state.campaigns)) {
    if (isActivationCampaignId(id) && record !== undefined) {
      campaigns[id] = { ...record };
    }
  }
  return {
    firstOpenAt: state.firstOpenAt,
    lastActiveAt: state.lastActiveAt,
    holdout: state.holdout,
    campaigns,
    signals: { ...state.signals },
    gettingStarted: normalizeLegacySendHistory(state.gettingStarted),
    ...(state.legacyChecklistMigrationVersion === 1
      ? { legacyChecklistMigrationVersion: 1 }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isActivationCampaignId(value: unknown): value is ActivationCampaignId {
  return (
    typeof value === 'string' &&
    (ACTIVATION_CAMPAIGN_IDS as readonly string[]).includes(value)
  );
}

function isActivationSignalName(value: unknown): value is ActivationSignalName {
  return (
    typeof value === 'string' &&
    (ACTIVATION_SIGNAL_NAMES as readonly string[]).includes(value)
  );
}

function isSuppressionReason(
  value: unknown,
): value is CampaignSuppressionReason {
  return (
    typeof value === 'string' &&
    (CAMPAIGN_SUPPRESSION_REASONS as readonly string[]).includes(value)
  );
}

function normalizeCampaignRecord(value: unknown): ActivationCampaignRecord {
  const record: ActivationCampaignRecord = {};
  if (!isRecord(value)) return record;
  if (typeof value.sentAt === 'string') record.sentAt = value.sentAt;
  if (typeof value.suppressedAt === 'string') {
    record.suppressedAt = value.suppressedAt;
  }
  if (isSuppressionReason(value.suppressedReason)) {
    record.suppressedReason = value.suppressedReason;
  }
  if (typeof value.clickedAt === 'string') record.clickedAt = value.clickedAt;
  return record;
}

function normalizeLegacySendHistory(
  value: unknown,
): LegacyPromotionalSendHistory {
  const record: LegacyPromotionalSendHistory = { steps: {} };
  if (!isRecord(value) || !isRecord(value.steps)) return record;
  for (const id of LEGACY_SEND_IDS) {
    const step = value.steps[id];
    if (!isRecord(step) || typeof step.sentAt !== 'string') continue;
    const timestamp = Date.parse(step.sentAt);
    if (Number.isFinite(timestamp))
      record.steps[id] = { sentAt: new Date(timestamp).toISOString() };
  }
  return record;
}

function normalizeState(value: unknown): ActivationJourneyPersistedState {
  const state = emptyState();
  if (!isRecord(value) || value.version !== ACTIVATION_JOURNEY_FILE_VERSION) {
    return state;
  }
  if (typeof value.firstOpenAt === 'string') {
    state.firstOpenAt = value.firstOpenAt;
  }
  if (typeof value.lastActiveAt === 'string') {
    state.lastActiveAt = value.lastActiveAt;
  }
  if (typeof value.holdout === 'boolean') {
    state.holdout = value.holdout;
  }
  if (isRecord(value.campaigns)) {
    for (const [id, record] of Object.entries(value.campaigns)) {
      if (isActivationCampaignId(id)) {
        state.campaigns[id] = normalizeCampaignRecord(record);
      }
    }
  }
  if (isRecord(value.signals)) {
    for (const [name, observedAt] of Object.entries(value.signals)) {
      if (isActivationSignalName(name) && typeof observedAt === 'string') {
        state.signals[name] = observedAt;
      }
    }
  }
  state.gettingStarted = normalizeLegacySendHistory(value.gettingStarted);
  if (value.legacyChecklistMigrationVersion === 1)
    state.legacyChecklistMigrationVersion = 1;
  return state;
}

async function readStateFile(): Promise<ActivationJourneyPersistedState> {
  try {
    const raw = await readFile(getActivationJourneyFilePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return normalizeState(parsed);
  } catch {
    return emptyState();
  }
}

async function loadState(): Promise<ActivationJourneyPersistedState> {
  if (stateCache !== null) return stateCache;
  stateLoad ??= readStateFile();
  const value = await stateLoad;
  stateCache ??= value;
  return stateCache;
}

function enqueueWrite(state: ActivationJourneyPersistedState): void {
  const contents: ActivationJourneyFile = {
    version: ACTIVATION_JOURNEY_FILE_VERSION,
    updatedAt: new Date().toISOString(),
    ...cloneState(state),
  };
  const attempt = async (): Promise<void> => {
    const filePath = getActivationJourneyFilePath();
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.tmp`;
    try {
      const handle = await open(tempPath, 'w');
      try {
        await handle.writeFile(
          `${JSON.stringify(contents, null, 2)}\n`,
          'utf8',
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  };
  writeChain = writeChain.then(attempt, attempt).catch(() => undefined);
}

let mutationChain: Promise<unknown> = Promise.resolve();

function mutateState(
  mutate: (state: ActivationJourneyPersistedState) => boolean,
): Promise<ActivationJourneyMutationResult> {
  const run = async (): Promise<ActivationJourneyMutationResult> => {
    const current = await loadState();
    const next = cloneState(current);
    const changed = mutate(next);
    if (!changed) {
      return { state: cloneState(current), changed: false };
    }
    stateCache = next;
    enqueueWrite(next);
    return { state: cloneState(next), changed: true };
  };
  const step = mutationChain.then(run, run);
  mutationChain = step.catch(() => undefined);
  return step;
}

export async function readActivationJourneyState(): Promise<ActivationJourneyPersistedState> {
  return cloneState(await loadState());
}

export function recordFirstOpen(
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    if (state.firstOpenAt !== null) return false;
    state.firstOpenAt = now;
    return true;
  });
}

const ACTIVITY_RESOLUTION_MS = 60_000;

export function recordActivity(
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    if (state.lastActiveAt !== null) {
      if (state.lastActiveAt >= now) return false;
      const previousMs = Date.parse(state.lastActiveAt);
      const nextMs = Date.parse(now);
      if (
        !Number.isNaN(previousMs) &&
        !Number.isNaN(nextMs) &&
        nextMs - previousMs < ACTIVITY_RESOLUTION_MS
      ) {
        return false;
      }
    }
    state.lastActiveAt = now;
    return true;
  });
}

export function latchCampaignSent(
  id: ActivationCampaignId,
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    const record = state.campaigns[id];
    if (record?.sentAt !== undefined) return false;
    state.campaigns[id] = { ...record, sentAt: now };
    return true;
  });
}

export function latchCampaignSuppressed(
  id: ActivationCampaignId,
  reason: CampaignSuppressionReason,
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    const record = state.campaigns[id];
    if (record?.sentAt !== undefined) return false;
    if (record?.suppressedReason === reason) return false;
    state.campaigns[id] = {
      ...record,
      suppressedAt: now,
      suppressedReason: reason,
    };
    return true;
  });
}

export function latchCampaignClicked(
  id: ActivationCampaignId,
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    const record = state.campaigns[id];
    if (record?.clickedAt !== undefined) return false;
    state.campaigns[id] = { ...record, clickedAt: now };
    return true;
  });
}

export function unlatchCampaignDeliveryFailure(
  campaignId: ActivationCampaignId,
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    const record = state.campaigns[campaignId];
    if (record?.sentAt === undefined) return false;
    state.campaigns[campaignId] = {
      ...record,
      sentAt: undefined,
      suppressedAt: now,
      suppressedReason: 'delivery-failed',
    };
    return true;
  });
}

export function releaseDeliveryFailures(
  now: string,
  minAgeMs: number,
): Promise<ActivationJourneyMutationResult> {
  const nowMs = Date.parse(now);
  return mutateState((state) => {
    let changed = false;
    const release = (record: ActivationCampaignRecord | undefined): void => {
      if (record?.suppressedReason !== 'delivery-failed') return;
      const failedAtMs =
        record.suppressedAt === undefined
          ? NaN
          : Date.parse(record.suppressedAt);
      if (!Number.isNaN(failedAtMs) && nowMs - failedAtMs < minAgeMs) return;
      delete record.suppressedAt;
      delete record.suppressedReason;
      changed = true;
    };
    for (const record of Object.values(state.campaigns)) release(record);
    return changed;
  });
}

export function mergeLegacyChecklistSignals(
  signals: Partial<Record<ActivationSignalName, string>>,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    if (state.legacyChecklistMigrationVersion === 1) return false;
    for (const name of ACTIVATION_SIGNAL_NAMES) {
      const timestamp = signals[name];
      if (state.signals[name] === undefined && timestamp !== undefined)
        state.signals[name] = timestamp;
    }
    state.legacyChecklistMigrationVersion = 1;
    return true;
  });
}

export function latchActivationSignal(
  name: ActivationSignalName,
  now: string,
): Promise<ActivationJourneyMutationResult> {
  return mutateState((state) => {
    if (state.signals[name] !== undefined) return false;
    state.signals[name] = now;
    return true;
  });
}

export async function drainActivationJourneyWrites(): Promise<void> {
  await mutationChain.catch(() => undefined);
  await writeChain.catch(() => undefined);
}
