export type DeferredToolsReloadState =
  | 'idle'
  | 'result_pending'
  | 'ui_prepared'
  | 'interrupting'
  | 'enabling'
  | 'resuming'
  | 'completed';
