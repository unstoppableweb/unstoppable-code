export type MemorySyncMode = 'sync' | 'device_only';

export type MemorySyncScopeState =
  | 'syncing'
  | 'paused'
  | 'device_only'
  | 'repair_needed'
  | 'deleted_in_cloud'
  /** This computer holds memory the cloud does not have yet. */
  | 'needs_first_enable'
  /** A first enable started and has not finished. */
  | 'merging'
  /** Nothing to sync yet. */
  | 'not_started';
