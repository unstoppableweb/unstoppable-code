/** Fixed daemon startup refusal; never inferred from stderr. */
export const CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED = 69;

/**
 * Why the daemon refused its data folder's service history (CAN-10339): its
 * saved scope names another folder, as after a copy or move from another
 * install, or the history can't be read. Closed and path-free. Additive.
 */
export const CANOPY_DATA_FOLDER_EVIDENCE = [
  'scope_mismatch',
  'invalid_evidence',
] as const;
export type CanopyDataFolderEvidence =
  (typeof CANOPY_DATA_FOLDER_EVIDENCE)[number];

// Fixed startup refusals, never inferred from stderr. Distinct from usage
// (64), endpoint repair (69), custody (70) and W5 recovery (80-89).
const DATA_FOLDER_EXIT_CODES: Readonly<
  Record<CanopyDataFolderEvidence, number>
> = {
  scope_mismatch: 71,
  invalid_evidence: 72,
};

export const canopyDaemonDataFolderExitCode = (
  evidence: CanopyDataFolderEvidence,
): number => DATA_FOLDER_EXIT_CODES[evidence];

export function canopyDataFolderEvidenceFromExitCode(
  code: number | null,
): CanopyDataFolderEvidence | undefined {
  return CANOPY_DATA_FOLDER_EVIDENCE.find(
    (evidence) => DATA_FOLDER_EXIT_CODES[evidence] === code,
  );
}
