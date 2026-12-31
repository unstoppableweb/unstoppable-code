import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { cutPairedTranscriptPage } from '../../remote-control/host/paired-chat-fields';
import {
  CHAT,
  describePairedDevice,
  FOLDER,
  message,
  PAGE,
} from './paired-device-fixture';

export function registerPairedPhoneFileNamesSuite(): void {
  describePairedDevice(
    'the file names a paired phone is sent (CAN-9908 row 190)',
    (device) => {
      const { daemon, invoke, pair } = device;

      it('gives a phone file names only, and no other device any', async () => {
        device.files = [`${FOLDER}/photo-1.png`, `${FOLDER}/notes.pdf`];
        daemon.mockImplementation(() =>
          Promise.resolve({
            ...PAGE,
            messages: [message('message-1', { role: 'user' })],
            totalMessages: 1,
          }),
        );
        const read = (): Promise<unknown> =>
          invoke(IPC_CHANNELS.chatGetTranscriptPage, CHAT);
        await pair('mobile');
        const phone = await read();
        expect(phone).toMatchObject({
          messages: [{ attachmentPaths: ['photo-1.png', 'notes.pdf'] }],
        });
        expect(JSON.stringify(phone)).not.toContain(FOLDER);
        for (const kind of ['desktop', 'browser'] as const) {
          await pair(kind);
          expect(JSON.stringify(await read())).not.toContain('photo-1');
        }
        const cut = cutPairedTranscriptPage({
          ...PAGE,
          messages: [
            message('message-1', {
              attachmentPaths: [...device.files, 'C:\\files\\a.png', 'ok.pdf'],
            }) as never,
          ],
        });
        expect(cut.messages[0]?.attachmentPaths).toEqual(['ok.pdf']);
      });
    },
  );
}
