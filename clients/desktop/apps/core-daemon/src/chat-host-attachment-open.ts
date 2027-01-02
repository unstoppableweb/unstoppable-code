import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import {
  isNetworkOrDevicePath,
  within,
  type AttachmentPreviewOpenFile,
} from '@canopy/core-runtime/node/chat/attachment-preview';

const NO_FOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

export const openAttachmentNoFollow: AttachmentPreviewOpenFile = async (
  path,
  roots,
) => {
  if (isNetworkOrDevicePath(path))
    throw new Error('Network and device paths are not opened.');
  const canonical = await realpath(path);
  if (!roots.paths.some((root) => within(canonical, root)))
    throw new Error('The file is outside its folder.');
  const pathStat = await lstat(canonical);
  if (!pathStat.isFile()) throw new Error('Not a regular file.');
  const fileHandle = await open(
    canonical,
    fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NO_FOLLOW_FLAG,
  );
  try {
    const fileStat = await fileHandle.stat();
    const again = await realpath(canonical);
    if (
      !fileStat.isFile() ||
      fileStat.dev !== pathStat.dev ||
      fileStat.ino !== pathStat.ino ||
      again !== canonical
    )
      throw new Error('The file changed while it was checked.');
    return { absolutePath: canonical, fileHandle, fileStat };
  } catch (error) {
    await fileHandle.close();
    throw error;
  }
};
