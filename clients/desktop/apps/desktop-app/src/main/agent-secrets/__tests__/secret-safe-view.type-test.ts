import { readFile } from 'node:fs/promises';
import {
  IPC_CHANNELS,
  type ActivityFileDiffResponse,
  type ArchivedContainerReadChangeDiffResponse,
  type FileContentResponse,
  type FileDocumentBytesResponse,
} from '@canopy/desktop-shared/types';
import { registerIpcHandler } from '../../ipc/register';
import { getFileDiffUncommitted } from '../../lib/git';
import type { SecretSafe, SecretSafeReply } from '../secret-safe-view';
import { secretSafeView } from '../view-redaction';

declare const rawContent: FileContentResponse;
declare const rawDiff: ActivityFileDiffResponse;
const sides = { oldValue: 'a', newValue: 'b', truncated: false };

const structuralRead = async (
  path: string,
): Promise<{
  kind: 'text';
  content: string;
  filename: string;
  sizeBytes: number;
  truncated: boolean;
  modifiedAtMs: number;
}> => ({
  kind: 'text',
  content: await readFile(path, 'utf8'),
  filename: path,
  sizeBytes: 1,
  truncated: false,
  modifiedAtMs: 0,
});

const screenedContent = async (): Promise<
  SecretSafeReply<FileContentResponse>
> => {
  const { text } = await secretSafeView({
    kind: 'text',
    text: rawContent.content,
    cut: false,
  });
  return { ...rawContent, content: text };
};

registerIpcHandler(IPC_CHANNELS.fileReadContent, screenedContent);
registerIpcHandler(IPC_CHANNELS.fileReadContent, async () => ({
  ok: true as const,
  value: await screenedContent(),
}));
registerIpcHandler(IPC_CHANNELS.fileReadContent, () => ({
  ...rawContent,
  content: '' as const,
}));
registerIpcHandler(IPC_CHANNELS.projectsLoad, () => ({ projects: ['one'] }));

// @ts-expect-error A reply with no named type still holds a raw view.
registerIpcHandler(IPC_CHANNELS.fileReadContent, (_event, path: string) =>
  structuralRead(path),
);

// @ts-expect-error A helper in another file returned a raw view.
registerIpcHandler(IPC_CHANNELS.activityFileDiff, () =>
  getFileDiffUncommitted('/repository', 'file.ts'),
);

registerIpcHandler(
  // @ts-expect-error Only one branch is screened.
  IPC_CHANNELS.fileReadContent,
  async (_event, raw: boolean) => (raw ? rawContent : screenedContent()),
);

type RenamedDiff = ArchivedContainerReadChangeDiffResponse;
registerIpcHandler<[], RenamedDiff>(
  // @ts-expect-error A renamed view type is still a raw view.
  IPC_CHANNELS.archivedContainersReadChangeDiff,
  () => rawDiff,
);

registerIpcHandler<[], FileDocumentBytesResponse>(
  // @ts-expect-error Raw document bytes are a raw view.
  IPC_CHANNELS.fileReadDocumentBytes,
  () => ({ status: 'missing' }),
);

// @ts-expect-error A wrapped raw view is still a raw view.
registerIpcHandler(IPC_CHANNELS.fileReadContent, () => ({
  ok: true as const,
  value: rawContent,
}));

// @ts-expect-error So is a list of raw views.
registerIpcHandler(IPC_CHANNELS.fileReadContent, () => [rawContent]);

export const oneBranchScreened = async (
  binary: boolean,
): Promise<SecretSafeReply<ActivityFileDiffResponse>> => {
  if (!binary) {
    const { oldValue, newValue } = await secretSafeView({
      kind: 'diff',
      paths: [rawDiff.filePath],
      oldValue: rawDiff.oldValue,
      newValue: rawDiff.newValue,
      truncated: false,
    });
    return { ...rawDiff, oldValue, newValue, imagePreview: undefined };
  }
  // @ts-expect-error The other branch returns the raw diff.
  return rawDiff;
};

// @ts-expect-error A diff must say which files it shows.
void secretSafeView({ kind: 'diff', ...sides });

// @ts-expect-error So must a patch.
void secretSafeView({ kind: 'patch', patch: '' });

// @ts-expect-error Plain text is not safe until secretSafeView returns it.
export const forged: SecretSafe<string> = rawContent.content;
