export interface PacmanDbTar {
  dirs: string[];
  descs: Map<string, string>;
}

const BLOCK = 512;
const pathPattern = /^([A-Za-z0-9@._+-]+)\/(desc)?$/;
const decoder = new TextDecoder('utf-8', { fatal: true });

function zero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (bytes[i] !== 0) return false;
  return true;
}

function field(
  bytes: Uint8Array,
  start: number,
  length: number,
): string | null {
  let end = start;
  while (end < start + length && bytes[end] !== 0) {
    if (bytes[end] < 32 || bytes[end] > 126) return null;
    end++;
  }
  if (end === start + length || !zero(bytes, end, start + length)) return null;
  return String.fromCharCode(...bytes.subarray(start, end));
}

function octal(
  bytes: Uint8Array,
  start: number,
  length: number,
): number | null {
  const raw = String.fromCharCode(...bytes.subarray(start, start + length));
  if (!/^ *[0-7]+[ \0]*$/.test(raw)) return null;
  const value = Number.parseInt(raw, 8);
  return Number.isSafeInteger(value) ? value : null;
}

/** Strictly read the publisher's POSIX ustar pacman database envelope. */
export function readPacmanDbTar(tar: Uint8Array): PacmanDbTar | null {
  if (tar.length % BLOCK !== 0 || tar.length < 2 * BLOCK) return null;
  const dirs: string[] = [];
  const dirSet = new Set<string>();
  const descs = new Map<string, string>();
  const paths = new Set<string>();
  let offset = 0;
  let ended = false;
  while (offset < tar.length) {
    if (zero(tar, offset, offset + BLOCK)) {
      if (offset + 2 * BLOCK > tar.length || !zero(tar, offset, tar.length))
        return null;
      ended = true;
      break;
    }
    if (
      field(tar, offset + 257, 6) !== 'ustar' ||
      tar[offset + 263] !== 48 ||
      tar[offset + 264] !== 48 ||
      !zero(tar, offset + 345, offset + 500)
    )
      return null;
    const checksumText = String.fromCharCode(
      ...tar.subarray(offset + 148, offset + 154),
    );
    const recorded =
      /^[0-7]{6}$/.test(checksumText) &&
      tar[offset + 154] === 0 &&
      tar[offset + 155] === 32
        ? Number.parseInt(checksumText, 8)
        : null;
    if (recorded === null) return null;
    let checksum = 0;
    for (let i = 0; i < BLOCK; i++)
      checksum += i >= 148 && i < 156 ? 32 : tar[offset + i];
    if (checksum !== recorded) return null;
    const name = field(tar, offset, 100);
    const size = octal(tar, offset + 124, 12);
    if (name === null || size === null || paths.has(name)) return null;
    const match = pathPattern.exec(name);
    if (!match) return null;
    paths.add(name);
    const type = tar[offset + 156];
    if (type === 53) {
      if (match[2] !== undefined || size !== 0 || dirs.length >= 256)
        return null;
      dirSet.add(match[1]);
      dirs.push(match[1]);
    } else if (type === 48) {
      if (match[2] !== 'desc' || size > 64 * 1024 || descs.has(match[1]))
        return null;
    } else return null;
    const dataStart = offset + BLOCK;
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    const next = dataStart + padded;
    if (next > tar.length || !zero(tar, dataStart + size, next)) return null;
    if (type === 48) {
      try {
        descs.set(
          match[1],
          decoder.decode(tar.subarray(dataStart, dataStart + size)),
        );
      } catch {
        return null;
      }
    }
    offset = next;
  }
  if (!ended || dirs.length !== descs.size) return null;
  for (const dir of dirs) if (!descs.has(dir)) return null;
  for (const dir of descs.keys()) if (!dirSet.has(dir)) return null;
  return { dirs, descs };
}
