import { randomUUID } from 'node:crypto';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from '../lib/background-helper-queue';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  findChainCandidates,
  findPromptCandidates,
  MIN_CHAIN_CHATS,
  meetsGroupThreshold,
  type ChainCandidate,
  type PromptCandidate,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/clustering';
import type {
  buildScanPrompt,
  chooseScanModel,
  InventorySkill,
  runSkillSuggestionScanModel,
  ScanModelRun,
  validateScanOutput,
  ValidatedSuggestion,
} from './clustering-generator';
import {
  chainMatchId,
  turnMatchId,
  type ChatChainFingerprint,
  type FingerprintRow,
  type FingerprintStore,
  type RetainedChats,
  type TurnFingerprint,
} from './fingerprint-store';
import { isOwnerAvailable, type MemberOrganizations } from './owners';
import { parsePartitionKey, type SkillSuggestionPartition } from './partition';
import {
  isOpenSuggestion,
  MAX_SUGGESTION_MEMBERS,
  type StoredSkillSuggestion,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/registry';
import { SUGGESTION_IDLE_EXPIRY_MS } from '@canopy/core-runtime/node/catalog/skill-suggestions/surfacing-state';
import type { SkillSuggestionStatePort } from './daemon-client';
import type { TimeSlicer } from '@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer';

export const SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MIN_NEW_FINGERPRINTS = 10;

export type PartitionScanOutcome =
  | 'no_candidates'
  | 'confirmed'
  | 'none_confirmed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface ScanGenerator {
  chooseScanModel: typeof chooseScanModel;
  buildScanPrompt: typeof buildScanPrompt;
  runSkillSuggestionScanModel: typeof runSkillSuggestionScanModel;
  validateScanOutput: typeof validateScanOutput;
  MAX_UNCLUSTERED_PROMPTS: number;
}

export interface ScanDeps {
  store: FingerprintStore;
  state: SkillSuggestionStatePort;
  slicer: TimeSlicer;
  now: () => number;
  isAllowed: () => boolean;
  readPreferences: () => Promise<PreferencesData>;
  readOrganizations: () => Promise<MemberOrganizations>;
  loadInventory: () => Promise<InventorySkill[]>;
  loadGenerator: () => Promise<ScanGenerator>;
  liveProjectIds: () => Promise<ReadonlySet<string> | null>;
  retainedChats?: (
    now: number,
    isAllowed: () => boolean,
  ) => Promise<RetainedChats | null>;
  onPartitionScanned?: (
    outcome: PartitionScanOutcome,
    candidateCount: number,
  ) => void;
}

export interface ScanPassOptions {
  waiveMinimum: boolean;
}

function waivesMinimum(
  options: ScanPassOptions,
  lastScanAt: Readonly<Record<string, number>>,
  key: string,
): boolean {
  return options.waiveMinimum || lastScanAt[key] === undefined;
}

function newTurnCount(rows: readonly TurnFingerprint[], since: number): number {
  return rows.filter((row) => row.createdAt > since).length;
}

async function hasDuePartition(
  deps: ScanDeps,
  now: number,
  options: ScanPassOptions,
  organizations: MemberOrganizations,
): Promise<boolean> {
  const [rows, state] = await Promise.all([
    deps.store.read(),
    deps.state.readScanState(),
  ]);
  const newTurns = new Map<string, number>();
  for (const row of rows) {
    const lastScan = state.lastScanAt[row.partition] ?? 0;
    if (now - lastScan < SCAN_INTERVAL_MS) continue;
    const partition = parsePartitionKey(row.partition);
    if (!partition || !isOwnerAvailable(partition.owner, organizations))
      continue;
    if (waivesMinimum(options, state.lastScanAt, row.partition)) return true;
    if (row.kind !== 'turn' || row.createdAt <= lastScan) continue;
    const count = (newTurns.get(row.partition) ?? 0) + 1;
    if (count >= MIN_NEW_FINGERPRINTS) return true;
    newTurns.set(row.partition, count);
  }
  return false;
}

export async function runScanPass(
  deps: ScanDeps,
  options: ScanPassOptions,
): Promise<'done' | 'cancelled'> {
  const now = deps.now();
  if (!deps.isAllowed()) return 'cancelled';
  const epoch = deps.state.epoch();
  const organizations = await deps.readOrganizations();
  if (!deps.isAllowed()) return 'cancelled';
  const expired = await deps.state.expireStale(epoch, now, organizations);
  if (!expired.applied) return 'cancelled';

  if (!(await hasDuePartition(deps, now, options, organizations)))
    return 'done';
  const live = {
    liveProjectIds: await deps.liveProjectIds(),
    retainedChats: (await deps.retainedChats?.(now, deps.isAllowed)) ?? null,
  };
  if (!deps.isAllowed() || deps.slicer.stopped) return 'cancelled';
  const rows = await deps.store.compact({ now, ...live });
  if (!deps.isAllowed()) return 'cancelled';

  const byPartition = new Map<string, FingerprintRow[]>();
  for (const row of rows) {
    const list = byPartition.get(row.partition);
    if (list) list.push(row);
    else byPartition.set(row.partition, [row]);
  }
  for (const [key, partitionRows] of Array.from(byPartition)) {
    const partition = parsePartitionKey(key);
    if (!partition || !isOwnerAvailable(partition.owner, organizations))
      continue;
    const state = await deps.state.readScanState();
    const lastScan = state.lastScanAt[key] ?? 0;
    if (now - lastScan < SCAN_INTERVAL_MS) continue;
    const turns = partitionRows.filter(
      (row): row is TurnFingerprint => row.kind === 'turn',
    );
    if (
      !waivesMinimum(options, state.lastScanAt, key) &&
      newTurnCount(turns, lastScan) < MIN_NEW_FINGERPRINTS
    )
      continue;
    const chains = partitionRows.filter(
      (row): row is ChatChainFingerprint => row.kind === 'chat_chain',
    );
    let outcome: PartitionScanOutcome;
    let candidateCount = 0;
    try {
      const result = await scanPartition(
        deps,
        epoch,
        partition,
        turns,
        chains,
        state.suggestions,
      );
      outcome = result.outcome;
      candidateCount = result.candidateCount;
    } catch (error) {
      logMainProcessWarn('[skill-suggestions] partition scan failed', error);
      outcome = 'failed';
    }
    if (outcome === 'cancelled') return 'cancelled';
    deps.onPartitionScanned?.(outcome, candidateCount);
    if (!deps.isAllowed()) return 'cancelled';
    if (!(await deps.state.markScanned(epoch, key, now))) return 'cancelled';
  }
  return 'done';
}

function newStoredSuggestion(
  validated: ValidatedSuggestion,
  partition: SkillSuggestionPartition,
  now: number,
): StoredSkillSuggestion {
  const lastMatchedAt = Math.max(
    0,
    ...validated.members.map((row) => row.createdAt),
    ...validated.chainChats.map((row) => row.lastActivityAt),
  );
  return {
    id: validated.reuseId ?? randomUUID(),
    kind: validated.kind,
    state: 'confirmed',
    partition: partition.key,
    title: validated.title,
    summary: validated.summary,
    proposedSkillName: validated.proposedSkillName,
    proposedDescription: validated.proposedDescription,
    parameters: validated.parameters,
    chainSkills: validated.chainSkills,
    exemplars: partition.privateWorkspaceId === null ? validated.exemplars : [],
    members: [...validated.members]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_SUGGESTION_MEMBERS)
      .map((row) => ({ tokens: [...row.tokens], tools: [...row.tools] })),
    matchedTurnIds: Array.from(new Set(validated.matchedTurnIds)),
    showCount: 0,
    createdAt: now,
    lastMatchedAt: lastMatchedAt || now,
  };
}

function withoutDeletedWorkspaces(
  entry: ValidatedSuggestion,
  partition: SkillSuggestionPartition,
  liveProjects: ReadonlySet<string> | null,
): ValidatedSuggestion | null {
  if (liveProjects === null) return entry;
  if (
    partition.privateWorkspaceId !== null &&
    !liveProjects.has(partition.privateWorkspaceId)
  )
    return null;
  const members = entry.members.filter((row) =>
    liveProjects.has(row.projectId),
  );
  const chainChats = entry.chainChats.filter((row) =>
    liveProjects.has(row.projectId),
  );
  if (
    members.length === entry.members.length &&
    chainChats.length === entry.chainChats.length
  )
    return entry;
  if (entry.kind === 'prompt' && !meetsGroupThreshold(members)) return null;
  if (entry.kind === 'chain' && chainChats.length < MIN_CHAIN_CHATS)
    return null;
  return {
    ...entry,
    members,
    chainChats,
    exemplars: [],
    matchedTurnIds:
      entry.kind === 'prompt'
        ? members.map((row) => turnMatchId(row))
        : chainChats.map((row) => chainMatchId(row)),
  };
}

async function scanPartition(
  deps: ScanDeps,
  epoch: number,
  partition: SkillSuggestionPartition,
  turns: readonly TurnFingerprint[],
  chains: readonly ChatChainFingerprint[],
  suggestions: readonly StoredSkillSuggestion[],
): Promise<{ outcome: PartitionScanOutcome; candidateCount: number }> {
  const existing = suggestions.filter(
    (entry) => entry.partition === partition.key,
  );
  const active = existing.filter((entry) => entry.state !== 'expired');
  const excludeTurnIds = new Set(
    active.flatMap((entry) => entry.matchedTurnIds),
  );
  const allPromptCandidates: PromptCandidate[] | null =
    await findPromptCandidates(turns, {
      excludeTurnIds,
      slicer: deps.slicer,
    });
  if (allPromptCandidates === null)
    return { outcome: 'cancelled', candidateCount: 0 };
  const freshSince = deps.now() - SUGGESTION_IDLE_EXPIRY_MS;
  const promptCandidates = allPromptCandidates.filter(
    (candidate) =>
      Math.max(0, ...candidate.members.map((row) => row.createdAt)) >
      freshSince,
  );
  const chainCandidates: ChainCandidate[] = findChainCandidates(chains, {
    existingChains: active
      .filter((entry) => entry.kind === 'chain')
      .map((entry) => entry.chainSkills),
  }).filter(
    (candidate) =>
      Math.max(0, ...candidate.chats.map((row) => row.lastActivityAt)) >
      freshSince,
  );
  const candidateCount = promptCandidates.length + chainCandidates.length;
  if (candidateCount === 0) return { outcome: 'no_candidates', candidateCount };
  if (!deps.isAllowed() || deps.slicer.stopped)
    return { outcome: 'cancelled', candidateCount };

  const generator = await deps.loadGenerator();
  const choice = await generator.chooseScanModel(
    await deps.readPreferences(),
    partition,
  );
  if (choice.kind === 'skip' && choice.noBillingSource === true) {
    return { outcome: 'cancelled', candidateCount };
  }
  if (choice.kind === 'skip') {
    logMainProcessWarn('[skill-suggestions] partition scan skipped', {
      reason: choice.reason,
    });
    return { outcome: 'skipped', candidateCount };
  }
  const clustered = new Set(
    promptCandidates.flatMap((candidate) =>
      candidate.members.map((row) => turnMatchId(row)),
    ),
  );
  const unclustered = [...turns]
    .filter(
      (row) =>
        !clustered.has(turnMatchId(row)) &&
        !excludeTurnIds.has(turnMatchId(row)),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, generator.MAX_UNCLUSTERED_PROMPTS);
  const prepared = generator.buildScanPrompt({
    partition,
    promptCandidates,
    chainCandidates,
    unclustered,
    inventory: await deps.loadInventory(),
    priorSuggestions: existing.filter((entry) => !isOpenSuggestion(entry)),
  });
  let run: ScanModelRun;
  try {
    const result = await enqueueBackgroundHelperTask({
      priority: BACKGROUND_HELPER_PRIORITIES.skillSuggestions,
      task: async () =>
        deps.isAllowed()
          ? generator.runSkillSuggestionScanModel(prepared, choice, partition)
          : null,
    });
    if (!result) return { outcome: 'cancelled', candidateCount };
    run = result;
  } catch (error) {
    if (isHelperNoBillingSourceError(error)) {
      return { outcome: 'cancelled', candidateCount };
    }
    throw error;
  }
  if (!deps.isAllowed()) {
    run.finalize(
      'failure',
      'Skill suggestions were turned off during the scan',
    );
    return { outcome: 'cancelled', candidateCount };
  }
  const inventoryNames = new Set(
    (await deps.loadInventory()).map((skill) => skill.name),
  );
  const liveProjects = await deps.liveProjectIds();
  const now = deps.now();
  let confirmed = 0;
  let gateClosed = false;
  try {
    if (!deps.isAllowed()) {
      gateClosed = true;
    } else {
      const current = await deps.state.readScanState();
      const validated = generator.validateScanOutput(run.output, {
        partition,
        prepared,
        inventoryNames,
        existing: current.suggestions.filter(
          (entry) => entry.partition === partition.key,
        ),
      });
      const kept = validated.flatMap((entry) => {
        const live = withoutDeletedWorkspaces(entry, partition, liveProjects);
        return live ? [newStoredSuggestion(live, partition, now)] : [];
      });
      if (!deps.isAllowed()) {
        gateClosed = true;
      } else if (kept.length > 0) {
        const committed = await deps.state.commitScan(
          epoch,
          partition.key,
          kept,
        );
        gateClosed = !committed.applied;
        confirmed = committed.confirmed;
      }
    }
  } catch (error) {
    run.finalize(
      'failure',
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  if (gateClosed) {
    run.finalize(
      'failure',
      'Skill suggestions were turned off during the scan',
    );
    return { outcome: 'cancelled', candidateCount };
  }
  run.finalize('success');
  return {
    outcome: confirmed > 0 ? 'confirmed' : 'none_confirmed',
    candidateCount,
  };
}
