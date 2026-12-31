export type PreferencesReadView = 'runtime' | 'persisted';
export type PreferencesLoadErrorReason = 'read' | 'parse' | 'version';
export interface PreferencesLoadError {
  timestamp: string;
  reason: PreferencesLoadErrorReason;
  message: string;
  filePath: string;
  backupPath?: string;
  restoredFromPath?: string;
  code?: string;
  expectedVersion?: number;
  actualVersion?: unknown;
}
export interface PreferencesMergeContext {
  readonly loadError: PreferencesLoadError | null;
  migrationTimestamp(): string;
}
export interface PreferencesCodec<T extends object> {
  readonly defaults: T;
  normalize(payload: Record<string, unknown>, view: PreferencesReadView): T;
  project(value: T): T;
  inspect(payload: Record<string, unknown>): string | null;
  merge(existing: T, patch: Partial<T>, context: PreferencesMergeContext): T;
}
