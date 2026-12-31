export const LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE =
  'Memory consolidation was skipped: this model is blocked by your organization policy.';

export const LOCAL_MEMORY_MODEL_UNAVAILABLE_MESSAGE =
  "Memory consolidation was skipped: your memory model isn't available. Choose another memory model in settings, or try again once it's available.";

export const LOCAL_MEMORY_SYNCED_REBUILD_MESSAGE =
  "Synced memory can't be rebuilt on this device yet.";

export const LOCAL_MEMORY_SYNCED_SECRET_MESSAGE =
  "Synced memory wasn't consolidated because a memory file holds what looks like a secret. Remove the secret, then try again.";

export const LOCAL_MEMORY_SYNCED_REFUSED_MESSAGE =
  "Synced memory wasn't consolidated because the cloud didn't accept the changes.";

export const LOCAL_MEMORY_FULL_SENTENCE_REASONS: ReadonlySet<string> = new Set([
  LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
  LOCAL_MEMORY_MODEL_UNAVAILABLE_MESSAGE,
  LOCAL_MEMORY_SYNCED_REBUILD_MESSAGE,
  LOCAL_MEMORY_SYNCED_REFUSED_MESSAGE,
  LOCAL_MEMORY_SYNCED_SECRET_MESSAGE,
]);

export type { MemoryConsolidationMetrics } from './metrics';
