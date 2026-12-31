import type { WorkflowLibraryRow } from '@canopy/ui-app/workflows';

export type BulkEnableResult = { readonly ok: true } | BulkEnableError;

type BulkEnableError =
  | { readonly ok: false; readonly hint: string }
  | { readonly ok: false; readonly error: string };

export interface BulkEnableTarget {
  readonly key: string;
  readonly name: string;
  readonly setEnabled: (enabled: boolean) => Promise<BulkEnableResult>;
}

export interface BulkEnableFailure {
  readonly key: string;
  readonly name: string;
  readonly hint?: string;
  readonly error?: string;
}

export interface BulkEnableOutcome {
  readonly succeeded: readonly string[];
  readonly failed: readonly BulkEnableFailure[];
}

export async function runBulkEnable(
  targets: readonly BulkEnableTarget[],
  enabled: boolean,
  onBusy: (key: string, busy: boolean) => void,
): Promise<BulkEnableOutcome> {
  const succeeded: string[] = [];
  const failed: BulkEnableFailure[] = [];
  for (const target of targets) {
    onBusy(target.key, true);
    try {
      const result = await target.setEnabled(enabled);
      if (result.ok) succeeded.push(target.key);
      else
        failed.push({
          key: target.key,
          name: target.name,
          ...('hint' in result
            ? { hint: result.hint }
            : { error: result.error }),
        });
    } finally {
      onBusy(target.key, false);
    }
  }
  return { succeeded, failed };
}

interface QueuedBulkEnable {
  readonly targets: readonly BulkEnableTarget[];
  readonly enabled: boolean;
  readonly onBusy: (key: string, busy: boolean) => void;
  readonly resolve: (outcome: BulkEnableOutcome) => void;
  readonly reject: (reason: unknown) => void;
}

const bulkQueue: QueuedBulkEnable[] = [];
let bulkRunning = false;

async function drainBulkQueue(): Promise<void> {
  bulkRunning = true;
  try {
    for (let job = bulkQueue.shift(); job; job = bulkQueue.shift()) {
      await runBulkEnable(job.targets, job.enabled, job.onBusy).then(
        job.resolve,
        job.reject,
      );
    }
  } finally {
    bulkRunning = false;
  }
}

export function enqueueBulkEnable(
  targets: readonly BulkEnableTarget[],
  enabled: boolean,
  onBusy: (key: string, busy: boolean) => void,
): Promise<BulkEnableOutcome> {
  return new Promise((resolve, reject) => {
    bulkQueue.push({ targets, enabled, onBusy, resolve, reject });
    if (!bulkRunning) void drainBulkQueue();
  });
}

export interface RowSwitch {
  readonly row: WorkflowLibraryRow;
  readonly ownSwitch: boolean;
  readonly bulkSelectable: boolean;
  readonly write: (enabled: boolean) => Promise<BulkEnableResult>;
}

export interface LiveLibraryBulk {
  readonly setSelectedEnabled: (
    rows: readonly WorkflowLibraryRow[],
    enabled: boolean,
  ) => Promise<void>;
  readonly setRowEnabled: (
    row: WorkflowLibraryRow,
    enabled: boolean,
  ) => Promise<void>;
  readonly switchOf: (key: string) => RowSwitch | undefined;
  readonly reselect: (keys: readonly string[]) => void;
}

let liveLibraryBulk: LiveLibraryBulk | undefined;

export function liveLibrary(): LiveLibraryBulk | undefined {
  return liveLibraryBulk;
}

export function registerLiveLibrary(library: LiveLibraryBulk): () => void {
  liveLibraryBulk = library;
  return (): void => {
    if (liveLibraryBulk === library) liveLibraryBulk = undefined;
  };
}

export const OPEN_LIBRARY = 'Open the Workflows Library, then try again.';

export function switchTarget(
  row: WorkflowLibraryRow,
  bulk: boolean,
): BulkEnableTarget {
  return {
    key: row.key,
    name: row.name,
    setEnabled: (enabled): Promise<BulkEnableResult> => {
      const library = liveLibraryBulk;
      if (library === undefined)
        return Promise.resolve({ ok: false, hint: OPEN_LIBRARY });
      const current = library.switchOf(row.key);
      if (current === undefined)
        return Promise.resolve({
          ok: false,
          hint: "Couldn't find it here. Open its project, then try again.",
        });
      if (!current.ownSwitch || (bulk && !current.bulkSelectable))
        return Promise.resolve({
          ok: false,
          hint: "It can't be switched from here now. Open it to switch it.",
        });
      return current.write(enabled);
    },
  };
}

export function cloudScheduleUnselectableReason(stub: {
  readonly scheduleId?: string;
}): string {
  return stub.scheduleId === undefined
    ? 'Moving to the cloud. Switch it once the move finishes.'
    : 'Runs in the cloud. Use its own switch.';
}
