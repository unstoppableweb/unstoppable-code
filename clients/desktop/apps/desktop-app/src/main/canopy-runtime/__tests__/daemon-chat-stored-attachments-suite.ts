import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  transcriptPageForWindow,
  type StoredAttachmentsRead,
} from '../daemon-chat-stored-attachments';
import {
  dataRootWith,
  projectFiles,
  startDaemonChatHost,
} from './daemon-chat-host-fixture';

const AT = '2026-12-22T00:00:00.000Z';
const SCOPE = {
  projectId: 'ws-attached-files',
  worktreeId: '44444444-4444-4444-8444-444444444444',
};
const OWN_WINDOW = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const],
};
const PAIRED_WINDOW = {
  ...OWN_WINDOW,
  principalId: 'remote-device:phone-3',
  clientInstanceId: 'remote-bridge:3',
};
const sent = (id: string, attachmentPaths?: string[]): object => ({
  id,
  role: 'user',
  timestamp: 1,
  blocks: [{ type: 'text', text: id }],
  ...(attachmentPaths && { attachmentPaths }),
});

export function registerDaemonChatStoredAttachmentsSuite(): void {
  describe("a saved message's files from core-daemon (CAN-9908 row 190)", () => {
    it("shows a message's files in this computer's window only, and never finds one by its name", async () => {
      const dataRoot = await dataRootWith(
        projectFiles(SCOPE.projectId, SCOPE.worktreeId),
      );
      const daemon = await startDaemonChatHost(dataRoot);
      const dataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = dataRoot;
      try {
        const folder = join(
          dataRoot,
          'workspaces',
          SCOPE.projectId,
          'attachments',
          'wt-main',
        );
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'photo-1.png'), 'photo');
        const chats = {
          mine: [
            sent('good', [join(folder, 'photo-1.png')]),
            sent('odd', ['/elsewhere/photo-1.png']),
          ],
          other: [sent('theirs', [join(folder, 'secret.png')])],
        };
        for (const [id, stored] of Object.entries(chats))
          await daemon.repository.transact(
            SCOPE,
            [
              {
                type: 'tab.created',
                tab: {
                  id,
                  title: id,
                  createdAt: AT,
                  messages: stored,
                } as never,
              },
            ],
            { source: 'automation', mutationId: `save-${id}` },
          );
        const tag = { dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL };
        const files: StoredAttachmentsRead = (params) =>
          daemon.call(
            'core.chat.storedAttachments.get',
            params,
            tag,
          ) as ReturnType<StoredAttachmentsRead>;
        const target = { ...SCOPE, chatId: 'mine' };
        const messages = ['good', 'odd', 'theirs'].map((id) =>
          sent(id),
        ) as PersistedChatTab['messages'];
        const shown = await transcriptPageForWindow(
          OWN_WINDOW,
          target,
          { messages },
          files,
        );
        expect(shown.messages.map((each) => each.attachmentPaths)).toEqual([
          [join(folder, 'photo-1.png')],
          ['photo-1.png'],
          undefined,
        ]);
        const page = { messages };
        const asked = jest.fn(files);
        await expect(
          transcriptPageForWindow(PAIRED_WINDOW, target, page, asked),
        ).resolves.toBe(page);
        expect(asked).not.toHaveBeenCalled();
        const params = {
          scope: {
            workspaceId: SCOPE.projectId,
            worktreeId: SCOPE.worktreeId,
            chatId: 'mine',
          },
          messageIds: ['good', 'odd', 'theirs'],
        };
        const answer = await files(params);
        expect(answer.unknownMessageIds).toEqual(['theirs']);
        expect(JSON.stringify(answer)).not.toMatch(/[/\\]/);
        await expect(
          daemon.call('core.chat.storedAttachments.get', params),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      } finally {
        if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = dataDir;
        await daemon.stop();
        await rm(dataRoot, { recursive: true, force: true });
      }
    }, 60_000);
  });
}
