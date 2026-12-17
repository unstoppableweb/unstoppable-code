import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  assertDaemonStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';

/*
 * CAN-9855: how long each step of a daemon start took, from process start to
 * the endpoint published to the control plane serving, so a slow start shows
 * which step was slow. Each step appends one JSON line as it finishes, so a
 * start that is stopped part way still leaves the steps it finished. The
 * feedback bundle copies the diagnostics directory, scrubbed per record.
 */

/** Under `<data>`; the diagnostics directory the feedback bundle collects. */
export const DAEMON_STARTUP_TIMING_PATH = [
  'agent-observability',
  'diagnostics',
  'core-daemon-startup.jsonl',
] as const;
/** Past this size, the next start keeps only the newest lines. */
const TRIM_AT_BYTES = 256 * 1024;
const KEEP_LINES = 400;

export type DaemonStartupPhase =
  /** Arguments parsed and the data root admitted. */
  | 'storage_checked'
  /** The launcher's stdin handoff (claim, owner secret) read. */
  | 'handoff_consumed'
  | 'w5_host_selected'
  | 'authority_identity'
  | 'runtime_directory'
  | 'w5_root_presence'
  | 'native_services'
  | 'vault_ready'
  | 'startup_claim'
  /** The W5 commit log opened and recovered (WAL replay, recovery, locks). */
  | 'w5_opened'
  | 'graph_composed'
  /** Every service start hook ran; see the `service` records. */
  | 'services_started'
  /** `runtime/core.json` and its token written: clients can find the endpoint. */
  | 'published'
  | 'preferences_ready'
  | 'annotations_ready'
  | 'socket_peer_loaded'
  /** The control plane accepts connections: a handshake can be answered. */
  | 'serving'
  /** Every post-serve step finished. */
  | 'ready';

export interface DaemonStartupTiming {
  /** Records that `phase` finished now. Never throws. */
  mark(phase: DaemonStartupPhase): void;
  /** Records one service start hook's duration. Never throws. */
  service(name: string, durationMs: number): void;
  /**
   * Starts writing under the canonical `dataRoot` once this daemon holds it;
   * records from before are written first. Later calls are ignored.
   */
  open(dataRoot: string): void;
  /** Settles once every record so far was written or dropped. */
  flush(): Promise<void>;
}

const elapsed = (): number => Math.round(performance.now());

/** `now` is milliseconds since process start; tests replace it. */
export function createDaemonStartupTiming(
  input: {
    readonly pid?: number;
    readonly buildVersion?: string;
    readonly platform?: NodeJS.Platform;
    readonly now?: () => number;
  } = {},
): DaemonStartupTiming {
  const now = input.now ?? elapsed;
  const run = randomUUID();
  const pending: string[] = [];
  let previous = 0;
  let filePath: string | undefined;
  let writes: Promise<void> = Promise.resolve();
  const line = (record: Record<string, unknown>): string =>
    JSON.stringify({
      v: 1,
      run,
      at: new Date().toISOString(),
      ...record,
    });
  const write = (): void => {
    const target = filePath;
    if (!target || pending.length === 0) return;
    const lines = pending.splice(0).join('\n') + '\n';
    writes = writes
      .then(() => appendFile(target, lines, { mode: 0o600 }))
      // Timing is advisory: a failed write never fails or slows a start.
      .catch(() => undefined);
  };
  const push = (record: Record<string, unknown>): void => {
    try {
      pending.push(line(record));
      write();
    } catch {
      // Advisory, as above.
    }
  };
  push({
    kind: 'start',
    pid: input.pid ?? process.pid,
    platform: input.platform ?? process.platform,
    ...(input.buildVersion && { buildVersion: input.buildVersion }),
  });
  return {
    mark(phase): void {
      const at = now();
      push({
        kind: 'phase',
        phase,
        sinceStartMs: at,
        sincePreviousMs: at - previous,
      });
      previous = at;
    },
    service(name, durationMs): void {
      push({
        kind: 'service',
        service: name,
        durationMs: Math.round(durationMs),
        sinceStartMs: now(),
      });
    },
    open(dataRoot): void {
      if (filePath) return;
      try {
        assertDaemonStorageWriteAllowed(
          'daemon_startup_timing',
          STORAGE_OWNERSHIP,
        );
      } catch {
        return;
      }
      const target = join(dataRoot, ...DAEMON_STARTUP_TIMING_PATH);
      writes = trim(target).catch(() => undefined);
      filePath = target;
      write();
    },
    flush: () => writes,
  };
}

/** Keeps the newest lines of an oversized log, replacing it by rename. */
async function trim(target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const size = await stat(target).then(
    (info) => info.size,
    () => 0,
  );
  if (size <= TRIM_AT_BYTES) return;
  const lines = (await readFile(target, 'utf8')).split('\n').filter(Boolean);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, lines.slice(-KEEP_LINES).join('\n') + '\n', {
    mode: 0o600,
  });
  await rename(temporary, target);
}
