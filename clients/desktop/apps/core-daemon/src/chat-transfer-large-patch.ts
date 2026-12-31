import { constants, inflateSync } from 'node:zlib';
import {
  GitRepositoryWriteError,
  SESSION_LARGE_PATCH_MAX_BYTES,
  type GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';

const MAX_CONTENT_BYTES = 64 * 1024 * 1024;
const BINARY_HUNK = /\n(literal|delta) (\d+)\n((?:[^\n]+\n){0,64})/g;
const MAX_DELTA_HEAD_BYTES = 8 * 1024 * 1024;
const MAX_DELTA_SIZES_BYTES = 20;
const BASE85 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';

function decodeRow(row: string): Buffer {
  const code = row.charCodeAt(0);
  const bytes = Buffer.alloc(((row.length - 1) / 5) * 4);
  for (let from = 1, to = 0; from < row.length; from += 5, to += 4) {
    let value = 0;
    for (const char of row.slice(from, from + 5))
      value = value * 85 + BASE85.indexOf(char);
    bytes.writeUInt32BE(value >>> 0, to);
  }
  return bytes.subarray(0, code <= 90 ? code - 64 : code - 70);
}

function deltaResultSize(rows: string): number {
  try {
    const head = inflateSync(
      Buffer.concat(rows.trimEnd().split('\n').map(decodeRow)),
      {
        finishFlush: constants.Z_SYNC_FLUSH,
        maxOutputLength: MAX_DELTA_HEAD_BYTES,
      },
    );
    let at = 0;
    const readSize = (): number => {
      let size = 0;
      for (let scale = 1; at < MAX_DELTA_SIZES_BYTES; scale *= 128) {
        const byte = head[at++];
        if (byte === undefined) break;
        size += (byte & 127) * scale;
        if (byte < 128) return size;
      }
      return Infinity;
    };
    readSize();
    return readSize();
  } catch {
    return Infinity;
  }
}

export function fitsLargePatch(text: string): boolean {
  if (
    text.length > SESSION_LARGE_PATCH_MAX_BYTES ||
    Buffer.byteLength(text) > SESSION_LARGE_PATCH_MAX_BYTES
  )
    return false;
  for (const [, method, size, rows = ''] of text.matchAll(BINARY_HUNK))
    if (
      Number(size) > MAX_CONTENT_BYTES ||
      (method === 'delta' && deltaResultSize(rows) > MAX_CONTENT_BYTES)
    )
      return false;
  return true;
}

export interface LargePatchTime {
  leftMs: number;
}
export const largePatchTime = (): LargePatchTime => ({ leftMs: 120_000 });

export async function applyLargePatch(
  git: GitRepositoryWritePort,
  cwd: string,
  patch: string,
  time: LargePatchTime,
): Promise<'applied' | 'failed' | 'stopped'> {
  if (time.leftMs <= 0) return 'failed';
  const started = performance.now();
  let step: 'check' | 'apply' = 'check';
  try {
    const checked = await git.run(
      { kind: 'session-large-patch', patch, step },
      cwd,
    );
    if (checked.exitCode !== 0) return 'failed';
    step = 'apply';
    const applied = await git.run(
      { kind: 'session-large-patch', patch, step },
      cwd,
    );
    return applied.exitCode === 0 ? 'applied' : 'failed';
  } catch (error) {
    if (
      !(error instanceof GitRepositoryWriteError) ||
      (error.code !== 'timeout' && error.code !== 'exit_status')
    )
      throw error;
    return step === 'check' ? 'failed' : 'stopped';
  } finally {
    time.leftMs -= performance.now() - started;
  }
}
