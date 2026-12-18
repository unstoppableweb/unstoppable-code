import type { CatalogSkillSuggestionScanState } from '@canopy/protocol/canopy-core';
import { matchIdProjectId } from './fingerprint-ids';
import { isOwnerAvailable, type MemberOrganizations } from './owners';
import { isPrivatePartition, parsePartitionKey } from './partition-key';
import {
  isOpenSuggestion,
  purgeWorkspaceFromState,
  resolveStoredSuggestion,
  type SkillSuggestionsFile,
  type StoredSkillSuggestion,
} from './registry';
import { expireStaleSuggestions } from './surfacing-state';

/**
 * The scan pass and backfill writes Electron main's scanner sends core-daemon
 * as typed instructions (CAN-9911), applied inside the daemon's serialized
 * read-modify-write so no second writer can lose an update.
 */

/** Most match ids a scan view carries per suggestion (the newest). */
const SCAN_VIEW_MAX_MATCHES = 10_000;

/** Main's scan view: no member shapes or examples ever leave the daemon. */
export function toScanState(
  state: SkillSuggestionsFile,
): CatalogSkillSuggestionScanState {
  return {
    suggestions: state.suggestions.map((entry) => ({
      ...structuredClone(entry),
      exemplars: [],
      members: [],
      matchedTurnIds: entry.matchedTurnIds.slice(-SCAN_VIEW_MAX_MATCHES),
    })),
    lastScanAt: { ...state.lastScanAt },
    backfill: structuredClone(state.backfill),
  };
}

/**
 * Before a pass, stale suggestions and those of left organizations expire.
 * Moved from main's scan.ts. Returns the expired ids.
 */
export function expireForScan(
  draft: SkillSuggestionsFile,
  organizations: MemberOrganizations,
  now: number,
): string[] {
  const ids = expireStaleSuggestions(draft, now);
  for (const suggestion of draft.suggestions) {
    if (!isOpenSuggestion(suggestion)) continue;
    const owner = parsePartitionKey(suggestion.partition)?.owner;
    if (owner && isOwnerAvailable(owner, organizations)) continue;
    // An empty membership read is unknown (rollout off, signed out, still
    // loading), not a departure; list and getPending hide them meanwhile.
    if (owner?.kind === 'organization' && organizations.size === 0) continue;
    resolveStoredSuggestion(suggestion, 'expired', now);
    ids.push(suggestion.id);
  }
  return ids;
}

/** A group overlapping a kept suggestion by more than this is rejected. */
export const SCAN_OVERLAP_REJECT_SHARE = 0.5;

/** Share of `ids` also in `against`. */
export function overlapShare(
  ids: readonly string[],
  against: readonly string[],
): number {
  if (ids.length === 0) return 0;
  const other = new Set(against);
  return ids.filter((id) => other.has(id)).length / ids.length;
}

/**
 * Commits the suggestions main's scan validated against its scan view. Each
 * is re-checked against the current state, as validation inside the write
 * would have checked it: one that reuses an id the state no longer holds as
 * expired, overlaps a kept (not expired) suggestion by more than half or
 * repeats its chain, or takes a kept suggestion's skill name, is dropped.
 * Returns the ids it stored.
 */
export function commitScanSuggestions(
  draft: SkillSuggestionsFile,
  partition: string,
  incoming: readonly StoredSkillSuggestion[],
): string[] {
  const stored: string[] = [];
  // Siblings of one commit were validated together (one chat set can feed
  // two chain candidates), so only suggestions already kept can block.
  const committed = new Set<string>();
  for (const entry of incoming) {
    if (entry.partition !== partition) continue;
    const index = draft.suggestions.findIndex(
      (candidate) => candidate.id === entry.id,
    );
    const existing = index === -1 ? null : draft.suggestions[index];
    if (existing && existing.state !== 'expired') continue;
    const blocked = draft.suggestions.some(
      (kept) =>
        kept.id !== entry.id &&
        !committed.has(kept.id) &&
        kept.partition === partition &&
        kept.state !== 'expired' &&
        (kept.proposedSkillName === entry.proposedSkillName ||
          overlapShare(entry.matchedTurnIds, kept.matchedTurnIds) >
            SCAN_OVERLAP_REJECT_SHARE ||
          (entry.kind === 'chain' &&
            kept.kind === 'chain' &&
            JSON.stringify(kept.chainSkills) ===
              JSON.stringify(entry.chainSkills))),
    );
    if (blocked) continue;
    const next: StoredSkillSuggestion = {
      ...structuredClone(entry),
      exemplars: isPrivatePartition(partition) ? [] : [...entry.exemplars],
      matchedTurnIds: Array.from(new Set(entry.matchedTurnIds)),
    };
    if (index === -1) draft.suggestions.push(next);
    else draft.suggestions[index] = next;
    stored.push(next.id);
    committed.add(next.id);
  }
  return stored;
}

export interface WorkspacesPurge {
  suggestionsRemoved: number;
  matchesRemoved: number;
  /** Removed suggestions and ones whose matches or examples were cut. */
  touchedIds: string[];
  /** Whether anything changed, a private partition's scan time included. */
  changed: boolean;
}

/**
 * Purges deleted workspaces from the state, as a workspace deletion does,
 * and names every suggestion it removed or cut so their banners drop too.
 */
export function purgeWorkspaces(
  draft: SkillSuggestionsFile,
  workspaceIds: Iterable<string>,
  now: number,
): WorkspacesPurge {
  const shape = (entry: StoredSkillSuggestion): string =>
    JSON.stringify([
      entry.state,
      entry.matchedTurnIds.length,
      entry.exemplars.length,
      entry.members.length,
    ]);
  const before = new Map(
    draft.suggestions.map((entry) => [entry.id, shape(entry)]),
  );
  const scanKeys = Object.keys(draft.lastScanAt).length;
  let suggestionsRemoved = 0;
  let matchesRemoved = 0;
  for (const workspaceId of workspaceIds) {
    const result = purgeWorkspaceFromState(draft, workspaceId, now);
    suggestionsRemoved += result.suggestionsRemoved;
    matchesRemoved += result.matchesRemoved;
  }
  const after = new Map(
    draft.suggestions.map((entry) => [entry.id, shape(entry)]),
  );
  const touchedIds = Array.from(before)
    .filter(([id, was]) => after.get(id) !== was)
    .map(([id]) => id);
  return {
    suggestionsRemoved,
    matchesRemoved,
    touchedIds,
    changed:
      touchedIds.length > 0 ||
      scanKeys !== Object.keys(draft.lastScanAt).length,
  };
}

/**
 * Workspaces the state still names (private partitions, match ids) that no
 * longer exist: a deletion whose purge never reached the daemon.
 */
export function missingWorkspaces(
  draft: SkillSuggestionsFile,
  live: ReadonlySet<string>,
): string[] {
  const named = new Set<string>();
  for (const key of Object.keys(draft.lastScanAt)) {
    const workspace = parsePartitionKey(key)?.privateWorkspaceId;
    if (workspace) named.add(workspace);
  }
  for (const entry of draft.suggestions) {
    const workspace = parsePartitionKey(entry.partition)?.privateWorkspaceId;
    if (workspace) named.add(workspace);
    for (const id of entry.matchedTurnIds) {
      const project = matchIdProjectId(id);
      if (project) named.add(project);
    }
  }
  return Array.from(named).filter((id) => !live.has(id));
}
