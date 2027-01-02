import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import { CodexAppServerClient } from '@canopy/desktop-shared/node/agent/providers/codex/app-server-client';
import { persistedMessagesToCodexSeedItems } from '@canopy/desktop-shared/node/agent/providers/codex/transcript-seed';
import {
  type CodexSettingsAsk,
  type CodexSettingsHooks,
  CodexSettingsNotAgreedError,
  configureCodexRuntimeHostHooks,
  getCodexRuntimeHostHooks,
} from '@canopy/execution-engine/node/codex-runtime';
import {
  type CodexSettingsService,
  createCodexSettingsHooks,
} from '../codex-settings';

type Answer = Awaited<ReturnType<CodexSettingsService['check']>>;

const FILES = ['/work/.codex/config.toml (new)'];
const CHAT = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
const ASKED: Answer = { files: FILES, isAsked: true };
const AGREED: Answer = { files: null, isAsked: false };
const NO_NOTES = new CanopyOperationError({
  kind: 'capability_unavailable',
  message: 'No notes.',
  retry: { kind: 'never' },
});

export function registerCodexSettingsSuite(): void {
  describe('CAN-10760: the app asks the service before it opens a Codex thread', () => {
    let answers: (() => Promise<Answer>)[];
    let check: jest.Mock<
      ReturnType<CodexSettingsService['check']>,
      Parameters<CodexSettingsService['check']>
    >;
    let isUsed: boolean;
    let hooks: Required<CodexSettingsHooks>;

    const says =
      (answer: Answer): (() => Promise<Answer>) =>
      () =>
        Promise.resolve(answer);
    const fails =
      (error: Error): (() => Promise<Answer>) =>
      () =>
        Promise.reject(error);
    const silent = (): Promise<Answer> => new Promise(() => {});
    const create = (
      limits: Parameters<typeof createCodexSettingsHooks>[1] = {},
    ): Required<CodexSettingsHooks> =>
      createCodexSettingsHooks(
        { isUsed: () => Promise.resolve(isUsed), check },
        { answerMs: 50, waitMs: 5_000, lookAgainMs: 1, ...limits },
      ) as Required<CodexSettingsHooks>;
    const ask = (more: Partial<CodexSettingsAsk> = {}): Promise<boolean> =>
      hooks.askForSettings({
        chat: CHAT,
        messageId: 'm-1',
        folder: '/work',
        signal: new AbortController().signal,
        ...more,
      });

    beforeEach(() => {
      answers = [];
      isUsed = true;
      check = jest.fn<
        ReturnType<CodexSettingsService['check']>,
        Parameters<CodexSettingsService['check']>
      >(() => (answers.shift() ?? says(AGREED))());
      hooks = create();
    });

    it('names the files that nobody agreed to', async () => {
      answers = [says({ files: FILES, isAsked: false })];
      expect(await hooks.checkSettings('/work')).toEqual(FILES);
      expect(await hooks.checkSettings('/work')).toBeNull();
      expect(check).toHaveBeenCalledWith({ folder: '/work' });
    });

    it('opens as before where the service keeps no notes', async () => {
      answers = [fails(NO_NOTES)];
      expect(await hooks.checkSettings('/work')).toBeNull();
      isUsed = false;
      check.mockClear();
      expect(await hooks.checkSettings('/work')).toBeNull();
      expect(check).not.toHaveBeenCalled();
    });

    it('asks again after a lost connection, and opens nothing without an answer', async () => {
      const lost = new CanopyClientError({
        kind: 'unavailable',
        message: 'Lost.',
        retry: { kind: 'never' },
      });
      answers = [fails(lost), says({ files: FILES, isAsked: false })];
      hooks = create({ answerMs: 5_000 });
      expect(await hooks.checkSettings('/work')).toEqual(FILES);
      hooks = create();
      answers = [silent];
      expect(await hooks.checkSettings('/work')).toEqual([]);
    });

    it('waits for the yes, also when one look fails', async () => {
      answers = [says(ASKED), silent, says(ASKED), says(AGREED)];
      expect(await ask()).toBe(true);
      expect(check).toHaveBeenCalledTimes(4);
      const asked = check.mock.calls.map(([{ asking }]) => asking);
      expect(asked[0]).toMatchObject({ context: CHAT, messageId: 'm-1' });
      expect(new Set(asked.map((each) => each?.waitId)).size).toBe(1);
      expect(asked.map((each) => each?.wasAsked)).toEqual([
        false,
        true,
        true,
        true,
      ]);
      answers = [says(AGREED)];
      await ask();
      expect(check.mock.lastCall?.[0].asking?.waitId).not.toBe(
        asked[0]?.waitId,
      );
    });

    it('stays with the no that ends its wait', async () => {
      answers = [
        says(ASKED),
        says({ files: [], isAsked: false }),
        says(AGREED),
      ];
      expect(await ask()).toBe(false);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it('does not take a service that was turned off meanwhile for a yes', async () => {
      answers = [
        (): Promise<Answer> => {
          isUsed = false;
          return Promise.resolve(ASKED);
        },
      ];
      expect(await ask()).toBe(false);
      isUsed = true;
      answers = [says(ASKED), fails(NO_NOTES)];
      expect(await ask()).toBe(false);
      answers = [fails(NO_NOTES)];
      expect(await ask()).toBe(true);
    });

    it('does not wait when nobody was asked', async () => {
      answers = [says({ files: FILES, isAsked: false })];
      expect(await ask()).toBe(false);
      answers = [silent];
      expect(await ask()).toBe(false);
      answers = [says(ASKED), says({ files: FILES, isAsked: false })];
      expect(await ask()).toBe(false);
      expect(check).toHaveBeenCalledTimes(4);
    });

    it('ends when the message is taken back, and at its limit', async () => {
      const stop = new AbortController();
      answers = [
        (): Promise<Answer> => {
          stop.abort();
          return Promise.resolve(ASKED);
        },
      ];
      await expect(ask({ signal: stop.signal })).rejects.toThrow();
      expect(check).toHaveBeenCalledTimes(1);
      hooks = create({ waitMs: 20 });
      answers = Array.from({ length: 1_000 }, () => says(ASKED));
      expect(await ask()).toBe(false);
    });

    it('does so for every Codex thread of the app', async () => {
      await import('../../codex/runtime-host-adapter');
      const {
        checkCodexSettingsInApp,
        checkCodexSettingsWith,
        codexSettingsInApp,
      } = await import('../codex-settings');
      const runtime =
        await import('@canopy/execution-engine/node/codex-runtime');
      const found = runtime.getCodexRuntimeHostHooks();
      try {
        expect(found.checkSettings).toBeUndefined();
        expect(found.askForSettings).toBeUndefined();
        checkCodexSettingsInApp();
        expect(codexSettingsInApp()).toBeDefined();
        expect(found.checkSettings).toBe(codexSettingsInApp()?.checkSettings);
        expect(found.askForSettings).toBe(codexSettingsInApp()?.askForSettings);
      } finally {
        checkCodexSettingsWith(undefined);
      }
    });

    it('passes on no message to a new thread that waited and was never sent', () => {
      const row = (id: string, role: 'user' | 'system' = 'user'): object => ({
        id,
        role,
        timestamp: 1,
        blocks: [{ type: 'text', text: `text of ${id}` }],
      });
      const passedOn = JSON.stringify(
        persistedMessagesToCodexSeedItems([
          row('m-1'),
          row('m-1:codex-settings', 'system'),
          row('m-2'),
          row('m-2:codex-settings', 'system'),
          row('m-2-send-error', 'system'),
          row('m-3'),
          row('m-3-send-error', 'system'),
        ] as never),
      );
      expect(passedOn).toContain('"text of m-1"');
      expect(passedOn).not.toContain('"text of m-2"');
      expect(passedOn).toContain('"text of m-3"');
    });

    describe('in a chat', () => {
      const refused = new CodexSettingsNotAgreedError('/work', FILES);
      let before: ReturnType<typeof getCodexRuntimeHostHooks>;
      let sent: string[];
      let refusals: Error[];
      let stop: AbortController;
      let client: {
        request: (method: string, params: object) => Promise<unknown>;
        dispatchedTurnStartGeneration: number | null;
        pendingTurnStartAbort: object | null;
        disposed: boolean;
      };
      let waiting: jest.Mock<Promise<boolean>, [CodexSettingsAsk]>;

      beforeEach(() => {
        before = getCodexRuntimeHostHooks();
        waiting = jest.fn<Promise<boolean>, [CodexSettingsAsk]>(() =>
          Promise.resolve(true),
        );
        configureCodexRuntimeHostHooks({ ...before, askForSettings: waiting });
        sent = [];
        refusals = [];
        stop = new AbortController();
        client = Object.assign(Object.create(CodexAppServerClient.prototype), {
          ...CHAT,
          connection: {
            request: (method: string): Promise<unknown> => {
              sent.push(method);
              const refusal = refusals.shift();
              return refusal ? Promise.reject(refusal) : Promise.resolve('ok');
            },
          },
          openingMessageId: 'm-1',
          pendingTurnStartGeneration: 7,
          dispatchedTurnStartGeneration: null,
          pendingTurnStartAbort: { generation: 7, controller: stop },
          disposed: false,
        }) as typeof client;
      });
      afterEach(() => configureCodexRuntimeHostHooks(before));

      it.each(['thread/start', 'thread/resume', 'thread/fork'])(
        'keeps the message until the yes at %s',
        async (method) => {
          refusals = [refused, refused];
          waiting.mockImplementation(() => {
            expect(client.dispatchedTurnStartGeneration).toBeNull();
            return Promise.resolve(true);
          });
          await expect(client.request(method, {})).resolves.toBe('ok');
          expect(sent).toEqual([method, method, method]);
          expect(client.dispatchedTurnStartGeneration).toBe(7);
          expect(waiting).toHaveBeenCalledWith({
            chat: CHAT,
            messageId: 'm-1',
            folder: '/work',
            signal: stop.signal,
          });
        },
      );

      it('says why when nobody can be asked', async () => {
        refusals = [refused];
        waiting.mockResolvedValue(false);
        await expect(client.request('thread/start', {})).rejects.toBe(refused);
        const unread = new CodexSettingsNotAgreedError('/work', []);
        refusals = [unread];
        waiting.mockClear();
        await expect(client.request('thread/start', {})).rejects.toBe(unread);
        client.pendingTurnStartAbort = null;
        refusals = [refused];
        await expect(client.request('thread/start', {})).rejects.toBe(refused);
        expect(waiting).not.toHaveBeenCalled();
        expect(sent).toHaveLength(3);
      });

      it('opens nothing once the message was taken back or the chat was closed', async () => {
        refusals = [refused];
        waiting.mockImplementation(() => {
          stop.abort(new Error('turn_cancelled'));
          return Promise.resolve(true);
        });
        await expect(client.request('thread/start', {})).rejects.toThrow(
          'turn_cancelled',
        );
        refusals = [refused];
        waiting.mockImplementation(() => {
          client.disposed = true;
          return Promise.resolve(true);
        });
        await expect(client.request('thread/start', {})).rejects.toThrow(
          'session_destroyed',
        );
        expect(sent).toEqual(['thread/start', 'thread/start']);
      });
    });
  });
}
