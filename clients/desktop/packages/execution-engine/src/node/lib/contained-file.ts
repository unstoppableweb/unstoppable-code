import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';

function isBelow(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== '' &&
    relative.split(path.sep)[0] !== '..' &&
    !path.isAbsolute(relative)
  );
}

export class FileSizeLimitError extends RangeError {
  constructor(maxBytes: number) {
    super(`The file is over the limit of ${maxBytes} bytes.`);
  }
}

async function readWithin(
  handle: FileHandle,
  maxBytes: number,
): Promise<Buffer> {
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      length,
      bytes.length - length,
      length,
    );
    if (bytesRead === 0) return bytes.subarray(0, length);
    length += bytesRead;
  }
  throw new FileSizeLimitError(maxBytes);
}

export async function readContainedFile(
  root: string,
  file: string,
  maxBytes?: number,
): Promise<Buffer> {
  const refuse = (): never => {
    throw new Error('The file is no longer the one inside its folder.');
  };
  const expected = await lstat(file, { bigint: true });
  if (
    !expected.isFile() ||
    !isBelow(root, file) ||
    (await realpath(file)) !== file
  )
    return refuse();
  const handle = await open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      (await realpath(file)) !== file
    )
      return refuse();
    if (maxBytes === undefined) return await handle.readFile();
    if (opened.size > maxBytes) throw new FileSizeLimitError(maxBytes);
    return await readWithin(handle, maxBytes);
  } finally {
    await handle.close();
  }
}
