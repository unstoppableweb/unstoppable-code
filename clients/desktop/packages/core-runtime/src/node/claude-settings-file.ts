import { constants, type Stats } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { basename, dirname } from 'node:path';

export const CLAUDE_SETTINGS_FILE_MAX_BYTES = 8 * 1024 * 1024;

export const READ_CHUNK_BYTES = 64 * 1024;

export class ClaudeSettingsFileRefusedError extends Error {
  override readonly name = 'ClaudeSettingsFileRefusedError';

  constructor(
    file: string,
    readonly reason: 'not-regular' | 'too-large',
  ) {
    super(
      `Couldn't use ${basename(dirname(file))}/${basename(file)}: ${
        reason === 'not-regular'
          ? "it isn't a regular file."
          : "it's larger than 8 MB."
      }`,
    );
  }
}

export function assertReadable(
  file: string,
  stats: Stats,
  maxBytes = CLAUDE_SETTINGS_FILE_MAX_BYTES,
): void {
  if (stats.isDirectory())
    throw Object.assign(new Error('EISDIR: illegal operation on a directory'), {
      code: 'EISDIR',
    });
  if (!stats.isFile())
    throw new ClaudeSettingsFileRefusedError(file, 'not-regular');
  if (stats.size > maxBytes)
    throw new ClaudeSettingsFileRefusedError(file, 'too-large');
}

async function isNullDevice(stats: Stats): Promise<boolean> {
  if (!stats.isCharacterDevice()) return false;
  const device = await stat(devNull).catch(() => undefined);
  return device?.isCharacterDevice() === true && device.rdev === stats.rdev;
}

export function readClaudeSettingsFile(file: string): Promise<Buffer> {
  return readCheckedFile(file, CLAUDE_SETTINGS_FILE_MAX_BYTES);
}

export function readClaudePluginFile(file: string): Promise<Buffer> {
  return readCheckedFile(file, Infinity);
}

async function readCheckedFile(
  file: string,
  maxBytes: number,
): Promise<Buffer> {
  const stats = await stat(file);
  if (await isNullDevice(stats)) return Buffer.alloc(0);
  assertReadable(file, stats, maxBytes);
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  );
  try {
    assertReadable(file, await handle.stat(), maxBytes);
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return Buffer.concat(chunks, length);
      length += bytesRead;
      if (length > maxBytes)
        throw new ClaudeSettingsFileRefusedError(file, 'too-large');
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

export async function assertClaudeSettingsFiles(
  files: readonly string[],
): Promise<void> {
  await Promise.all(
    Array.from(new Set(files), async (file) => {
      const stats = await stat(file).catch(() => undefined);
      if (!stats || stats.isDirectory() || (await isNullDevice(stats))) return;
      assertReadable(file, stats);
    }),
  );
}
