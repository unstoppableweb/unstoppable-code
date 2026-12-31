import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingFile } from '@canopy/core-runtime/node/chat/history-archive-open';
import { isWindowsDeviceName } from '@canopy/core-runtime/node/identifiers';
import {
  ChatHistoryZipMemberSchema,
  type ChatHistoryZipParams,
  type ChatHistoryZipResult,
} from '@canopy/protocol/canopy-core';
import { isSealedChatScope } from './chat-host-ports';
import { assertNoSymlinkChain } from './chat-host-reads';

const CHUNK_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

function permitted(name: string): boolean {
  return (
    ChatHistoryZipMemberSchema.safeParse(name).success &&
    !name.endsWith('.') &&
    !isWindowsDeviceName(name) &&
    name.toLowerCase() !== 'visual-staging'
  );
}

function revision(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return createHash('sha256')
    .update(
      [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/'),
    )
    .digest('hex');
}

export async function readHistoryZipPage(
  dataRoot: string,
  { scope, chatId, source, members, cursor }: ChatHistoryZipParams,
): Promise<ChatHistoryZipResult> {
  const archive = ['workspaces', scope.workspaceId, 'chat-history', chatId];
  const slots = {
    metadata: ['meta.json'],
    summary: ['summary.md'],
    conversation: ['conversation.json'],
    manifest: ['chat-storage-manifests', chatId + '.json'],
    storage: ['chat-storage-v2', chatId],
  };
  if (
    isWindowsDeviceName(chatId) ||
    !members.every(permitted) ||
    (members.length && source !== 'storage') ||
    ((source === 'storage' || source === 'manifest') &&
      isSealedChatScope(join(dataRoot, ...archive), chatId))
  )
    return { kind: 'skip', reason: 'policy-excluded' };
  const parts = [...archive, ...slots[source], ...members];
  if ((await lstat(dataRoot)).isSymbolicLink())
    return { kind: 'skip', reason: 'symlink' };
  const root = await realpath(dataRoot);
  if (
    !(await assertNoSymlinkChain(
      dataRoot,
      parts.slice(0, -1),
      'directory',
      root,
    ))
  )
    return { kind: 'skip', reason: 'missing' };
  const path = join(dataRoot, ...parts);
  const info = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (isMissingFile(error)) return null;
    throw error;
  });
  if (!info) return { kind: 'skip', reason: 'missing' };
  if (info.isSymbolicLink()) return { kind: 'skip', reason: 'symlink' };
  if (info.isDirectory() && source === 'storage' && cursor?.kind !== 'bytes') {
    if (
      members.length >= 32 ||
      !(await assertNoSymlinkChain(dataRoot, parts, 'directory', root))
    )
      return { kind: 'skip', reason: 'inaccessible' };
    const entries = (await readdir(path))
      .filter(
        (name) => permitted(name) && (!cursor?.after || name > cursor.after),
      )
      .sort();
    return {
      kind: 'directory',
      entries: entries.slice(0, 64),
      ...(entries.length > 64 && { next: entries[63] }),
    };
  }
  if (
    (source === 'storage' && !members.length) ||
    !info.isFile() ||
    info.nlink !== 1n ||
    cursor?.kind === 'entries' ||
    !(await assertNoSymlinkChain(dataRoot, parts, 'file', root))
  )
    return { kind: 'skip', reason: 'inaccessible' };
  const size = Number(info.size);
  if (size > MAX_FILE_BYTES) return { kind: 'skip', reason: 'too-large' };
  const token = revision(info);
  if (!cursor) return { kind: 'file', size, revision: token };
  const { offset } = cursor;
  if (
    cursor.revision !== token ||
    offset > size ||
    (offset === size && size !== 0)
  )
    return { kind: 'skip', reason: 'inaccessible' };
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (revision(await file.stat({ bigint: true })) !== token)
      return { kind: 'skip', reason: 'inaccessible' };
    const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (
      bytesRead !== buffer.length ||
      revision(await file.stat({ bigint: true })) !== token
    )
      return { kind: 'skip', reason: 'inaccessible' };
    return {
      kind: 'bytes',
      data: buffer.toString('base64'),
    };
  } finally {
    await file.close();
  }
}
