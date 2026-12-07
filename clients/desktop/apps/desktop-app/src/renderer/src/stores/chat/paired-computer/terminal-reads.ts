/*
 * A paired task's terminals from that computer (CAN-7779), untrusted: each
 * reply becomes a fresh record of its known fields, bounded, or is dropped.
 */

/** The host engine's live shell limit (`DEFAULT_MAX_LIVE_TERMINALS`). */
const LIST_LIMIT = 128;
/** As much output as one read answers. */
export const PAIRED_TERMINAL_READ_MAX_BYTES = 64 * 1024;

/** A terminal id as the host mints it: a plain token, never a path. */
const isPairedTerminalId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

export interface PairedTerminalEntry {
  readonly id: string;
  readonly shellBasename: string;
  readonly createdAt: number;
}

export interface PairedTerminalRead {
  readonly data: Uint8Array;
  readonly nextSeq: number;
  readonly truncatedBefore: boolean;
  readonly exited: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Bytes from any realm: the context bridge and structured clone make them. */
const isBytes = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) &&
  Object.prototype.toString.call(value) === '[object Uint8Array]';

/** One read's reply for `fromSeq`, kept without a copy, or null. */
export function pairedTerminalRead(
  value: unknown,
  fromSeq: number,
): PairedTerminalRead | null {
  if (!isRecord(value)) return null;
  const { data, nextSeq, truncatedBefore, exited } = value;
  if (
    !isBytes(data) ||
    data.byteLength > PAIRED_TERMINAL_READ_MAX_BYTES ||
    typeof nextSeq !== 'number' ||
    !Number.isSafeInteger(nextSeq) ||
    nextSeq < 0 ||
    typeof truncatedBefore !== 'boolean' ||
    typeof exited !== 'boolean' ||
    (!truncatedBefore && nextSeq < fromSeq)
  )
    return null;
  return { data, nextSeq, truncatedBefore, exited };
}

/** One of the task's listed or spawned shells, or null. */
export function pairedTerminalEntry(
  value: unknown,
  scope: { readonly projectId: string; readonly worktreeId: string },
): PairedTerminalEntry | null {
  if (
    !isRecord(value) ||
    !isPairedTerminalId(value.id) ||
    value.projectId !== scope.projectId ||
    value.worktreeId !== scope.worktreeId
  )
    return null;
  const { shellBasename, createdAt } = value;
  if (typeof shellBasename !== 'string' || typeof createdAt !== 'number')
    return null;
  return { id: value.id, shellBasename: shellBasename.slice(0, 64), createdAt };
}

/** A task's shells, or null for holes or a row outside `scope` (CAN-9407). */
export function pairedTerminalList(
  value: unknown,
  scope: { readonly projectId: string; readonly worktreeId: string },
): PairedTerminalEntry[] | null {
  if (
    !Array.isArray(value) ||
    value.length > LIST_LIMIT ||
    Object.keys(value).length !== value.length
  )
    return null;
  const entries = value.map((row: unknown) => pairedTerminalEntry(row, scope));
  return entries.every((entry) => entry !== null)
    ? entries.filter((entry) => entry !== null)
    : null;
}
