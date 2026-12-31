import { randomUUID } from 'node:crypto';
import type {
  PendingSkillSuggestion,
  ResolveSkillSuggestionRequest,
  SkillSuggestion,
  SkillSuggestionChangedEvent,
  SkillSuggestionOrigin,
} from '@canopy/protocol/canopy-core';
import { chainEndsWith } from './clustering';
import {
  MIN_SHARED_CONTENT_TOKENS,
  pairScore,
  sharedContentTokenCount,
  type PromptShape,
} from './normalize';
import {
  isOwnerAvailable,
  ownerLabelFor,
  type MemberOrganizations,
} from './owners';
import { parsePartitionKey } from './partition-key';
import {
  addMatchedTurn,
  isOpenSuggestion,
  resolveStoredSuggestion,
  type SkillSuggestionsFile,
  type SkillSuggestionsRegistry,
  type StoredSkillSuggestion,
} from './registry';

export const MATCH_SCORE_THRESHOLD = 0.4;
export const BANNER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const SUGGESTION_MAX_SHOWS = 3;
export const SUGGESTION_IDLE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
export const BANNER_DISMISSALS_BEFORE_PAUSE = 3;
export const BANNER_PAUSE_MS = 30 * 24 * 60 * 60 * 1000;

export interface SurfacingTurn {
  origin: SkillSuggestionOrigin;
  partition: string;
  turnId: string;
  chainId: string;
  shape: PromptShape;
  chain: readonly string[] | null;
}

export type SkillSuggestionTelemetryAction = 'shown' | 'dismissed' | 'accepted';

export interface SkillSuggestionResolveOutcome {
  resolved: boolean;
  action: {
    action: SkillSuggestionTelemetryAction;
    occurrenceCount: number;
  } | null;
}

export interface SurfacingDeps {
  registry: SkillSuggestionsRegistry;
  isEnabled: () => boolean;
  now: () => number;
  isShareNudgePending: (origin: SkillSuggestionOrigin) => boolean;
  admitsTurn?: (turn: SurfacingTurn) => boolean;
  memberOrganizations: () => MemberOrganizations;
}

interface PendingEntry {
  origin: SkillSuggestionOrigin;
  id: string;
  suggestionId: string;
  state: 'pending' | 'shown';
  shownBy?: number;
  snapshot: SkillSuggestion;
}

const originKey = (origin: SkillSuggestionOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);

function copyOrigin(origin: SkillSuggestionOrigin): SkillSuggestionOrigin {
  return {
    projectId: origin.projectId,
    worktreeId: origin.worktreeId,
    chatId: origin.chatId,
  };
}

export function toSkillSuggestionDto(
  stored: StoredSkillSuggestion,
  organizations: MemberOrganizations,
): SkillSuggestion | null {
  const partition = parsePartitionKey(stored.partition);
  if (!partition || !isOpenSuggestion(stored)) return null;
  if (stored.state !== 'confirmed' && stored.state !== 'shown') return null;
  const isPrivate = partition.privateWorkspaceId !== null;
  return {
    id: stored.id,
    kind: stored.kind,
    title: stored.title,
    occurrenceCount: stored.matchedTurnIds.length,
    summary: stored.summary,
    proposedSkillName: stored.proposedSkillName,
    proposedDescription: stored.proposedDescription,
    parameters: [...stored.parameters],
    chainSkills: [...stored.chainSkills],
    examples: isPrivate ? [] : stored.exemplars.slice(0, 3),
    owner:
      partition.owner.kind === 'organization'
        ? {
            kind: 'organization',
            organizationId: partition.owner.organizationId,
          }
        : { kind: 'personal' },
    ownerLabel: ownerLabelFor(partition, organizations),
    isPrivate,
    lastSeenAt: stored.lastMatchedAt,
    state: stored.state,
  };
}

export function findMatchingSuggestion(
  turn: SurfacingTurn,
  suggestions: readonly StoredSkillSuggestion[],
): { suggestion: StoredSkillSuggestion; matchId: string } | null {
  let best: {
    suggestion: StoredSkillSuggestion;
    matchId: string;
    score: number;
  } | null = null;
  for (const suggestion of suggestions) {
    if (
      !isOpenSuggestion(suggestion) ||
      suggestion.partition !== turn.partition
    )
      continue;
    if (suggestion.kind === 'chain') {
      if (turn.chain && chainEndsWith(turn.chain, suggestion.chainSkills)) {
        if (!best || best.score < 1) {
          best = { suggestion, matchId: turn.chainId, score: 1 };
        }
      }
      continue;
    }
    for (const member of suggestion.members) {
      const score = pairScore(turn.shape, member);
      if (
        score >= MATCH_SCORE_THRESHOLD &&
        sharedContentTokenCount(turn.shape.tokens, member.tokens) >=
          MIN_SHARED_CONTENT_TOKENS &&
        (!best || score > best.score)
      ) {
        best = { suggestion, matchId: turn.turnId, score };
      }
    }
  }
  return best ? { suggestion: best.suggestion, matchId: best.matchId } : null;
}

export function expireStaleSuggestions(
  state: SkillSuggestionsFile,
  now: number,
): string[] {
  const expired: string[] = [];
  for (const suggestion of state.suggestions) {
    if (!isOpenSuggestion(suggestion)) continue;
    if (
      suggestion.showCount >= SUGGESTION_MAX_SHOWS ||
      now - suggestion.lastMatchedAt > SUGGESTION_IDLE_EXPIRY_MS
    ) {
      resolveStoredSuggestion(suggestion, 'expired', now);
      expired.push(suggestion.id);
    }
  }
  return expired;
}

export class SkillSuggestionSurfacingState {
  private generation = 0;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<
    (event: SkillSuggestionChangedEvent) => void
  >();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SurfacingDeps) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const attempt = this.chain.then(operation, operation);
    this.chain = attempt.catch(() => undefined);
    return attempt;
  }

  subscribe(
    listener: (event: SkillSuggestionChangedEvent) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notifyChanged(origin?: SkillSuggestionOrigin): void {
    const event: SkillSuggestionChangedEvent = origin
      ? { origin: copyOrigin(origin) }
      : {};
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  matchTurn(turn: SurfacingTurn): Promise<void> {
    const generation = this.generation;
    return this.enqueue(async () => {
      if (!this.deps.isEnabled() || generation !== this.generation) return;
      const now = this.deps.now();
      const organizations = this.deps.memberOrganizations();
      const key = originKey(turn.origin);
      const result = await this.deps.registry.update(
        (
          draft,
        ):
          | { surfaced: StoredSkillSuggestion | null; expired: boolean }
          | false => {
          if (
            !this.deps.isEnabled() ||
            generation !== this.generation ||
            this.deps.admitsTurn?.(turn) === false
          )
            return false;
          const expired = expireStaleSuggestions(draft, now).length > 0;
          const match = findMatchingSuggestion(turn, draft.suggestions);
          if (!match) return expired ? { surfaced: null, expired } : false;
          const owner = parsePartitionKey(match.suggestion.partition)?.owner;
          if (!owner || !isOwnerAvailable(owner, organizations)) {
            return expired ? { surfaced: null, expired } : false;
          }
          const counted = addMatchedTurn(match.suggestion, match.matchId, now);
          const canSurface =
            counted &&
            match.suggestion.showCount < SUGGESTION_MAX_SHOWS &&
            !this.pending.has(key) &&
            (draft.lastBannerShownAt === null ||
              now - draft.lastBannerShownAt >= BANNER_COOLDOWN_MS) &&
            (draft.bannerPausedUntil === null ||
              draft.bannerPausedUntil <= now) &&
            !this.deps.isShareNudgePending(turn.origin);
          return {
            surfaced: canSurface ? structuredClone(match.suggestion) : null,
            expired,
          };
        },
      );
      if (result !== false && result.expired) this.notifyChanged();
      const stored = result === false ? null : result.surfaced;
      if (
        !stored ||
        !this.deps.isEnabled() ||
        generation !== this.generation ||
        this.pending.has(key)
      )
        return;
      const snapshot = toSkillSuggestionDto(stored, organizations);
      if (!snapshot) return;
      this.pending.set(key, {
        origin: copyOrigin(turn.origin),
        id: randomUUID(),
        suggestionId: stored.id,
        state: 'pending',
        snapshot,
      });
      this.notifyChanged(turn.origin);
    });
  }

  getPending(
    origin: SkillSuggestionOrigin,
    senderId: number,
  ): PendingSkillSuggestion | null {
    if (!this.deps.isEnabled()) return null;
    const entry = this.pending.get(originKey(origin));
    if (!entry || (entry.shownBy !== undefined && entry.shownBy !== senderId))
      return null;
    const owner = entry.snapshot.owner;
    if (
      owner.kind === 'organization' &&
      !this.deps.memberOrganizations().has(owner.organizationId)
    )
      return null;
    return {
      id: entry.id,
      suggestion: structuredClone(entry.snapshot),
      state: entry.state,
    };
  }

  async list(): Promise<SkillSuggestion[]> {
    if (!this.deps.isEnabled()) return [];
    const state = await this.deps.registry.read();
    const organizations = this.deps.memberOrganizations();
    const result: SkillSuggestion[] = [];
    for (const stored of state.suggestions) {
      const partition = parsePartitionKey(stored.partition);
      if (!partition || !isOwnerAvailable(partition.owner, organizations))
        continue;
      const dto = toSkillSuggestionDto(stored, organizations);
      if (dto) result.push(dto);
    }
    return result.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  resolve(
    request: ResolveSkillSuggestionRequest,
    senderId: number,
    canRecover?: (partition: string) => boolean,
  ): Promise<SkillSuggestionResolveOutcome> {
    const refused = { resolved: false, action: null };
    return this.enqueue(async (): Promise<SkillSuggestionResolveOutcome> => {
      const now = this.deps.now();
      if (request.source === 'banner') {
        const key = originKey(request);
        const current = this.pending.get(key);
        const entry = current?.id === request.pendingId ? current : undefined;
        if (
          entry
            ? entry.suggestionId !== request.suggestionId ||
              (entry.shownBy !== undefined && entry.shownBy !== senderId)
            : !canRecover || request.resolution === 'shown'
        )
          return refused;
        if (request.resolution === 'shown' && entry?.state === 'shown')
          return { resolved: true, action: null };
        let occurrenceCount = entry?.snapshot.occurrenceCount ?? 0;
        let staleShown = false;
        let decided = false;
        const written = await this.deps.registry.update((draft) => {
          const stored = draft.suggestions.find(
            (candidate) => candidate.id === request.suggestionId,
          );
          if (!entry) {
            if (
              !stored ||
              !isOpenSuggestion(stored) ||
              !canRecover?.(stored.partition)
            )
              return false;
            const owner = parsePartitionKey(stored.partition)?.owner;
            if (
              !owner ||
              !isOwnerAvailable(owner, this.deps.memberOrganizations())
            )
              return false;
          }
          if (request.resolution === 'shown') {
            if (!stored || !isOpenSuggestion(stored)) {
              staleShown = true;
              return false;
            }
            draft.lastBannerShownAt = now;
            stored.state = 'shown';
            stored.showCount += 1;
            occurrenceCount = stored.matchedTurnIds.length;
            return true;
          }
          if (
            stored &&
            (isOpenSuggestion(stored) || stored.state === 'expired')
          ) {
            occurrenceCount = stored.matchedTurnIds.length;
            resolveStoredSuggestion(stored, request.resolution, now);
            decided = true;
          }
          if (request.resolution === 'dismissed') {
            if (decided) draft.consecutiveBannerDismissals += 1;
            if (
              draft.consecutiveBannerDismissals >=
              BANNER_DISMISSALS_BEFORE_PAUSE
            ) {
              draft.bannerPausedUntil = now + BANNER_PAUSE_MS;
              draft.consecutiveBannerDismissals = 0;
            }
          } else if (decided) {
            draft.consecutiveBannerDismissals = 0;
          }
          return true;
        });
        if (staleShown && entry) {
          if (this.pending.get(key) === entry) this.pending.delete(key);
          this.notifyChanged(entry.origin);
          return refused;
        }
        if (written === false) return refused;
        if (request.resolution === 'shown' && entry) {
          entry.shownBy = senderId;
          entry.state = 'shown';
          this.dropUnshownExcept(entry);
        } else {
          if (entry && this.pending.get(key) === entry)
            this.pending.delete(key);
          this.dropPendingFor(request.suggestionId, entry ?? null, !entry);
        }
        this.notifyChanged(request);
        if (request.resolution !== 'shown') this.notifyChanged();
        return {
          resolved: true,
          action:
            request.resolution === 'shown' || decided
              ? { action: request.resolution, occurrenceCount }
              : null,
        };
      }
      let occurrenceCount = 0;
      const resolved = await this.deps.registry.update((draft) => {
        const stored = draft.suggestions.find(
          (candidate) => candidate.id === request.suggestionId,
        );
        if (!stored || !isOpenSuggestion(stored)) return false;
        occurrenceCount = stored.matchedTurnIds.length;
        resolveStoredSuggestion(stored, request.resolution, now);
        if (request.resolution === 'accepted') {
          draft.consecutiveBannerDismissals = 0;
        }
        return true;
      });
      if (resolved === false) return refused;
      this.dropPendingFor(request.suggestionId, null, true);
      this.notifyChanged();
      return {
        resolved: true,
        action: { action: request.resolution, occurrenceCount },
      };
    });
  }

  dropPendingForSuggestions(suggestionIds: readonly string[]): void {
    for (const id of suggestionIds) this.dropPendingFor(id, null, true);
  }

  private dropPendingFor(
    suggestionId: string,
    except: PendingEntry | null,
    includeShown = false,
  ): void {
    for (const [key, other] of Array.from(this.pending)) {
      if (other === except || other.suggestionId !== suggestionId) continue;
      if (!includeShown && other.state === 'shown') continue;
      this.pending.delete(key);
      this.notifyChanged(other.origin);
    }
  }

  private dropUnshownExcept(except: PendingEntry): void {
    for (const [key, other] of Array.from(this.pending)) {
      if (other === except || other.state === 'shown') continue;
      this.pending.delete(key);
      this.notifyChanged(other.origin);
    }
  }

  clear(origin: SkillSuggestionOrigin): void {
    if (this.pending.delete(originKey(origin))) this.notifyChanged(origin);
  }

  clearAll(): void {
    this.generation += 1;
    const origins = Array.from(this.pending.values()).map(
      (entry) => entry.origin,
    );
    this.pending.clear();
    for (const origin of origins) this.notifyChanged(origin);
    this.notifyChanged();
  }

  pendingOrigins(): SkillSuggestionOrigin[] {
    return Array.from(this.pending.values()).map((entry) =>
      copyOrigin(entry.origin),
    );
  }
}
