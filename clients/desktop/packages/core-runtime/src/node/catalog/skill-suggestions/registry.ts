import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  SkillSuggestionKind,
  SkillSuggestionState,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { renameReplacing } from '../../rename-replacing';
import {
  MIN_CHAIN_CHATS,
  MIN_GROUP_CHATS,
  MIN_GROUP_MEMBERS,
} from './clustering';
import { matchIdChatKey, matchIdProjectId } from './fingerprint-ids';
import {
  isPrivatePartition,
  isPrivatePartitionOfWorkspace,
} from './partition-key';

export const MAX_SUGGESTION_MEMBERS = 15;

export interface SuggestionMember {
  tokens: string[];
  tools: string[];
}

export interface StoredSkillSuggestion {
  id: string;
  kind: SkillSuggestionKind;
  state: SkillSuggestionState;
  partition: string;
  title: string;
  summary: string;
  proposedSkillName: string;
  proposedDescription: string;
  parameters: string[];
  chainSkills: string[];
  exemplars: string[];
  members: SuggestionMember[];
  matchedTurnIds: string[];
  showCount: number;
  createdAt: number;
  lastMatchedAt: number;
  resolvedAt?: number;
}

export interface BackfillCursor {
  done: boolean;
  nextChatIndex: number;
  chatIdsSnapshot?: string[];
}

export interface SkillSuggestionsFile {
  version: 1;
  suggestions: StoredSkillSuggestion[];
  lastBannerShownAt: number | null;
  lastScanAt: Record<string, number>;
  consecutiveBannerDismissals: number;
  bannerPausedUntil: number | null;
  backfill: BackfillCursor;
}

export const OPEN_STATES: ReadonlySet<SkillSuggestionState> =
  new Set<SkillSuggestionState>(['confirmed', 'shown']);

export function isOpenSuggestion(suggestion: StoredSkillSuggestion): boolean {
  return OPEN_STATES.has(suggestion.state);
}

export function emptySkillSuggestionsFile(): SkillSuggestionsFile {
  return {
    version: 1,
    suggestions: [],
    lastBannerShownAt: null,
    lastScanAt: {},
    consecutiveBannerDismissals: 0,
    bannerPausedUntil: null,
    backfill: { done: false, nextChatIndex: 0 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringArray(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    result.push(entry);
  }
  return result.slice(0, max);
}
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function isState(value: unknown): value is SkillSuggestionState {
  return (
    value === 'confirmed' ||
    value === 'shown' ||
    value === 'accepted' ||
    value === 'dismissed' ||
    value === 'expired'
  );
}

function parseMember(value: unknown): SuggestionMember | null {
  if (!isRecord(value)) return null;
  const tokens = stringArray(value.tokens, 200);
  const tools = stringArray(value.tools, 50);
  return tokens && tools ? { tokens, tools } : null;
}

function parseSuggestion(value: unknown): StoredSkillSuggestion | null {
  if (!isRecord(value)) return null;
  const parameters = stringArray(value.parameters, 5);
  const chainSkills = stringArray(value.chainSkills, 5);
  const exemplars = stringArray(value.exemplars, 3);
  const matchedTurnIds = stringArray(value.matchedTurnIds, 10_000);
  const createdAt = finiteNumber(value.createdAt);
  const lastMatchedAt = finiteNumber(value.lastMatchedAt);
  const showCount = finiteNumber(value.showCount);
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    (value.kind !== 'prompt' && value.kind !== 'chain') ||
    !isState(value.state) ||
    typeof value.partition !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.summary !== 'string' ||
    typeof value.proposedSkillName !== 'string' ||
    typeof value.proposedDescription !== 'string' ||
    !parameters ||
    !chainSkills ||
    !exemplars ||
    !matchedTurnIds ||
    !Array.isArray(value.members) ||
    createdAt === null ||
    lastMatchedAt === null ||
    showCount === null
  )
    return null;
  const members: SuggestionMember[] = [];
  for (const entry of value.members.slice(0, MAX_SUGGESTION_MEMBERS)) {
    const member = parseMember(entry);
    if (member) members.push(member);
  }
  const resolvedAt = finiteNumber(value.resolvedAt);
  return {
    id: value.id,
    kind: value.kind,
    state: value.state,
    partition: value.partition,
    title: value.title,
    summary: value.summary,
    proposedSkillName: value.proposedSkillName,
    proposedDescription: value.proposedDescription,
    parameters,
    chainSkills,
    exemplars: isPrivatePartition(value.partition) ? [] : exemplars,
    members,
    matchedTurnIds: Array.from(new Set(matchedTurnIds)),
    showCount,
    createdAt,
    lastMatchedAt,
    ...(resolvedAt === null ? {} : { resolvedAt }),
  };
}

export function parseSkillSuggestionsFile(
  value: unknown,
): SkillSuggestionsFile | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (!Array.isArray(value.suggestions)) return null;
  const result = emptySkillSuggestionsFile();
  const seen = new Set<string>();
  for (const entry of value.suggestions) {
    const suggestion = parseSuggestion(entry);
    if (!suggestion || seen.has(suggestion.id)) continue;
    seen.add(suggestion.id);
    result.suggestions.push(suggestion);
  }
  result.lastBannerShownAt = finiteNumber(value.lastBannerShownAt);
  if (isRecord(value.lastScanAt)) {
    for (const [key, at] of Object.entries(value.lastScanAt)) {
      const parsed = finiteNumber(at);
      if (parsed !== null) result.lastScanAt[key] = parsed;
    }
  }
  const dismissals = finiteNumber(value.consecutiveBannerDismissals);
  result.consecutiveBannerDismissals =
    dismissals !== null && dismissals >= 0 ? Math.floor(dismissals) : 0;
  result.bannerPausedUntil = finiteNumber(value.bannerPausedUntil);
  if (isRecord(value.backfill)) {
    const next = finiteNumber(value.backfill.nextChatIndex);
    const snapshot = stringArray(value.backfill.chatIdsSnapshot, 10_000);
    result.backfill = {
      done: value.backfill.done === true,
      nextChatIndex: next !== null && next >= 0 ? Math.floor(next) : 0,
      ...(snapshot ? { chatIdsSnapshot: snapshot } : {}),
    };
  }
  return result;
}

export function addMatchedTurn(
  suggestion: StoredSkillSuggestion,
  turnId: string,
  now: number,
): boolean {
  if (suggestion.matchedTurnIds.includes(turnId)) return false;
  suggestion.matchedTurnIds.push(turnId);
  suggestion.lastMatchedAt = now;
  return true;
}

export function resolveStoredSuggestion(
  suggestion: StoredSkillSuggestion,
  state: 'accepted' | 'dismissed' | 'expired',
  now: number,
): void {
  suggestion.state = state;
  suggestion.resolvedAt = now;
  suggestion.exemplars = [];
  suggestion.members = [];
}

export function resetForPreferenceOff(state: SkillSuggestionsFile): boolean {
  const before = state.suggestions.length;
  state.suggestions = state.suggestions.filter(
    (entry) => !isOpenSuggestion(entry),
  );
  const changed =
    state.suggestions.length !== before ||
    state.backfill.done ||
    state.backfill.nextChatIndex !== 0 ||
    state.backfill.chatIdsSnapshot !== undefined ||
    Object.keys(state.lastScanAt).length > 0;
  state.backfill = { done: false, nextChatIndex: 0 };
  state.lastScanAt = {};
  return changed;
}

export interface WorkspacePurgeResult {
  suggestionsRemoved: number;
  matchesRemoved: number;
}

function meetsStoredGroupRule(suggestion: StoredSkillSuggestion): boolean {
  const ids = suggestion.matchedTurnIds;
  if (suggestion.kind === 'chain') return ids.length >= MIN_CHAIN_CHATS;
  return (
    ids.length >= MIN_GROUP_MEMBERS &&
    new Set(ids.map(matchIdChatKey)).size >= MIN_GROUP_CHATS
  );
}

export function purgeWorkspaceFromState(
  state: SkillSuggestionsFile,
  workspaceId: string,
  now: number,
): WorkspacePurgeResult {
  const before = state.suggestions.length;
  state.suggestions = state.suggestions.filter(
    (entry) => !isPrivatePartitionOfWorkspace(entry.partition, workspaceId),
  );
  for (const key of Object.keys(state.lastScanAt)) {
    if (isPrivatePartitionOfWorkspace(key, workspaceId))
      delete state.lastScanAt[key];
  }
  let matchesRemoved = 0;
  const touched = new Set<StoredSkillSuggestion>();
  for (const suggestion of state.suggestions) {
    const kept = suggestion.matchedTurnIds.filter(
      (id) => matchIdProjectId(id) !== workspaceId,
    );
    matchesRemoved += suggestion.matchedTurnIds.length - kept.length;
    if (kept.length !== suggestion.matchedTurnIds.length) {
      suggestion.exemplars = [];
      suggestion.members = [];
      touched.add(suggestion);
    }
    suggestion.matchedTurnIds = kept;
  }
  state.suggestions = state.suggestions.filter(
    (entry) =>
      !touched.has(entry) ||
      !isOpenSuggestion(entry) ||
      meetsStoredGroupRule(entry),
  );
  for (const entry of state.suggestions) {
    if (touched.has(entry) && isOpenSuggestion(entry)) {
      resolveStoredSuggestion(entry, 'expired', now);
    }
  }
  return {
    suggestionsRemoved: before - state.suggestions.length,
    matchesRemoved,
  };
}

export interface SkillSuggestionsRegistryOptions {
  readonly platform: PlatformOperatingSystem;
  path: string;
  warn?: (message: string) => void;
}

export class SkillSuggestionsRegistry {
  private chain: Promise<unknown> = Promise.resolve();
  private cache: SkillSuggestionsFile | null = null;
  private loggedCorruption = false;

  constructor(private readonly options: SkillSuggestionsRegistryOptions) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.chain.then(operation, operation);
    this.chain = pending.catch(() => undefined);
    return pending;
  }

  private async load(): Promise<SkillSuggestionsFile> {
    if (this.cache) return this.cache;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.options.path, 'utf8'));
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        this.cache = emptySkillSuggestionsFile();
        return this.cache;
      }
      if (!(error instanceof SyntaxError)) throw error;
      parsed = null;
    }
    const state = parseSkillSuggestionsFile(parsed);
    if (!state && !this.loggedCorruption) {
      this.loggedCorruption = true;
      this.options.warn?.(
        '[skill-suggestions] state file unreadable; starting empty',
      );
    }
    this.cache = state ?? emptySkillSuggestionsFile();
    return this.cache;
  }

  private async write(state: SkillSuggestionsFile): Promise<void> {
    const path = this.options.path;
    await mkdir(dirname(path), { recursive: true });
    const temp = join(dirname(path), `.skill-suggestions.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(state, null, 2), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await renameReplacing(temp, path, { platform: this.options.platform });
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  read(): Promise<SkillSuggestionsFile> {
    return this.serialize(async () => structuredClone(await this.load()));
  }

  update<T>(
    mutator: (draft: SkillSuggestionsFile) => T | false,
  ): Promise<T | false> {
    return this.serialize(async () => {
      const draft = structuredClone(await this.load());
      const result = mutator(draft);
      if (result === false) return false;
      await this.write(draft);
      this.cache = draft;
      return result;
    });
  }
}
