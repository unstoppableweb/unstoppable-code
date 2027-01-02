import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import type { FileReadResult } from 'node:fs/promises';
import { access, lstat, open } from 'node:fs/promises';

const MAX_EXECUTABLE_BYTES = 600 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;

export interface ManagedExecutableIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function sameFile(
  a: ManagedExecutableIdentity,
  b: ManagedExecutableIdentity,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export async function verifyManagedExecutable(
  file: string,
  expectedSha256: string,
  signal: AbortSignal,
  label: string,
  expected?: ManagedExecutableIdentity,
): Promise<void> {
  signal.throwIfAborted();
  const failed = (): Error =>
    new Error(
      `${label} runtime verification failed. Reconnect ${label} in Settings.`,
    );
  const info = await lstat(file, { bigint: true });
  if (
    !info.isFile() ||
    info.size > MAX_EXECUTABLE_BYTES ||
    !/^[a-f0-9]{64}$/.test(expectedSha256)
  )
    throw failed();
  if (process.platform !== 'win32') await access(file, constants.X_OK);
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let reading: Promise<FileReadResult<Buffer>> | undefined;
  try {
    const opened: BigIntStats = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      !sameFile(opened, info) ||
      (expected !== undefined && !sameFile(opened, expected))
    )
      throw failed();
    const hash = createHash('sha256');
    const buffers = [
      Buffer.allocUnsafe(READ_CHUNK_BYTES),
      Buffer.allocUnsafe(READ_CHUNK_BYTES),
    ];
    let current = 0;
    let bytes = 0;
    reading = handle.read(buffers[current], 0, READ_CHUNK_BYTES, 0);
    for (;;) {
      const { bytesRead } = await reading;
      signal.throwIfAborted();
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > MAX_EXECUTABLE_BYTES)
        throw new Error(`${label} runtime exceeds its size limit.`);
      const chunk = buffers[current].subarray(0, bytesRead);
      current = 1 - current;
      reading = handle.read(buffers[current], 0, READ_CHUNK_BYTES, bytes);
      hash.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    const named = await lstat(file, { bigint: true });
    if (
      BigInt(bytes) !== opened.size ||
      !sameFile(after, opened) ||
      !named.isFile() ||
      !sameFile(named, opened) ||
      hash.digest('hex') !== expectedSha256
    )
      throw failed();
  } finally {
    await reading?.catch(() => undefined);
    await handle.close();
  }
  signal.throwIfAborted();
}
