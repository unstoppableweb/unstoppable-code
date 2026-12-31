import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export const STAND_IN_SIGN_IN_KEY_FILE = 'stand-in-sign-in.key';
const KEY_BYTES = 32;

export interface DaemonStandInKeyOptions {
  readonly secureDataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  readonly onUnavailable?: (reason: string) => void;
}

const codeOf = (error: unknown): string | undefined =>
  isRecord(error) && typeof error.code === 'string' ? error.code : undefined;

export function createDaemonStandInKey({
  secureDataRoot,
  secureFiles,
  onUnavailable,
}: DaemonStandInKeyOptions): () => Promise<Buffer> {
  const path = join(secureDataRoot, STAND_IN_SIGN_IN_KEY_FILE);

  const requirePrivate = async (
    target: string,
    kind: 'file' | 'directory',
    action: 'verify' | 'restrict',
  ): Promise<void> => {
    const { state } = await secureFiles.permissions({
      path: target,
      kind,
      mode: 'owner-only',
      action,
      foreignTrustees: kind === 'directory' ? 'accept' : 'refuse',
    });
    if (state !== 'private') throw new Error(`The ${kind} is not private.`);
  };

  const read = async (): Promise<Buffer> => {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      await requirePrivate(path, 'file', 'verify');
      const { size } = await file.stat();
      if (size !== KEY_BYTES) throw new Error('The key has a wrong length.');
      return await file.readFile();
    } finally {
      await file.close();
    }
  };

  const create = async (): Promise<void> => {
    const temporary = join(
      secureDataRoot,
      `.${STAND_IN_SIGN_IN_KEY_FILE}.${randomUUID()}.tmp`,
    );
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await requirePrivate(temporary, 'file', 'restrict');
        await file.writeFile(randomBytes(KEY_BYTES));
        await file.sync();
      } finally {
        await file.close();
      }
      await secureFiles.rename({
        from: temporary,
        to: path,
        mode: 'no-replace',
      });
    } finally {
      await rm(temporary, { force: true });
    }
    await secureFiles.syncDirectory(secureDataRoot);
  };

  const load = async (): Promise<Buffer> => {
    await mkdir(secureDataRoot, { recursive: true, mode: 0o700 });
    await requirePrivate(secureDataRoot, 'directory', 'verify');
    try {
      return await read();
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
    await create();
    return read();
  };

  let key: Promise<Buffer> | undefined;
  return () =>
    (key ??= load().catch((error: unknown) => {
      key = undefined;
      onUnavailable?.(
        codeOf(error) ?? (error instanceof Error ? error.message : 'unknown'),
      );
      throw error;
    }));
}
