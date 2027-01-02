import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { hasUnsettledArchiveRuntime } from '@canopy/core-runtime/node/chat/storage/chat-storage-v2';
import { WORKTREE_CREATE_SETUP_OPERATION_KIND } from '@canopy/core-runtime/node/worktree/daemon-deferred-setups';
import {
  isTerminalOperationStatus,
  type OperationStatus,
} from '@canopy/protocol/canopy-core';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runApp, type App } from './helpers/quit-resume-app';
import {
  openService,
  SCOPE,
  serviceBundle,
  until,
  WORKTREE_KEY,
  type Service,
  type WaitingMessage,
} from './helpers/quit-resume-service';

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: (): void => undefined,
    clear: (): void => undefined,
  }),
}));

jest.mock('../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('./helpers/desktop-archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => undefined,
        child: { started: () => undefined, exited: () => undefined },
      }),
}));
jest.mock('../cost-index/lifecycle', () => ({
  ...jest.requireActual<object>('../cost-index/lifecycle'),
  prepareEntryCostArchive: jest.fn(() => Promise.resolve()),
  finishEntryCostArchive: jest.fn(() => Promise.resolve()),
}));

jest.setTimeout(120_000);

const posixDescribe = process.platform === 'win32' ? describe.skip : describe;
const CHAT = 'new-chat';
const CLAUDE = { providerType: 'claude', model: 'sonnet' } as const;
const CODEX = { providerType: 'codex', model: 'gpt-6-sol' } as const;

const UNFINISHED =
  "The worktree setup didn't finish, so this message wasn't sent. Copy it into a chat in a new worktree.";

const STOPPED =
  "You stopped this message while its worktree was being set up, so it wasn't sent.";
const SETTING_UP =
  'This worktree is still being set up. Archive or delete it again when setup has finished.';

const previousDataDir = process.env.CANOPY_DATA_DIR;
let service: Service;

const useService = (options?: Parameters<typeof openService>[0]): void => {
  beforeAll(serviceBundle, 60_000);
  beforeEach(async () => {
    service = await openService(options);
    process.env.CANOPY_DATA_DIR = service.dataRoot;
    resetResolvedCanopyDataDirForTests();
    await service.start();
    service.finishAnswers();
  });
  afterEach(async () => {
    await service.close();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
  });
};

const send = (
  app: App,
  name: string,
  message?: Partial<ChatSendMessageRequest>,
): Promise<void> =>
  app.send('window', CHAT, 'full-access', {
    userMessageId: `message-${name}`,
    text: `Question of ${name}`,
    ...message,
  });
const allWait = (
  app: App,
  names: readonly string[],
): Promise<readonly WaitingMessage[]> =>
  until(`${names.join(', ')} to wait`, async () => {
    const rows = await app.waiting(CHAT);
    return (
      rows.length === names.length &&
      rows[0]?.reason === 'worktree_setup' &&
      rows
    );
  });
const onlyWait = (app: App, names: readonly string[]): Promise<unknown> =>
  until(`only ${names.join(', ') || 'nothing'} to wait`, async () => {
    const rows = await app.waiting(CHAT);
    return (
      rows.map(({ text }) => text).join() ===
      names.map((name) => `Question of ${name}`).join()
    );
  });
const toldOf = (app: App, told: readonly string[]): Promise<unknown> =>
  until(`the chat to say ${told.join(' / ') || 'nothing'}`, async () => {
    const said = toldInOrder(await texts(app));
    return said.join() === told.join();
  });
const waitsForSetup = (app: App): Promise<unknown> =>
  until(
    'the message to wait for setup',
    async () => (await app.waiting(CHAT))[0]?.reason === 'worktree_setup',
  );
const untilWithin = async (
  what: string,
  read: () => Promise<boolean>,
): Promise<void> => {
  for (let tries = 0; tries < 60; tries += 1) {
    if (await read()) return;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const texts = async (app: App): Promise<string[]> =>
  (await app.messages(CHAT)).flatMap(({ blocks }) =>
    blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
  );
const ARCHIVED =
  "This message wasn't sent because its worktree was being archived.";
const ARCHIVED_IN_ORDER = [
  'Question of first',
  ARCHIVED,
  'Question of second',
  ARCHIVED,
];
const archivedInOrder = (said: readonly string[]): string[] =>
  said.flatMap((text) => {
    if (text.includes(ARCHIVED)) return [ARCHIVED];
    return text.startsWith('Question of ') ? [text] : [];
  });
const toldInOrder = (said: readonly string[]): string[] =>
  said.flatMap((text) => {
    const told = [ARCHIVED, STOPPED].find((reason) => text.includes(reason));
    if (told) return [told];
    return text.startsWith('Question of ') ? [text] : [];
  });
const completed = async (app: App, name: string): Promise<void> => {
  await until(`the answer to ${name}`, async () =>
    (await texts(app)).includes(`Finished ${name}`),
  );
  await until(
    `the turn for ${name} to finish`,
    async () => (await service.statuses())[CHAT] === 'completed',
  );
  expect(await app.waiting(CHAT)).toEqual([]);
};
const answered = async (app: App, names: readonly string[]): Promise<void> => {
  await until(`answers to ${names.join(', ')}`, async () => {
    const said = await texts(app);
    return names.every((name) => said.includes(`Finished ${name}`));
  });
  expect(service.prompts).toEqual(names);
  expect(await app.waiting(CHAT)).toEqual([]);
  expect(await texts(app)).toEqual(
    names.flatMap((name) => [`Question of ${name}`, `Finished ${name}`]),
  );
};

posixDescribe('a message sent while its worktree is being set up', () => {
  useService();

  it('waits in the chat and runs once, in order, when the worktree is ready', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      await send(app, 'third', { sendWhileRunning: 'queue' });
      await send(app, 'first');
      expect(
        (await allWait(app, ['first', 'second', 'third'])).map(
          ({ text }) => text,
        ),
      ).toEqual([
        'Question of first',
        'Question of second',
        'Question of third',
      ]);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await answered(app, ['first', 'second', 'third']);
    }));

  it('waits for a chat on Codex too', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access', CODEX);
      await send(app, 'first', CODEX);
      await allWait(app, ['first']);
    }));

  it('runs once when it is sent as the worktree becomes ready', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await Promise.all([send(app, 'first'), service.checkout('ready')]);
      await answered(app, ['first']);
    }));

  it('runs at once when only the setup script is still running', () =>
    runApp(service, async (app) => {
      await service.checkout('ready');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await answered(app, ['first']);
    }));

  it('survives the app and the background service closing', async () => {
    await runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      await allWait(app, ['first', 'second']);
      await app.quit();
    });
    await runApp(service, async (app) => {
      await allWait(app, ['first', 'second']);
      await service.crash();
      await service.start();
      service.finishAnswers();
      await app.reconnect();
      await allWait(app, ['first', 'second']);
      await service.checkout('ready');
      await answered(app, ['first', 'second']);
    });
  });

  it('keeps its file and approval mode from when it was sent', () =>
    runApp(service, async (app) => {
      const folder = join(
        service.dataRoot,
        'workspaces',
        SCOPE.projectId,
        'attachments',
        WORKTREE_KEY,
      );
      const file = join(folder, 'notes.pdf');
      await mkdir(folder, { recursive: true });
      await writeFile(file, 'notes');
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'asked', {
        approvalMode: 'ask',
        attachmentPaths: [file],
      });
      const [asked] = await allWait(app, ['asked']);
      expect(asked?.files).toEqual([file]);
      await service.checkout('ready');
      await until('the turn', () => service.prompts.length === 1);
      expect(service.modes[0]).not.toBe('bypassPermissions');
    }));

  it('runs once, in plan mode, when it was sent in plan mode', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'planned', { planMode: true });
      await allWait(app, ['planned']);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await until('the turn', () => service.prompts.length > 0);
      await delay(3_000);
      expect(service.prompts).toEqual(['planned']);
      expect(service.modes).toEqual(['plan']);
      expect(await app.waiting(CHAT)).toEqual([]);
      expect(await texts(app)).toContain('Question of planned');
    }));

  const SUBSCRIPTION = {
    subscriptionBillingOverride: true,
    billing: {
      from: 'composer',
      displayed: 'subscription',
      choice: { kind: 'subscription' },
    },
  } as const satisfies Partial<ChatSendMessageRequest>;

  it('is paid the way that was shown when it was sent', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access', {
        ...CLAUDE,
        subscriptionBillingOverride: true,
      });
      await send(app, 'first', SUBSCRIPTION);
      await allWait(app, ['first']);
      const before = app.payer.asked.length;
      await service.checkout('ready');
      await answered(app, ['first']);
      expect(new Set(app.payer.asked.slice(before))).toEqual(
        new Set(['subscription']),
      );
    }));

  it.each<[string, (app: App) => Promise<void> | void]>([
    [
      'the chat was set to another payer',
      (app): Promise<void> => app.payWithCredits(CHAT),
    ],
    [
      'only another payer is left',
      (app): void => {
        app.payer.route = 'model_gateway';
      },
    ],
  ])('is kept and not sent when %s', (_what, change) =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access', {
        ...CLAUDE,
        subscriptionBillingOverride: true,
      });
      await send(app, 'first', SUBSCRIPTION);
      await allWait(app, ['first']);
      await change(app);
      await service.checkout('ready');
      await until('the changed payer to block the send', async () => {
        const [row] = await app.waiting(CHAT);
        return row
          ? row.reason === 'billing_check'
          : (await service.statuses())[CHAT] === 'failed';
      });
      expect(service.prompts).toEqual([]);
      expect([
        ...(await app.waiting(CHAT)).map(({ text }) => text),
        ...(await texts(app)),
      ]).toContain('Question of first');
    }),
  );

  it('is refused before it is saved by an older background service', () =>
    runApp(
      service,
      async (app) => {
        await service.checkout('creating');
        await app.createChat(CHAT, 'full-access');
        await expect(send(app, 'first')).rejects.toMatchObject({
          name: 'SendGivenBackError',
          message: expect.stringMatching(/worktree/i) as unknown,
        });
        expect(await app.waiting(CHAT)).toEqual([]);
        expect(await texts(app)).toEqual([]);
      },
      { servedLaunchRevision: 20 },
    ));

  it('is refused with the reason, and nothing is saved, once the worktree has failed', () =>
    runApp(service, async (app) => {
      await service.checkout('failed');
      await app.createChat(CHAT, 'full-access');
      await expect(send(app, 'first')).rejects.toMatchObject({
        name: 'SendGivenBackError',
        message: expect.stringMatching(/worktree/i) as unknown,
      });
      expect(await app.waiting(CHAT)).toEqual([]);
      expect(await texts(app)).toEqual([]);
    }));

  it('stays in the chat with the reason when the setup fails', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      await allWait(app, ['first', 'second']);
      await service.checkout('failed');
      await until('both messages in the chat', async () => {
        const said = await texts(app);
        return ['first', 'second'].every((name) =>
          said.includes(`Question of ${name}`),
        );
      });
      await until(
        'nothing to wait',
        async () => (await app.waiting(CHAT)).length === 0,
      );
      expect((await texts(app)).join('\n')).toContain(UNFINISHED);
      expect(service.prompts).toEqual([]);
    }));

  it('starts by itself, once, after the background service restarts', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      await allWait(app, ['first', 'second']);
      await service.crash();
      await service.start();
      service.finishAnswers();
      await app.reconnect();
      await delay(2_000);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await completed(app, 'second');
      await answered(app, ['first', 'second']);
    }));

  it('keeps waiting through an unreadable worktree list, also after a restart', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await allWait(app, ['first']);
      await service.checkout('unreadable');
      await delay(2_000);
      await service.crash();
      await service.start();
      service.finishAnswers();
      await app.reconnect();
      await delay(2_000);
      expect(service.prompts).toEqual([]);
      await service.checkout('creating');
      await delay(2_000);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await answered(app, ['first']);
    }));

  it('starts once, only when ready, if the worktree list was unreadable at first', () =>
    runApp(service, async (app) => {
      await service.checkout('ready');
      service.holdAnswers();
      await app.createChat(CHAT, 'full-access');
      await send(app, 'running');
      await until('the running turn', () => service.prompts.length === 1);
      await send(app, 'first', { sendWhileRunning: 'queue' });
      await service.checkout('unreadable');
      service.wake('running');
      await delay(1_000);
      await service.checkout('creating');
      await waitsForSetup(app);
      expect(service.prompts).toEqual(['running']);
      service.finishAnswers();
      await service.checkout('ready');
      await until('the queued turn', () => service.prompts.length === 2);
      await completed(app, 'first');
      expect(service.prompts).toEqual(['running', 'first']);
    }));

  it('keeps a queued message while the list of a finished worktree is unreadable, then runs it once', () =>
    runApp(service, async (app) => {
      await service.checkout('ready');
      service.holdAnswers();
      await app.createChat(CHAT, 'full-access');
      await send(app, 'running');
      await until('the running turn', () => service.prompts.length === 1);
      await send(app, 'first', { sendWhileRunning: 'queue' });
      await service.checkout('unreadable');
      service.wake('running');
      await delay(12_000);
      expect(service.prompts).toEqual(['running']);
      expect((await app.waiting(CHAT)).map(({ text }) => text)).toEqual([
        'Question of first',
      ]);
      service.finishAnswers();
      await service.checkout('ready');
      await untilWithin('the queued turn', () =>
        Promise.resolve(service.prompts.length > 1),
      );
      await completed(app, 'first');
      expect(service.prompts).toEqual(['running', 'first']);
    }));

  it.each([
    ['', false],
    [', also after the background service restarted', true],
  ])(
    'stays in the chat with the reason when the worktree is archived and restored%s',
    (_when, restarts) =>
      runApp(service, async (app) => {
        await service.checkout('creating');
        await app.createChat(CHAT, 'full-access');
        await send(app, 'first');
        await send(app, 'second');
        await allWait(app, ['first', 'second']);
        if (restarts) {
          await service.crash();
          await service.start();
          service.finishAnswers();
          await app.reconnect();
          await allWait(app, ['first', 'second']);
        }
        await app.archive();
        await service.checkout('ready');
        await app.restore([CHAT]);
        const said = await texts(app);
        expect(archivedInOrder(said)).toEqual(ARCHIVED_IN_ORDER);
        await delay(2_000);
        expect(service.prompts).toEqual([]);
        expect(await app.waiting(CHAT)).toEqual([]);
      }),
  );

  it.each([
    [
      'removed, and the removed text is gone from the chat',
      async (app: App): Promise<void> => {
        const [first] = await app.waiting(CHAT);
        if (!first) throw new Error('The first message is gone');
        await app.remove(CHAT, first);
      },
      ['second'],
      [],
      ['Question of second', ARCHIVED],
    ],
    [
      'stopped, and keeps both texts, each with its own reason',
      (app: App): Promise<void> => app.stop(CHAT),
      ['second'],
      ['Question of first', STOPPED],
      ['Question of first', STOPPED, 'Question of second', ARCHIVED],
    ],
  ] as const)(
    'can be archived after its first message was %s',
    (_how, cancel, left, told, kept) =>
      runApp(service, async (app) => {
        await service.checkout('creating');
        await app.createChat(CHAT, 'full-access');
        await send(app, 'first');
        await send(app, 'second');
        await allWait(app, ['first', 'second']);
        await cancel(app);
        await toldOf(app, told);
        await allWait(app, left);
        await onlyWait(app, left);
        expect(toldInOrder(await texts(app))).toEqual(told);
        await app.archive();
        await service.checkout('ready');
        await app.restore([CHAT]);
        expect(toldInOrder(await texts(app))).toEqual(kept);
        await delay(2_000);
        expect(service.prompts).toEqual([]);
        expect(await app.waiting(CHAT)).toEqual([]);
      }),
  );

  it.each([
    ['alone', ['first'], []],
    [
      'and the one behind it is sent once the worktree is ready',
      ['first', 'second'],
      ['second'],
    ],
  ])(
    'is kept in the chat, unsent, with the reason when the person stops it, %s',
    async (_when, names, sent) => {
      await runApp(service, async (app) => {
        await service.checkout('creating');
        await app.createChat(CHAT, 'full-access');
        for (const name of names) await send(app, name);
        await allWait(app, names);
        await app.stop(CHAT);
        await toldOf(app, ['Question of first', STOPPED]);
        await onlyWait(app, sent);
        expect(toldInOrder(await texts(app))).toEqual([
          'Question of first',
          STOPPED,
        ]);
        await app.quit();
      });
      await runApp(service, async (app) => {
        expect(toldInOrder(await texts(app))).toEqual([
          'Question of first',
          STOPPED,
        ]);
        await service.checkout('ready');
        if (sent.length > 0) await completed(app, 'second');
        else await delay(4_000);
        expect(service.prompts).toEqual(sent);
        expect(toldInOrder(await texts(app))).toEqual([
          'Question of first',
          STOPPED,
          ...sent.map((name) => `Question of ${name}`),
        ]);
        expect(await app.waiting(CHAT)).toEqual([]);
      });
    },
  );

  it.each([
    ['a paired computer', true],
    ['a caller that may withdraw it', false],
  ])(
    'is kept in the chat, unsent, when %s stops it by name, and the one behind it is sent',
    (_who, paired) =>
      runApp(service, async (app) => {
        await service.checkout('creating');
        await app.createChat(CHAT, 'full-access');
        await send(app, 'first');
        await send(app, 'second');
        await allWait(app, ['first', 'second']);
        expect(
          await app.stopNamed(CHAT, 'message-first', { paired }),
        ).toMatchObject({ outcome: 'stop_requested' });
        await toldOf(app, ['Question of first', STOPPED]);
        await onlyWait(app, ['second']);
        expect(toldInOrder(await texts(app))).toEqual([
          'Question of first',
          STOPPED,
        ]);
        await service.checkout('ready');
        await completed(app, 'second');
        expect(service.prompts).toEqual(['second']);
        expect(toldInOrder(await texts(app))).toEqual([
          'Question of first',
          STOPPED,
          'Question of second',
        ]);
      }),
  );

  it('keeps waiting when a paired computer stops a later one by name', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      await allWait(app, ['first', 'second']);
      expect(
        await app.stopNamed(CHAT, 'message-second', { paired: true }),
      ).toMatchObject({ outcome: 'turn_not_active' });
      await allWait(app, ['first', 'second']);
      expect(await texts(app)).toEqual([]);
      await service.checkout('ready');
      await answered(app, ['first', 'second']);
    }));

  it('can be removed or stopped while it waits', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await send(app, 'first');
      await send(app, 'second');
      const [, second] = await allWait(app, ['first', 'second']);
      if (!second) throw new Error('The second message is gone');
      await app.remove(CHAT, second);
      await allWait(app, ['first']);
      await app.stop(CHAT);
      await toldOf(app, ['Question of first', STOPPED]);
      await service.checkout('ready');
      await send(app, 'third');
      await until('the third answer', async () =>
        (await texts(app)).includes('Finished third'),
      );
      expect(service.prompts).toEqual(['third']);
    }));

  it('is refused with the reason, and not saved, when an agent sends it, and runs once when sent again', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat('person', 'full-access');
      await app.createChat(CHAT, 'full-access');
      const ask = (): Promise<void> =>
        app.send('agent', CHAT, 'full-access', {
          userMessageId: 'message-first',
          text: 'Question of first',
        });
      await expect(ask()).rejects.toThrow(
        'The target task is still being set up.',
      );
      expect(await app.waiting(CHAT)).toEqual([]);
      expect(await texts(app)).toEqual([]);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await ask();
      await answered(app, ['first']);
    }));

  it('waits and runs once when a schedule sends it', () =>
    runApp(service, async (app) => {
      await service.checkout('creating');
      await app.createChat(CHAT, 'full-access');
      await app.send('schedule', CHAT, 'full-access', {
        userMessageId: 'message-first',
        text: 'Question of first',
      });
      await allWait(app, ['first']);
      await delay(1_500);
      expect(service.prompts).toEqual([]);
      await service.checkout('ready');
      await answered(app, ['first']);
    }));
});

posixDescribe('a message sent while git creates its worktree', () => {
  useService({ realGit: true });

  const untilFiles = (
    worktreeId: string,
    state: Awaited<ReturnType<Service['filesOf']>>,
  ): Promise<unknown> =>
    until(
      `the files to be ${state}`,
      async () => (await service.filesOf(worktreeId)) === state,
    );
  const sendBoth = async (app: App): Promise<void> => {
    await app.createChat(CHAT, 'full-access');
    await send(app, 'first');
    await send(app, 'second');
    await allWait(app, ['first', 'second']);
    expect(service.prompts).toEqual([]);
  };
  const answeredWithFiles = async (app: App): Promise<void> => {
    await answered(app, ['first', 'second']);
    expect(service.hadFiles).toEqual([true, true]);
  };

  it('takes a message of an agent in the finished worktree', () =>
    runApp(service, async (app) => {
      await untilFiles(await app.createWorktree(), 'there');
      await app.createChat('person', 'full-access');
      await app.createChat(CHAT, 'full-access');
      await app.send('agent', CHAT, 'full-access', {
        userMessageId: 'message-first',
        text: 'Question of first',
      });
      await answered(app, ['first']);
      expect(service.hadFiles).toEqual([true]);
    }));

  it('waits until every file is there, not only the folder', () =>
    runApp(service, async (app) => {
      await service.holdFiles();
      const worktreeId = await app.createWorktree();
      await untilFiles(worktreeId, 'arriving');
      await sendBoth(app);
      await delay(1_500);
      expect(service.prompts).toEqual([]);
      expect(await service.filesOf(worktreeId)).toBe('arriving');
      await service.releaseFiles();
      await answeredWithFiles(app);
    }));

  it('waits when the folder is not there yet', () =>
    runApp(service, async (app) => {
      await service.holdFiles();
      await untilFiles(await app.createWorktree(), 'arriving');
      const worktreeId = await app.createWorktree();
      expect(await service.filesOf(worktreeId)).toBe('no folder');
      await sendBoth(app);
      await delay(1_500);
      expect(service.prompts).toEqual([]);
      expect(await service.filesOf(worktreeId)).toBe('no folder');
      await service.releaseFiles();
      await answeredWithFiles(app);
    }));

  it.each([
    ['', {}],
    [
      ', also when git is not a child of the app',
      { gitRunsApart: true as const },
    ],
  ])(
    'keeps waiting when an archive is refused because git still writes the files, then runs once%s',
    (_when, options) =>
      runApp(service, async (app) => {
        await service.holdFiles();
        const archivedId = await app.createWorktree();
        await untilFiles(archivedId, 'arriving');
        await sendBoth(app);
        await expect(app.archiveWorktree(options)).rejects.toThrow(SETTING_UP);
        expect((await service.worktree(archivedId)).setupPhase).toBe(
          'git-pending',
        );
        const waiting = await allWait(app, ['first', 'second']);
        expect(waiting.map(({ text }) => text)).toEqual([
          'Question of first',
          'Question of second',
        ]);
        expect(await texts(app)).toEqual([]);
        expect(service.prompts).toEqual([]);
        await service.releaseFiles();
        await answeredWithFiles(app);
        await app.archiveWorktree();
        await app.restoreWorktree(archivedId);
        await delay(2_000);
        expect(
          (await texts(app)).filter((text) => text.startsWith('Question of ')),
        ).toEqual(['Question of first', 'Question of second']);
        expect(service.prompts).toEqual(['first', 'second']);
        expect(await app.waiting(CHAT)).toEqual([]);
      }),
  );

  it('leaves a worktree whose setup died with the background service free to be archived', async () => {
    let worktreeId = '';
    await runApp(service, async (app) => {
      await service.holdFiles();
      worktreeId = await app.createWorktree();
      await untilFiles(worktreeId, 'arriving');
      await sendBoth(app);
      await expect(app.archiveWorktree()).rejects.toThrow(SETTING_UP);
      await app.quit();
    });
    await service.crash();
    await service.start();
    await runApp(service, async (app) => {
      app.openWorktree(worktreeId);
      await untilWithin(
        'the waiting messages to end',
        async () => (await app.waiting(CHAT)).length === 0,
      );
      expect((await service.worktree(worktreeId)).setupPhase).toBe(
        'git-pending',
      );
      const answer = await app.archiveWorktree({ gitRunsApart: true }).then(
        () => 'archived',
        (error: unknown) => String(error),
      );
      expect(answer).not.toContain(SETTING_UP);
      await service.releaseFiles();
      expect(service.prompts).toEqual([]);
    });
  });

  it.each([
    ['after', false],
    ['before', true],
  ])(
    'stays in the chat with the reason when the worktree is archived before git has made its folder, and restored %s the old setup ends',
    (_when, restoresFirst) =>
      runApp(service, async (app) => {
        await service.holdFiles();
        await untilFiles(await app.createWorktree(), 'arriving');
        const archivedId = await app.createWorktree();
        expect(await service.filesOf(archivedId)).toBe('no folder');
        await sendBoth(app);
        await app.archiveWorktree({ gitRunsApart: true });
        const { routeOperationList } =
          await import('../lib/daemon-operation-list-route');
        const setupStatus = async (): Promise<OperationStatus | undefined> => {
          const page = await routeOperationList({
            scope: { workspaceId: SCOPE.projectId, worktreeId: archivedId },
            kinds: [WORKTREE_CREATE_SETUP_OPERATION_KIND],
          });
          return page?.items[0]?.status;
        };
        expect(await setupStatus()).toBe('running');
        const finishSetup = async (): Promise<void> => {
          await service.releaseFiles();
          await until('the old setup to end', async () => {
            const status = await setupStatus();
            return status && isTerminalOperationStatus(status);
          });
        };
        if (restoresFirst) {
          await Promise.all([
            app.restoreWorktree(archivedId),
            delay(2_000).then(finishSetup),
          ]);
        } else {
          await finishSetup();
          await app.restoreWorktree(archivedId);
        }
        const said = await texts(app);
        expect(archivedInOrder(said)).toEqual(ARCHIVED_IN_ORDER);
        expect(service.prompts).toEqual([]);
        expect(await app.waiting(CHAT)).toEqual([]);
        await send(app, 'third');
        await until('the third answer', async () =>
          (await texts(app)).includes('Finished third'),
        );
        expect(service.prompts).toEqual(['third']);
      }),
  );

  it('runs once when only the app closes during the setup', async () => {
    let worktreeId = '';
    await runApp(service, async (app) => {
      await service.holdFiles();
      worktreeId = await app.createWorktree();
      await untilFiles(worktreeId, 'arriving');
      await sendBoth(app);
      await app.quit();
    });
    await service.releaseFiles();
    await untilFiles(worktreeId, 'there');
    await runApp(service, async (app) => {
      app.openWorktree(worktreeId);
      await answeredWithFiles(app);
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'closes',
      (): Promise<unknown> => Promise.allSettled([service.stop('app-quit')]),
    ],
    ['is killed', (): Promise<unknown> => service.crash()],
  ])(
    'stays in the chat with the reason when the background service %s too',
    async (how, end) => {
      let worktreeId = '';
      await runApp(service, async (app) => {
        await service.holdFiles();
        worktreeId = await app.createWorktree();
        await untilFiles(worktreeId, 'arriving');
        await sendBoth(app);
        await app.quit();
      });
      await end();
      await service.start();
      service.finishAnswers();
      await runApp(service, async (app) => {
        app.openWorktree(worktreeId);
        await untilWithin(
          'the waiting messages to end',
          async () => (await app.waiting(CHAT)).length === 0,
        );
        await service.releaseFiles();
        await delay(3_000);
        const said = await texts(app);
        expect(said).toEqual(
          expect.arrayContaining(['Question of first', 'Question of second']),
        );
        expect(said.join('\n')).toContain(UNFINISHED);
        expect(service.prompts).toEqual([]);
        if (how !== 'is killed') return;
        await service.completeFolder(worktreeId);
        expect(await service.filesOf(worktreeId)).toBe('there');
        await expect(app.repairWorktree()).rejects.toThrow(
          'The worktree repair may have completed.',
        );
        expect(await service.worktree(worktreeId)).toMatchObject({
          setupPhase: 'git-pending',
          creation: { state: 'recovery-required', phase: 'git-setup' },
        });
        await expect(send(app, 'third')).rejects.toMatchObject({
          name: 'SendGivenBackError',
          message: UNFINISHED,
        });
        expect(service.prompts).toEqual([]);
      });
    },
  );
});

describe('Archive check of a chat whose message never started', () => {
  it.each([
    ['failed, with a turn left over', 'failed', {}, false],
    ['streaming', 'streaming', {}, true],
    [
      'failed, with a turn that still runs',
      'failed',
      { turn: { current: { id: 'run-1' } } },
      true,
    ],
  ] as const)(
    'an archive check of a chat that is %s',
    (_what, status, extra, unsettled) => {
      const indexes = {
        live: {
          tabs: [],
          runtimeByChatId: {
            [CHAT]: {
              status,
              queuedMessageIds: [],
              activeTurn: { userMessageId: 'm-1', startedAt: 1 },
              ...extra,
            },
          },
        },
        archive: { archived: [] },
      } as unknown as Parameters<typeof hasUnsettledArchiveRuntime>[0];
      expect(hasUnsettledArchiveRuntime(indexes)).toBe(unsettled);
    },
  );
});
