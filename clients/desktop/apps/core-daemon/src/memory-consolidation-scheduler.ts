import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  createMemoryScopeWatchRegistry,
  type MemoryScopeWatchRegistry,
} from '@canopy/core-runtime/node/memory';
import {
  createConsolidationScheduler,
  type ConsolidationScheduler,
  type ConsolidationSchedulerHostState,
  type ConsolidationSchedulerPorts,
  type ScheduledConsolidationTarget,
} from '@canopy/core-runtime/node/memory/consolidation';
import {
  readChatLearningPreferences,
  type ChatLearningCoordinator,
} from '@canopy/core-runtime/node/memory/transcript-learning';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { canRaiseOwner, raiseMemoryOwner } from './memory-chats-learn';
import {
  daemonBackgroundConsolidationRun,
  daemonConsolidationScopeReads,
  type DaemonMemoryConsolidationRunOptions,
} from './memory-consolidation-run';

const HOST_STATE_DEADLINE_MS = 10_000;

const UNREACHABLE: ConsolidationSchedulerHostState = {
  reachable: false,
  idle: false,
  learnFromChats: false,
};

export interface DaemonConsolidationSchedulerOptions extends Pick<
  DaemonMemoryConsolidationRunOptions,
  'dataRoot' | 'replicas' | 'runTracker' | 'host' | 'helperDeadlineMs'
> {
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  /** The chats.learn coordinator, once its module is composed. */
  readonly learner?: () => ChatLearningCoordinator | undefined;
  /** Test seam: the folder watch registry. */
  readonly watchRegistry?: MemoryScopeWatchRegistry;
  /** Test seam: shorter debounce, hourly cap and sweep. */
  readonly timing?: ConsolidationSchedulerPorts['timing'];
}

/**
 * Background memory consolidation on core-daemon (CAN-9910 O6). Idle comes
 * from the owner's `owner.memory.chatsLearn.hostState` (global `chatsIdle`);
 * no owner answer means no run. Bot memory is never scheduled.
 */
export function createDaemonConsolidationScheduler(
  options: DaemonConsolidationSchedulerOptions,
): ConsolidationScheduler {
  const { dataRoot, replicas } = options;
  const reads = daemonConsolidationScopeReads(dataRoot);
  const deviceDir = (target: ScheduledConsolidationTarget): string =>
    target.scope === 'user'
      ? join(dataRoot, 'memory')
      : resolve(dataRoot, 'workspaces', target.workspaceId, 'memory');
  const scopeDir = (target: ScheduledConsolidationTarget): string =>
    replicas?.resolveScope(target)?.dir ?? deviceDir(target);
  const run = daemonBackgroundConsolidationRun({
    ...options,
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
  });
  const watchRegistry =
    options.watchRegistry ??
    createMemoryScopeWatchRegistry({
      scopeDir: (target) => {
        if (target.scope === 'bot')
          throw new Error('Bot memory is not scheduled.');
        return scopeDir(target);
      },
      caseSensitivePaths: hostOperatingSystem() === 'linux',
    });

  return createConsolidationScheduler({
    ...(options.timing !== undefined ? { timing: options.timing } : {}),
    hostState: async (signal) => {
      const { owner } = options;
      if (!canRaiseOwner(owner, 'owner.memory.chatsLearn.hostState'))
        return UNREACHABLE;
      const answer = await raiseMemoryOwner(
        owner,
        { action: 'owner.memory.chatsLearn.hostState' },
        HOST_STATE_DEADLINE_MS,
        signal,
      );
      if (answer?.kind !== 'memory.chatsLearn.hostState') return UNREACHABLE;
      return {
        reachable: true,
        idle: answer.chatsIdle,
        learnFromChats: answer.flagEnabled,
      };
    },
    memoryEnabled: async () =>
      (await readChatLearningPreferences(dataRoot)).localMemoryEnabled,
    // The user scope and every project folder that holds memory.
    scopes: async () => {
      const projects = await readdir(join(dataRoot, 'workspaces'), {
        withFileTypes: true,
      }).catch(() => []);
      return [
        { scope: 'user' as const },
        ...projects
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({
            scope: 'workspace' as const,
            workspaceId: entry.name,
          })),
      ];
    },
    watch: (target, onDirty) => watchRegistry.watchScope(target, onDirty),
    scopeDir,
    isReplica: (dir) =>
      resolve(dir).startsWith(resolve(dataRoot, 'memory-replicas')),
    readState: reads.readState,
    collectInput: reads.collectInput,
    learnBefore: async (target, signal) => {
      await options.learner?.()?.learn(target, signal);
    },
    run: async (target, dir, shouldContinue, signal) => {
      const status = await run(target, dir, shouldContinue, signal);
      if (status === null) return { result: 'skipped', unresolvedLinks: 0 };
      const state = await reads.readState(dir);
      return {
        result: status.lastResult ?? 'skipped',
        reason: status.lastReason,
        unresolvedLinks: state?.unresolvedLinks?.length ?? 0,
      };
    },
    warn: (message, code) => process.emitWarning(message, { code }),
    onStaleAlert: (alert) =>
      process.emitWarning(
        `Local memory consolidation has not succeeded for ${alert.daysFailing} days.`,
        { code: 'LOCAL_MEMORY_CONSOLIDATION_STALE' },
      ),
  });
}
