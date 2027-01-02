export const CANOPY_DAEMON_EXIT_USAGE = 64;

export const CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED = 69;

export const CANOPY_DATA_FOLDER_EVIDENCE = [
  'scope_mismatch',
  'invalid_evidence',
] as const;
export type CanopyDataFolderEvidence =
  (typeof CANOPY_DATA_FOLDER_EVIDENCE)[number];

const DATA_FOLDER_EXIT_CODES: Readonly<
  Record<CanopyDataFolderEvidence, number>
> = {
  scope_mismatch: 71,
  invalid_evidence: 72,
};

export const canopyDaemonDataFolderExitCode = (
  evidence: CanopyDataFolderEvidence,
): number => DATA_FOLDER_EXIT_CODES[evidence];

export const CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED = 73;

export const CANOPY_DAEMON_EXIT_RECORDS_BACKUP_FAILED = 74;

export const CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT = 75;

export const CANOPY_DAEMON_EXIT_BUILD_STORAGE_REFUSED = 76;

export const CANOPY_DAEMON_EXIT_LOCAL_IDENTITY_ERROR = 77;

export const CANOPY_DAEMON_REFUSAL_EXIT_CODES: readonly number[] =
  Object.freeze([
    CANOPY_DAEMON_EXIT_USAGE,
    CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED,
    CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED,
    CANOPY_DAEMON_EXIT_RECORDS_BACKUP_FAILED,
    ...CANOPY_DATA_FOLDER_EVIDENCE.map(canopyDaemonDataFolderExitCode),
  ]);

export function canopyDataFolderEvidenceFromExitCode(
  code: number | null,
): CanopyDataFolderEvidence | undefined {
  return CANOPY_DATA_FOLDER_EVIDENCE.find(
    (evidence) => DATA_FOLDER_EXIT_CODES[evidence] === code,
  );
}
