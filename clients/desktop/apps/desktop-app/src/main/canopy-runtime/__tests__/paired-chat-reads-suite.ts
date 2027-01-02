import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  type ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import * as viewRedaction from '../../agent-secrets/view-redaction';
import { DelegationChildNormalizer } from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';
import { projectCodexThreadItem } from '@canopy/execution-engine/node/codex-runtime';
import * as codexRuntimeService from '../../codex/runtime-service';
import {
  cutPairedChatEvent,
  cutProviderEventFor,
} from '../../remote-control/host/paired-chat-fields';
import { readQueueFor } from '../../remote-control/host/paired-chat-queue';
import * as archiveRoute from '../daemon-chat-archive-route';
import {
  AT,
  CHAT,
  describePairedDevice,
  FOLDER,
  message,
  PAGE,
  SCOPE,
  WORKFLOW,
  type Fields,
} from './paired-device-fixture';

const SHA = 'a'.repeat(64);
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const RUN = { delegationId: 'del-1', runGeneration: 1 };
const STAND_IN = expect.stringMatching(/^ps-[0-9a-f]{27}$/) as unknown;
const delegate = (chatId: string): Fields => ({
  target: { kind: 'delegation', chatId, ...RUN },
});
const artifact = { artifactId: `sha256-v1-${SHA}`, sha256: SHA };
const DELEGATE_REFUSED = { ok: false, reason: 'unavailable' };

interface Read {
  readonly name: string;
  readonly channel: string;
  readonly operation: string;
  readonly extra?: (chatId: string) => Fields;
  readonly answer?: unknown;
  readonly served?: unknown;
  readonly refused?: unknown;
  readonly wholeTask?: true;
  readonly liveOnly?: true;
  readonly others?: readonly DeviceKind[];
}
const shownTabs = { tabs: [expect.objectContaining({ id: 'chat-1' })] };
const READS: readonly Read[] = [
  {
    name: 'the chat state of a task',
    channel: IPC_CHANNELS.chatGetState,
    operation: 'core.chat.snapshot.get',
    served: { tabsFile: shownTabs },
    wholeTask: true,
    others: ['mobile', 'browser'],
  },
  {
    name: 'the chat tabs of a task',
    channel: IPC_CHANNELS.chatLoadTabs,
    operation: 'core.chat.snapshot.get',
    served: shownTabs,
    wholeTask: true,
  },
  {
    name: 'a transcript page',
    channel: IPC_CHANNELS.chatGetTranscriptPage,
    operation: 'core.chat.transcript.page',
    answer: PAGE,
    others: ['mobile', 'browser', 'hosted'],
  },
  {
    name: 'a transcript search',
    channel: IPC_CHANNELS.chatSearchTranscript,
    operation: 'core.chat.transcript.search',
    extra: () => ({ query: 'latency', requestId: 'search-1' }),
    answer: { matches: [], totalCount: 0 },
  },
  {
    name: 'stored tool output',
    channel: IPC_CHANNELS.chatReadToolOutput,
    operation: 'core.chat.toolOutput.read',
    extra: () => ({
      messageId: 'message-1',
      toolUseId: 'tool-1',
      requestId: 'read-1',
      reference: {
        ...artifact,
        version: 1,
        byteLength: 100_000,
        encoding: 'utf-8',
        mediaType: 'text/plain',
      },
      offset: 0,
      limit: 4096,
    }),
    answer: { text: 'page', byteLength: 100_000, nextOffset: 4 },
    others: ['mobile'],
  },
  {
    name: 'a saved visual',
    channel: IPC_CHANNELS.chatReadVisual,
    operation: 'core.chat.visual.read',
    extra: () => ({
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: {
        ...artifact,
        version: 1,
        visualId: 'vis_0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b',
        byteLength: 4096,
        mediaType: 'text/html',
        title: 'Latency by region',
        maxHeight: 480,
      },
      offset: 0,
      limit: 4096,
    }),
    answer: {
      data: 'PGgxPg==',
      offset: 0,
      length: 4,
      byteLength: 4096,
      sha256: SHA,
    },
    others: ['mobile', 'browser'],
  },
  {
    name: 'a saved image',
    channel: IPC_CHANNELS.chatReadImageBlock,
    operation: 'core.chat.transcript.blocks.page',
    extra: () => ({ messageId: 'message-1', blockOrdinal: 0 }),
    answer: {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [{ type: 'image', alt: '', generatedImageParts: ['inside.png'] }],
      blockCount: 1,
      transcriptRevision: 3,
    },
    served: { dataUrl: `data:image/png;base64,${PNG}` },
    refused: null,
    liveOnly: true,
    others: ['mobile'],
  },
  {
    name: 'an image saved inside the chat',
    channel: IPC_CHANNELS.chatReadImageBlock,
    operation: 'core.chat.transcript.blocks.page',
    extra: () => ({ messageId: 'message-1', blockOrdinal: 0 }),
    answer: {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [
        {
          type: 'image',
          alt: '',
          path: '',
          dataUrl: `data:image/png;base64,${PNG}`,
        },
      ],
      blockCount: 1,
      transcriptRevision: 3,
    },
    served: { dataUrl: `data:image/png;base64,${PNG}` },
    refused: null,
    liveOnly: true,
    others: ['mobile'],
  },
  {
    name: "a delegate's page",
    channel: IPC_CHANNELS.chatReadDelegationPage,
    operation: 'core.chat.transcript.page',
    extra: delegate,
    answer: PAGE,
    served: { ok: true, value: PAGE },
    refused: DELEGATE_REFUSED,
    liveOnly: true,
    others: ['browser'],
  },
  {
    name: "a delegate's logged transcript",
    channel: IPC_CHANNELS.managedDelegationTranscript,
    operation: 'core.managedDelegation.transcript.get',
    extra: () => RUN,
    answer: { ok: true, items: [], hostPath: '/Users/host' },
    served: { ok: true, items: [] },
    refused: expect.objectContaining({ ok: false }),
    liveOnly: true,
  },
  {
    name: "a chat's delegates",
    channel: IPC_CHANNELS.managedDelegationTree,
    operation: 'core.managedDelegation.tree.get',
    answer: {
      ok: true,
      entries: [
        {
          description: 'Check',
          prompt: 'Run them',
          executionMode: 'background',
          runGeneration: 1,
          sequence: 1,
          createdAt: 1,
          runStartedAt: 1,
          runSettledAt: 2,
          parentHarnessId: 'claude',
          hostPath: '/Users/host',
          snapshot: {
            status: 'completed',
            delegationId: 'del-1',
            nativeSessionId: 'provider-session',
          },
        },
      ],
    },
    served: {
      ok: true,
      entries: [
        expect.objectContaining({
          snapshot: {
            status: 'completed',
            delegationId: 'del-1',
            nativeSessionId: STAND_IN,
          },
        }),
      ],
    },
    refused: expect.objectContaining({ ok: false }),
    others: ['mobile'],
  },
];
const requestOf = (read: Read, chatId = 'chat-1'): Fields => ({
  ...SCOPE,
  ...(read.wholeTask ? {} : { chatId }),
  ...read.extra?.(chatId),
});

export function registerPairedChatReadsSuite(): void {
  describePairedDevice(
    'what a paired device reads of the chats core-daemon owns',
    (device) => {
      const {
        daemon,
        ownWindow,
        snapshot,
        invoke,
        pair,
        publish,
        stopEvents,
        until,
        patched,
        patches,
      } = device;
      let home: string;
      let codexHome: string | undefined;

      beforeEach(async () => {
        home = await realpath(await mkdtemp(join(tmpdir(), 'can9910-reads-')));
        codexHome = process.env.CODEX_HOME;
        process.env.CODEX_HOME = home;
        await mkdir(join(home, 'generated_images'));
        await writeFile(
          join(home, 'generated_images', 'inside.png'),
          Buffer.from(PNG, 'base64'),
        );
        jest
          .spyOn(codexRuntimeService, 'getCodexRuntimeService')
          .mockReturnValue({
            getCanonicalState: () => Promise.resolve({ codexHome: home }),
          } as never);
        jest
          .spyOn(viewRedaction, 'secretSafeView')
          .mockResolvedValue({ kind: 'bytes' } as never);
      });
      afterEach(async () => {
        if (codexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = codexHome;
        await rm(home, { recursive: true, force: true });
      });

      const serve = (
        { operation, answer }: Read,
        during: () => void = () => undefined,
      ): void => {
        daemon.mockImplementation((asked) => {
          const reply =
            asked === operation
              ? (answer ?? snapshot())
              : { matches: [], totalCount: 0 };
          if (asked === operation) during();
          return Promise.resolve(reply);
        });
      };
      const asked = ({ operation }: Read): unknown[] =>
        daemon.mock.calls.filter(([name]) => name === operation);
      const expectServed = async (
        read: Read,
        request = requestOf(read),
      ): Promise<void> => {
        const reply = expect(invoke(read.channel, request)).resolves;
        const served = read.served ?? read.answer;
        if (read.wholeTask) await reply.toMatchObject(served as object);
        else await reply.toEqual(served);
      };
      const expectRefused = async (
        read: Read,
        request = requestOf(read),
      ): Promise<void> => {
        const answer = await invoke(read.channel, request).catch(
          () => 'refused',
        );
        const refusals = read.refused === undefined ? [] : [read.refused];
        expect(['refused', ...refusals]).toContainEqual(answer);
      };

      it.each(READS)(
        '$name: only the paired device that may read it gets it, and only while paired',
        async (read) => {
          serve(read);
          await expectServed(read);
          expect(asked(read)).toHaveLength(1);
          const own = device.caller;
          const strangers: Partial<CanopyCallerDescriptor>[] = [
            { grants: ['core.chat.write'] },
            { principalId: 'remote-device:controller-2' },
            { clientInstanceId: 'remote-bridge:9' },
          ];
          for (const stranger of strangers) {
            device.caller = { ...own, ...stranger };
            await expectRefused(read);
          }
          device.caller = own;
          if (!read.wholeTask)
            await expectRefused(read, requestOf(read, 'chat-2'));
          expect(asked(read)).toHaveLength(1);
          serve(read, () => {
            device.authorized = false;
          });
          await expectRefused(read);
          await expectRefused(read);
          expect(asked(read)).toHaveLength(2);
          device.authorized = true;
          serve(read);
          for (const kind of ['mobile', 'browser', 'hosted'] as const) {
            await pair(kind);
            if (read.others?.includes(kind)) await expectServed(read);
            else await expectRefused(read);
          }
        },
      );

      it.each(READS)(
        '$name: refused for another task, a chat closed meanwhile and an archive',
        async (read) => {
          serve(read);
          await expectServed(read);
          await expectRefused(read, { ...requestOf(read), ...WORKFLOW });
          if (read.wholeTask) {
            daemon.mockResolvedValue({ ...snapshot(), worktreeId: 'hotfix' });
            await expectRefused(read);
            return;
          }
          serve(read, () => {
            device.live = [];
          });
          await expectRefused(read);
          const before = asked(read).length;
          device.archived = ['chat-1'];
          await expectRefused(read);
          if (read.liveOnly) {
            await pair('desktop', true);
            await expectRefused(read);
          }
          expect(asked(read)).toHaveLength(before);
        },
      );

      it('opens an archived chat for full control only, without its file names', async () => {
        device.live = [];
        device.archived = ['chat-1'];
        const attachmentPaths = [`${FOLDER}/photo-1.png`];
        const tab = {
          id: 'chat-1',
          title: 'Old',
          createdAt: AT,
          messages: [message('message-1', { attachmentPaths })],
        };
        const open = jest
          .spyOn(archiveRoute, 'readChatArchiveOnDaemon')
          .mockResolvedValue({ tab } as never);
        const read = (chatId = 'chat-1'): Promise<unknown> =>
          invoke(IPC_CHANNELS.chatReadArchive, { ...SCOPE, chatId });
        await expect(read()).rejects.toThrow("isn't available");
        await pair('desktop', true);
        const answer = await read();
        expect(answer).toMatchObject({ tab: { id: 'chat-1' } });
        expect(JSON.stringify(answer)).not.toContain('photo-1');
        await expect(read('chat-2')).rejects.toThrow("isn't available");
        open.mockImplementationOnce(() => {
          device.authorized = false;
          return Promise.resolve({ tab } as never);
        });
        await expect(read()).rejects.toThrow("isn't available");
        expect(open).toHaveBeenCalledTimes(2);
        device.authorized = true;
        for (const kind of ['mobile', 'browser', 'hosted'] as const) {
          await pair(kind);
          await expect(read()).rejects.toThrow("isn't available");
        }
      });

      it('gives a queue without host fields, and refuses the devices that may not read one', async () => {
        const queue = {
          ...CHAT,
          extra: '/Users/host/secret',
          queue: [
            {
              id: 'x:codex:queued-session:y',
              text: 'Next',
              origin: 'desktop',
              enqueuedAtMs: 1,
              hostOnly: '/Users/host/secret',
            },
          ],
        };
        const read = jest.fn(() => Promise.resolve([queue]));
        const ask = (): Promise<unknown> =>
          readQueueFor(
            device.sender,
            SCOPE,
            () => device.caller,
            read as never,
          );
        const answer = await ask();
        expect(answer).toMatchObject([{ ...CHAT, queue: [{ text: 'Next' }] }]);
        expect(JSON.stringify(answer)).not.toMatch(/secret|queued-session/);
        read.mockImplementationOnce(() => {
          device.authorized = false;
          return Promise.resolve([queue]);
        });
        await expect(ask()).rejects.toThrow("isn't available");
        await expect(ask()).rejects.toThrow("isn't available");
        device.authorized = true;
        device.caller = { ...device.caller, grants: ['core.chat.write'] };
        await expect(ask()).rejects.toThrow("isn't available");
        for (const kind of ['browser', 'hosted'] as const) {
          await pair(kind);
          await expect(ask()).rejects.toThrow("isn't available");
        }
        expect(read).toHaveBeenCalledTimes(2);
      });

      it.each(['desktop', 'mobile', 'browser'] as const)(
        'hides a provider session inside a message ID from a %s controller, and finds the message again',
        async (kind) => {
          const session = 'ses_5f0c1d2e8b7a4c6d9e0f1a2b3c';
          const stored = `postcompact:${session}:42:0f1e2d`;
          await pair(kind);
          daemon.mockResolvedValue({
            ...PAGE,
            messages: [message(stored)],
            totalMessages: 1,
            view: 'turns',
            turnId: stored,
          });
          const page = await invoke(IPC_CHANNELS.chatGetTranscriptPage, CHAT);
          expect(JSON.stringify(page)).not.toContain(session);
          const { messages } = page as { messages: { id: string }[] };
          const turnId = messages[0]?.id ?? '';
          expect(turnId).toMatch(/^postcompact:ps-[0-9a-f]{27}:/);
          const open = (id: string): Promise<unknown> =>
            invoke(IPC_CHANNELS.chatGetTranscriptPage, {
              ...CHAT,
              view: 'turns',
              turnId: id,
            });
          await open(turnId);
          expect(daemon).toHaveBeenLastCalledWith(
            'core.chat.transcript.page',
            expect.objectContaining({ turnId: stored }),
          );
          const calls = daemon.mock.calls.length;
          await expect(
            open(`postcompact:ps-${'0'.repeat(27)}:42:0f1e2d`),
          ).rejects.toThrow("isn't available");
          expect(daemon).toHaveBeenCalledTimes(calls);
        },
      );

      it("hides a delegate's provider thread, and reads none outside the named chat", async () => {
        const thread = '0199b7c1-delegate-thread';
        const normalizer = new DelegationChildNormalizer(
          'delegated-agent-del-1',
          { projectCodexThreadItem },
        );
        const changes = await normalizer.codex({
          method: 'item/completed',
          params: {
            threadId: thread,
            turnId: 'turn-1',
            item: { id: 'item-1', type: 'agentMessage', text: 'Done' },
          },
        });
        const [change] = [...changes, ...(await normalizer.finish())];
        expect(change?.row.id).toContain(thread);
        const read = READS.find(({ name }) => name === "a delegate's page");
        if (!read) throw new Error('Expected the read');
        device.live = ['chat-1', 'chat-2'];
        serve({ ...read, answer: { ...PAGE, messages: [change?.row] } });
        const crossed = JSON.stringify(
          await invoke(read.channel, requestOf(read)),
        );
        expect(crossed).toContain('Done');
        expect(crossed).not.toContain(thread);
        for (const extra of [
          delegate('chat-2'),
          { archivedContainerId: SCOPE.worktreeId },
        ])
          await expectRefused(read, { ...requestOf(read), ...extra });
        expect(asked(read)).toHaveLength(1);
      });

      it('sends live changes with listed fields only, and none once the pairing or grant ends', async () => {
        const secret = {
          sdkSessionId: 'provider-session',
          sessionApprovalRules: [{ tool: 'Bash' }],
        };
        for (const kind of ['desktop', 'mobile'] as const) {
          await pair(kind);
          publish([patched({ title: 'One', ...secret })]);
          await until(() => device.pushes.length > 0);
          expect(patches()).toEqual([{ title: 'One' }]);
          publish([patched({ title: 'Assistant' })], WORKFLOW);
          device.authorized = false;
          publish([patched({ title: 'Two' })]);
          device.authorized = true;
          device.caller = { ...device.caller, grants: [] };
          publish([patched({ title: 'Three' })]);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(patches()).toEqual([{ title: 'One' }]);
        }
        expect(JSON.stringify(ownWindow.send.mock.calls)).toContain(
          'provider-session',
        );
      });

      it('drops what was held back for a pairing revoked meanwhile', () => {
        const running = (at: number): Fields => ({
          type: 'runtime.patched',
          chatId: 'chat-1',
          runtime: {
            status: 'streaming',
            queuedMessageIds: [],
            lastActivityAt: at,
          },
        });
        jest.useFakeTimers();
        try {
          for (const at of [4, 5, 6]) publish([running(at)]);
          expect(device.pushes).toHaveLength(1);
          device.authorized = false;
          jest.advanceTimersByTime(100);
          publish([running(7)]);
          stopEvents();
          expect(device.pushes).toHaveLength(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it.each([
        '/Users/host/x.ts',
        'C:\\host\\x.ts',
        '\\\\server\\share\\x.ts',
        'file:///Users/host/x.ts',
        '~/x.ts',
        'src/../../x.ts',
      ])('leaves out a comparison that names the host path %p', (path) => {
        const files = [{ path: 'src/a.ts', status: 'M' }];
        const named = [
          { path, source: 'turn' },
          { path: 'src/a.ts', previousPath: path, source: 'turn' },
          { path: 'src/a.ts', turnDiff: { files: [{ ...files[0], path }] } },
        ];
        const { changes } = cutPairedChatEvent({
          ...SCOPE,
          revision: 4,
          changes: named.map((fileDiffContext, index) => ({
            type: 'tab.upserted',
            tab: {
              id: `file-${String(index)}`,
              title: 'a.ts',
              createdAt: AT,
              messages: [],
              kind: 'file',
              filePath: '/Users/host/shop/src/a.ts',
              fileDiffContext,
            },
          })),
        } as unknown as ChatStateChangedEvent);
        expect(changes).toHaveLength(3);
        expect(JSON.stringify(changes)).not.toContain('fileDiffContext');
      });

      it('sends web and hosted controllers no session, thread, hidden row or unlisted event', async () => {
        const upserted = (id: string, extra: Fields = {}): Fields => ({
          type: 'message.upserted',
          chatId: 'chat-1',
          message: message(id, extra),
        });
        for (const kind of ['browser', 'hosted'] as const) {
          await pair(kind);
          publish([
            upserted('user-1', { role: 'user' }),
            upserted('hidden-1', { hidden: true }),
            upserted('child-1', { parentBlockId: 'delegated-agent-del-1' }),
          ]);
          expect(device.pushes).toEqual([]);
          publish([upserted('message-1', { codexThreadId: 'secret-thread' })]);
          await until(() => device.pushes.length > 0);
          const sent = JSON.stringify(device.pushes);
          expect(sent).toContain('Hello');
          expect(sent).not.toContain('secret-');
          const cut = (data: Fields): unknown =>
            cutProviderEventFor(kind, { ...CHAT, committed: true, data });
          for (const data of [
            {
              type: 'assistant',
              uuid: 'uuid-1',
              session_id: 'secret-session',
              message: message('msg-1', {
                content: [{ type: 'text', text: 'Hello' }],
              }),
            },
            {
              type: 'codex',
              thread_id: 'secret-thread',
              event: {
                type: 'item.completed',
                thread_id: 'secret-thread',
                item: { id: 'item-1', type: 'agent_message', text: 'Hello' },
              },
            },
          ]) {
            const crossed = JSON.stringify(cut(data));
            expect(crossed).toContain('Hello');
            expect(crossed).not.toContain('secret-');
          }
          for (const type of ['system', 'canopy_user_prompt', 'added_later'])
            expect(cut({ type, text: 'x' })).toBeNull();
        }
      });
    },
  );
}
