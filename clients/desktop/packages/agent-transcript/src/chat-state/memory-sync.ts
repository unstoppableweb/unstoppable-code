export type MemorySyncMode = 'sync' | 'device_only';

export type MemorySyncScopeState =
  | 'syncing'
  | 'paused'
  | 'device_only'
  | 'repair_needed'
  | 'deleted_in_cloud'
  | 'needs_first_enable'
  | 'merging'
  | 'not_started';
