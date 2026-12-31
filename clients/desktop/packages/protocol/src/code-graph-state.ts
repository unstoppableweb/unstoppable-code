export type CodeGraphSnapshotState =
  | 'missing'
  | 'summary-pending'
  | 'readable'
  | 'read-error';
export type CodeGraphBuildState = 'idle' | 'queued' | 'running';
export type CodeGraphReadFailure =
  | 'queue-timeout'
  | 'execution-timeout'
  | 'busy'
  | 'worker-exit'
  | 'canceled'
  | 'invalid-response'
  | 'database-error';
