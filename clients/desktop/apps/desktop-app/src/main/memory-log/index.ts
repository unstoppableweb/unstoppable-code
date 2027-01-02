import { app } from 'electron';
import { fileIndexMemoryReading } from '@canopy/core-runtime/node/filesystem/file-search';
import {
  chatEventBacklogMemoryReading,
  onChatEventBacklogCap,
} from '@canopy/core-runtime/node/heap-guard/chat-event-backlog';
import { codexOwnerLanesMemoryReading } from '@canopy/execution-engine/node/codex-runtime/owner-admission-lanes';
import { claudeStdoutHeldMemoryReading } from '../agents/claude-process-host-runner';
import { cachedTranscriptsMemoryReading } from '../lib/chat-transcript-log';
import {
  heapGuardState,
  onMainHeapLevelChange,
  onMainHeapShed,
} from '../lib/heap-guard';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getResourceMonitorService } from '../resource-monitor';
import { chatQueuesMemoryReading } from '../services/chat-queue-service';
import {
  createAllocationSampler,
  createAllocationSamplerHolds,
  followHeapPressure,
  summarizeAllocations,
  type AllocationSampler,
} from './allocation-sampler';
import {
  activateMemoryLog,
  createMemoryLog,
  memoryLogChatRef,
  type MemoryLog,
} from './memory-log';

let active: MemoryLog | undefined;
const sampler = createAllocationSampler();
const samplerHolds = createAllocationSamplerHolds(sampler);

export function mainAllocationSampler(): AllocationSampler {
  return sampler;
}

export function holdAllocationSampler(holder: string): Promise<boolean> {
  return samplerHolds.hold(holder);
}

export function releaseAllocationSampler(holder: string): Promise<void> {
  return samplerHolds.release(holder);
}

export function startMemoryLog(): void {
  if (active) return;
  onMainHeapLevelChange((level) => followHeapPressure(samplerHolds, level));
  followHeapPressure(samplerHolds, heapGuardState()?.level ?? 'normal');
  active = createMemoryLog({
    directory: app.getPath('logs'),
    resourceSnapshot: () => getResourceMonitorService().getSnapshot(),
    heapGuard: heapGuardState,
    onHeapShed: onMainHeapShed,
    components: {
      chatEventBacklog: chatEventBacklogMemoryReading,
      claudeStdoutHeld: claudeStdoutHeldMemoryReading,
      codexOwnerLanes: codexOwnerLanesMemoryReading,
      cachedTranscripts: cachedTranscriptsMemoryReading,
      fileIndex: fileIndexMemoryReading,
      chatQueues: chatQueuesMemoryReading,
    },
    allocations: async () => {
      const profile = await sampler.readProfile();
      return profile ? summarizeAllocations(profile) : null;
    },
    warn: logMainProcessWarn,
  });
  onChatEventBacklogCap((event) => {
    if (event.kind !== 'capped') return;
    logMainProcessWarn(
      '[chat-event-backlog] A chat reached its event backlog cap',
      {
        chat: memoryLogChatRef(event.chatKey),
        provider: event.providerType,
        scope: event.scope,
        chatBytes: event.chatBytes,
        limitBytes: event.limitBytes,
      },
    );
  });
  activateMemoryLog(active);
  void active.sample();
}
