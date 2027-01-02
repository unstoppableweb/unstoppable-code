import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  statSync,
  type Stats,
} from 'node:fs';
import { devNull } from 'node:os';
import {
  assertReadable,
  ClaudeSettingsFileRefusedError,
  CLAUDE_SETTINGS_FILE_MAX_BYTES,
  READ_CHUNK_BYTES,
} from '@canopy/core-runtime/node/claude-settings-file';

function isNullDevice(stats: Stats): boolean {
  if (!stats.isCharacterDevice()) return false;
  try {
    const device = statSync(devNull);
    return device.isCharacterDevice() && device.rdev === stats.rdev;
  } catch {
    return false;
  }
}

export function readClaudeStateFileSync(file: string): Buffer {
  return readCheckedFile(file, Infinity);
}

export function readClaudeSettingsFileSync(file: string): Buffer {
  return readCheckedFile(file, CLAUDE_SETTINGS_FILE_MAX_BYTES);
}

function readCheckedFile(file: string, maxBytes: number): Buffer {
  const stats = statSync(file);
  if (isNullDevice(stats)) return Buffer.alloc(0);
  assertReadable(file, stats, maxBytes);
  const descriptor = openSync(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  );
  try {
    assertReadable(file, fstatSync(descriptor), maxBytes);
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(READ_CHUNK_BYTES);
      const read = readSync(descriptor, chunk, 0, chunk.length, null);
      if (read === 0) return Buffer.concat(chunks, length);
      length += read;
      if (length > maxBytes)
        throw new ClaudeSettingsFileRefusedError(file, 'too-large');
      chunks.push(chunk.subarray(0, read));
    }
  } finally {
    closeSync(descriptor);
  }
}
