const LIST_LIMIT = 128;
export const PAIRED_TERMINAL_READ_MAX_BYTES = 64 * 1024;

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

const isBytes = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) &&
  Object.prototype.toString.call(value) === '[object Uint8Array]';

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
