import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  REMOTE_UPLOAD_MAX_BYTES,
  REMOTE_UPLOAD_TOO_LARGE_MESSAGE,
} from '@canopy/desktop-shared/types';
import { RpcPublicError } from '../transport/rpc-peer';

export async function uploadLocalFiles(
  paths: ReadonlyArray<string>,
  upload: (fileName: string, bytes: Uint8Array) => Promise<string>,
): Promise<string[]> {
  for (const path of paths) {
    if ((await stat(path)).size > REMOTE_UPLOAD_MAX_BYTES) {
      throw new RpcPublicError(REMOTE_UPLOAD_TOO_LARGE_MESSAGE);
    }
  }
  const remotePaths: string[] = [];
  for (const path of paths) {
    remotePaths.push(await upload(basename(path), await readFile(path)));
  }
  return remotePaths;
}
