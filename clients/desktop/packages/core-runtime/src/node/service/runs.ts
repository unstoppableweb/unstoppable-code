export interface ServiceRunRow {
  readonly executionId: string;
  readonly name: string;
  readonly status: 'pending' | 'running' | 'paused';
  readonly startedAt: string;
}

const CONTROL_CHARACTERS = /\p{Cc}/gu;

export function printableRunName(name: string): string {
  return name.replace(CONTROL_CHARACTERS, '?');
}

export const SERVICE_RUN_LIST_STATUSES = [
  'pending',
  'running',
  'paused',
] as const satisfies readonly ServiceRunRow['status'][];

export function serviceRunRow(execution: {
  readonly executionId: string;
  readonly name: string;
  readonly status: string;
  readonly startedAt: string;
}): ServiceRunRow | null {
  const status = SERVICE_RUN_LIST_STATUSES.find(
    (known) => known === execution.status,
  );
  return status === undefined
    ? null
    : {
        executionId: execution.executionId,
        name: printableRunName(execution.name),
        status,
        startedAt: execution.startedAt,
      };
}

export interface ServiceRunOwner {
  readonly pid: number | undefined;
  readonly gone: boolean;
}

export interface ServiceRun extends ServiceRunRow {
  readonly ownerPid: number | undefined;
  readonly kind: 'live' | 'stale' | 'paused';
}

export type ServiceRuns =
  | {
      readonly kind: 'read';
      readonly runs: readonly ServiceRun[];
      readonly more: boolean;
    }
  | {
      readonly kind: 'unread';
      readonly reason: 'not_service' | 'unreadable' | 'changed';
    };

export async function classifyServiceRuns(
  rows: readonly ServiceRunRow[],
  readOwner: (row: ServiceRunRow) => Promise<ServiceRunOwner | null>,
): Promise<ServiceRun[]> {
  const runs: ServiceRun[] = [];
  for (const row of rows) {
    if (row.status === 'paused') {
      runs.push({ ...row, ownerPid: undefined, kind: 'paused' });
      continue;
    }
    const owner = await readOwner(row).catch(() => null);
    runs.push({
      ...row,
      ownerPid: owner?.pid,
      kind: owner?.gone === true ? 'stale' : 'live',
    });
  }
  return runs;
}

export function runsOfKind(
  runs: ServiceRuns,
  kind: ServiceRun['kind'],
): readonly ServiceRun[] {
  return runs.kind === 'read'
    ? runs.runs.filter((run) => run.kind === kind)
    : [];
}
