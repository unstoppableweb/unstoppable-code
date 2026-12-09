import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { REMOTE_METHODS } from '@canopy/protocol/remote-control';
import type {
  RemoteRequestSummary,
  RemoteRequestSummaryRow,
} from '@canopy/execution-engine/types/observability';
import {
  drainRemoteReadPhases,
  openRemoteReadMeter,
} from '../../lib/remote-read-meter';

/** Rows kept per window; lighter ones fold into `other`. */
const ROW_LIMIT = 40;
/** Distinct keys tracked per window before new ones count as `other`. */
const KEY_LIMIT = 200;
const OTHER_KEY = 'other';

const KNOWN_CHANNELS: ReadonlySet<string> = new Set(
  Object.values(IPC_CHANNELS),
);
const KNOWN_METHODS: ReadonlySet<string> = new Set(
  Object.values(REMOTE_METHODS),
);
const CORE_OPERATION = /^(?:core|worker)(?:\.[A-Za-z0-9]{1,48}){1,8}$/;

function recordOf(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function present(args: Record<string, unknown>, field: string): boolean {
  return args[field] !== undefined && args[field] !== null;
}

/** The session snapshot's scope, from the arguments its build reads. */
function snapshotScope(arg: unknown): string {
  if (!recordOf(arg)) return arg === undefined ? 'overview' : 'other';
  if (arg.noticesOnly === true) return 'notices';
  const scope = present(arg, 'standaloneChatLocalId')
    ? 'chat'
    : present(arg, 'worktreeLocalId')
      ? 'worktree'
      : present(arg, 'workspaceLocalId')
        ? 'workspace'
        : 'overview';
  return arg.includeChatSummaries === true ? `${scope}+summaries` : scope;
}

/**
 * A request's row key. A method or IPC channel is kept only when it is a
 * known name; a core operation only when it is well-formed (`core.` or
 * `worker.` plus short alphanumeric segments), so a controller can add at
 * most `KEY_LIMIT` such keys per window and never free text.
 */
export function remoteRequestKey(method: string, params: unknown): string {
  if (!KNOWN_METHODS.has(method)) return OTHER_KEY;
  if (method === REMOTE_METHODS.invoke) {
    const channel = recordOf(params) ? params.channel : undefined;
    if (typeof channel !== 'string' || !KNOWN_CHANNELS.has(channel))
      return 'invoke:other';
    if (channel !== IPC_CHANNELS.desktopSessionSnapshot)
      return `invoke:${channel}`;
    const args = recordOf(params) ? params.args : undefined;
    return `invoke:${channel}#${snapshotScope(Array.isArray(args) ? args[0] : undefined)}`;
  }
  if (method === REMOTE_METHODS.coreCall) {
    const operation = recordOf(params) ? params.operation : undefined;
    return typeof operation === 'string' && CORE_OPERATION.test(operation)
      ? `core:${operation}`
      : 'core:other';
  }
  return method;
}

interface RowTotals {
  calls: number;
  failures: number;
  totalMs: number;
  maxMs: number;
}

/**
 * Times what one live controller asks this computer for. The session reports
 * a window (`remote_request_summary`) with each of its push summary's
 * windows, so this adds no timer of its own; a window with nothing in it
 * records nothing. The last window is kept only when the push summary's last
 * window writes a record too: a write at close schedules the diagnostics
 * flush, and a session must not leave new work behind it unless it already
 * does.
 */
export class RemoteRequestSummaryAccumulator {
  private rows = new Map<string, RowTotals>();
  private inFlight = 0;
  private maxInFlight = 0;
  private windowStartedAt = Date.now();
  /** Held from the session's first request until it closes. */
  private releaseMeter: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly record: (summary: RemoteRequestSummary) => void,
  ) {}

  async time<T>(
    method: string,
    params: unknown,
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.closed) return run();
    // Opened lazily: a session that never asks for anything holds no meter.
    this.releaseMeter ??= openRemoteReadMeter();
    const key = remoteRequestKey(method, params);
    const startedAt = performance.now();
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    let failed = true;
    try {
      const result = await run();
      failed = false;
      return result;
    } finally {
      this.inFlight -= 1;
      this.add(key, performance.now() - startedAt, failed);
    }
  }

  /** Reports the window that just ended, when anything happened in it. */
  flushWindow(): void {
    if (this.closed) return;
    this.report();
  }

  /** The session's last window; see the class comment for when it is kept. */
  close({ keepLastWindow }: { keepLastWindow: boolean }): void {
    if (this.closed) return;
    if (keepLastWindow) this.report();
    this.closed = true;
    this.releaseMeter?.();
    this.releaseMeter = null;
  }

  private report(): void {
    const now = Date.now();
    const windowMs = Math.max(0, now - this.windowStartedAt);
    this.windowStartedAt = now;
    const rows = this.rows;
    const maxInFlight = this.maxInFlight;
    this.rows = new Map();
    this.maxInFlight = this.inFlight;
    const phases = drainRemoteReadPhases();
    if (rows.size === 0 && phases.length === 0) return;
    this.record({
      windowMs,
      maxInFlight,
      requests: summarizeRows(rows),
      phases,
    });
  }

  private add(key: string, ms: number, failed: boolean): void {
    if (this.closed) return;
    const rowKey =
      this.rows.has(key) || this.rows.size < KEY_LIMIT ? key : OTHER_KEY;
    let row = this.rows.get(rowKey);
    if (!row) {
      row = { calls: 0, failures: 0, totalMs: 0, maxMs: 0 };
      this.rows.set(rowKey, row);
    }
    row.calls += 1;
    if (failed) row.failures += 1;
    row.totalMs += ms;
    row.maxMs = Math.max(row.maxMs, ms);
  }
}

function summarizeRows(
  rows: ReadonlyMap<string, RowTotals>,
): RemoteRequestSummaryRow[] {
  const sorted = [...rows]
    .map(([key, totals]) => ({ key, ...totals }))
    .sort((a, b) => b.totalMs - a.totalMs);
  const kept = sorted.slice(0, ROW_LIMIT - 1);
  const folded = sorted.slice(ROW_LIMIT - 1);
  if (folded.length === 1) kept.push(folded[0]);
  else if (folded.length > 1)
    kept.push(
      folded.reduce(
        (other, row) => ({
          key: OTHER_KEY,
          calls: other.calls + row.calls,
          failures: other.failures + row.failures,
          totalMs: other.totalMs + row.totalMs,
          maxMs: Math.max(other.maxMs, row.maxMs),
        }),
        { key: OTHER_KEY, calls: 0, failures: 0, totalMs: 0, maxMs: 0 },
      ),
    );
  return kept.map((row) => ({
    ...row,
    totalMs: Math.round(row.totalMs),
    maxMs: Math.round(row.maxMs),
  }));
}
