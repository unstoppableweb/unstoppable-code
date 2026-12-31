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

export const DAEMON_STARTUP_TIMING_PATH = [
  'agent-observability',
  'diagnostics',
  'core-daemon-startup.jsonl',
] as const;
const TRIM_AT_BYTES = 256 * 1024;
const KEEP_LINES = 400;

export type DaemonStartupPhase =
  | 'storage_checked'
  | 'handoff_consumed'
  | 'w5_host_selected'
  | 'authority_identity'
  | 'runtime_directory'
  | 'w5_root_presence'
  | 'native_services'
  | 'vault_ready'
  | 'startup_claim'
  | 'w5_opened'
  | 'graph_composed'
  | 'services_started'
  | 'published'
  | 'preferences_ready'
  | 'annotations_ready'
  | 'socket_peer_loaded'
  | 'serving'
  | 'ready';

export interface DaemonStartupTiming {
  mark(phase: DaemonStartupPhase): void;
  service(name: string, durationMs: number): void;
  open(dataRoot: string): void;
  flush(): Promise<void>;
}

const elapsed = (): number => Math.round(performance.now());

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
      .catch(() => undefined);
  };
  const push = (record: Record<string, unknown>): void => {
    try {
      pending.push(line(record));
      write();
    } catch {}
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
