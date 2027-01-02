import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const ELF_MACHINES: Readonly<Record<string, number>> = {
  x64: 62,
  arm64: 183,
};

export async function isElfForArch(
  file: string,
  arch: string,
): Promise<boolean> {
  const machine = ELF_MACHINES[arch];
  if (machine === undefined) return false;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    return (
      bytesRead === 20 &&
      header.readUInt32BE(0) === 0x7f454c46 &&
      header[4] === 2 &&
      header[5] === 1 &&
      header.readUInt16LE(18) === machine
    );
  } finally {
    await handle.close();
  }
}
