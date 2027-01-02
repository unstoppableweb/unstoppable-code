export interface DiscoveryLimits {
  maxSessionFiles: number;
  maxSessionFilesPerProject: number;
  headBytes: number;
  maxDesktopRecords: number;
  maxRegistryEntries: number;
  maxGlobalConfigBytes: number;
  maxDesktopRecordBytes: number;
  maxConcurrentReads: number;
}

export const DEFAULT_DISCOVERY_LIMITS: DiscoveryLimits = {
  maxSessionFiles: 8000,
  maxSessionFilesPerProject: 40,
  headBytes: 16 * 1024,
  maxDesktopRecords: 1500,
  maxRegistryEntries: 5000,
  maxGlobalConfigBytes: 16 * 1024 * 1024,
  maxDesktopRecordBytes: 1024 * 1024,
  maxConcurrentReads: 16,
};
