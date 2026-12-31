import { classifyError } from '@canopy/protocol/app-errors/classification';
import { desktopW5WriteRefusal } from './w5-commit-log-file-store';
import { W5DaemonHandoffError } from './w5-handoff-store';
import { CoworkWorkspaceRecordRefusedError } from './worktree-record-decision-apply';

const COWORK_RECORDS_READ_ONLY =
  'Workspace records are read-only until the app restarts';

export function refuseCoworkProvisionWhileW5Degraded(): void {
  const refusal = desktopW5WriteRefusal();
  if (refusal === undefined) return;
  throw classifyError(
    new CoworkWorkspaceRecordRefusedError(
      'index-unavailable',
      COWORK_RECORDS_READ_ONLY,
      refusal,
    ),
    'external.service_unavailable',
    { source: 'w5.handoff_degraded' },
  );
}

export function isCoworkW5WriteRefusal(error: unknown): boolean {
  return (
    error instanceof CoworkWorkspaceRecordRefusedError &&
    error.reason === 'index-unavailable' &&
    error.cause instanceof W5DaemonHandoffError
  );
}
