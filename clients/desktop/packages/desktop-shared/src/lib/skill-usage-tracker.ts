import {
  shareTargetFromEnableRef,
  shareTargetKey,
  type SkillShareNudgeOrigin,
  type SkillShareTarget,
} from '@canopy/desktop-shared/lib/skill-share-nudge';
import { matchInvocationEntry } from '@canopy/execution-engine/lib/invocation-prefix-normalizer';
import type { InvocableInventoryEntry } from '@canopy/execution-engine/types/invocable-inventory';

export interface SkillUseRecorder {
  recordUse(
    origin: SkillShareNudgeOrigin,
    target: SkillShareTarget,
    isLive: () => boolean,
  ): Promise<void>;
  clear(origin: SkillShareNudgeOrigin, isLive: () => boolean): void;
}

export interface SkillUsageTurn {
  id: string;
  eligible: boolean;
  used: Set<string>;
}
export class SkillUsageTracker {
  private turn?: SkillUsageTurn;
  private disposed = false;
  private readonly isLive = (): boolean => !this.disposed;
  private readonly toolCalls = new Set<string>();
  private readonly origin: SkillShareNudgeOrigin;
  constructor(
    origin: SkillShareNudgeOrigin,
    private readonly state: SkillUseRecorder,
  ) {
    this.origin = {
      projectId: origin.projectId,
      worktreeId: origin.worktreeId,
      chatId: origin.chatId,
    };
  }
  startTurn(id: string, eligible: boolean): SkillUsageTurn {
    if (this.turn?.id === id) return this.turn;
    this.turn = { id, eligible, used: new Set() };
    return this.turn;
  }
  currentTurn(): SkillUsageTurn | undefined {
    return this.turn;
  }
  endTurn(): void {
    this.turn = undefined;
  }
  observeInvocation(
    turn: SkillUsageTurn | undefined,
    text: string,
    entries: readonly InvocableInventoryEntry[],
  ): void {
    if (this.disposed || !turn?.eligible || turn !== this.turn) return;
    const entry = matchInvocationEntry(text, entries);
    if (entry) this.observeEntry(turn, entry);
  }
  claimToolCall(id: string, subagent: boolean): SkillUsageTurn | undefined {
    if (subagent || this.toolCalls.has(id)) return undefined;
    this.toolCalls.add(id);
    return this.turn?.eligible ? this.turn : undefined;
  }
  observeEntry(
    turn: SkillUsageTurn | undefined,
    entry: InvocableInventoryEntry,
  ): void {
    if (this.disposed || !turn || turn !== this.turn || !turn.eligible) return;
    const target = shareTargetFromEnableRef(entry.enableRef);
    if (!target) return;
    const key = shareTargetKey(target);
    if (turn.used.has(key)) return;
    turn.used.add(key);
    void this.state.recordUse(this.origin, target, this.isLive).catch(() => {
      // eslint-disable-next-line no-console
      console.error('Failed to persist local skill usage');
    });
  }
  dispose(): void {
    this.disposed = true;
    this.turn = undefined;
    this.toolCalls.clear();
    this.state.clear(this.origin, this.isLive);
  }
}
