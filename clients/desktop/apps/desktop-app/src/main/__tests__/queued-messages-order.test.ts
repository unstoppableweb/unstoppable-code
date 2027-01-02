import { setTimeout as delay } from 'node:timers/promises';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type * as RefusalModule from '../agent-runs/background-service-refusal';
import type * as OwnerModule from '../canopy-runtime/electron-daemon-owner';
import { settleQueuedChatCommands } from '../lifecycle/chat-state-quit-drain';
import { openApp, type App } from './helpers/queued-messages-app';
import {
  daemonBundle,
  openDaemon,
  until,
  type Daemon,
} from './helpers/queued-messages-daemon';

jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: () => void; clear: () => void } => ({
    mark: () => undefined,
    clear: () => undefined,
  }),
}));
jest.mock('../agent-runs/background-service-refusal', () => ({
  ...jest.requireActual<typeof RefusalModule>(
    '../agent-runs/background-service-refusal',
  ),
  assertBackgroundServiceReachable: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../canopy-runtime/electron-daemon-owner', () => ({
  ...jest.requireActual<typeof OwnerModule>(
    '../canopy-runtime/electron-daemon-owner',
  ),
  unservedTurnBilling: (): Promise<undefined> => Promise.resolve(undefined),
}));

const WORDS = ['one', 'two', 'three'] as const;
const IN_ORDER = ['first', ...WORDS];
const STALL_MS = 600;
const CASE_LIMIT_MS = 60_000;
const EARLIER_TAKES_MS: Readonly<Record<string, number>> = {
  one: 200,
  two: 100,
};
const WAIT_LIMIT_MS = 60_000;
const QUIT_LIMIT_MS = 5_000;
const SENT_BEFORE_QUIT_MS = 1_500;
const SLOW_AFTER_QUIT_MS = 200;
const QUIT_PLACE_LIMIT_MS = 1_000;
const SEND_CHECKS_MS: readonly number[] = [3_000, 8_000];
const SLOW_MACHINE = 5;
const SHORT_LIMITS_MS: Readonly<Record<number, number>> = {
  3_000: 150,
  15_000: 300,
};

describe('messages sent behind a turn that has not ended', () => {
  let daemon: Daemon;
  let app: App;
  let slowerChecks: { mockRestore(): void };

  beforeAll(async () => {
    await daemonBundle();
    daemon = await openDaemon();
    process.env.CANOPY_DATA_DIR = daemon.dataRoot;
    resetResolvedCanopyDataDirForTests();
    await daemon.start();
    app = await openApp(daemon);
  }, 120_000);

  const slowerWhenEarlier: App['handOver'] = async (id, forward) => {
    await delay(EARLIER_TAKES_MS[id.split('-').at(-1) ?? ''] ?? 0);
    return forward();
  };

  beforeEach(() => {
    app.handOver = slowerWhenEarlier;
    const limit = AbortSignal.timeout.bind(AbortSignal);
    slowerChecks = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        limit(SEND_CHECKS_MS.includes(ms) ? ms * SLOW_MACHINE : ms),
      );
  });

  afterEach(() => {
    slowerChecks.mockRestore();
  });

  afterAll(async () => {
    daemon.thaw();
    await app.close();
    await daemon.close();
  });

  const press = (chat: string, word: string, more = ''): Promise<unknown> =>
    app.press(chat, `${chat}-${word}`, `message ${word}${more}`);

  const answers = async (chat: string): Promise<string[]> =>
    (await app.messages(chat)).flatMap(({ blocks }) =>
      blocks.flatMap((block) =>
        block.type === 'text' && block.text.startsWith('Answer to ')
          ? [block.text.slice('Answer to '.length)]
          : [],
      ),
    );

  const startFirst = async (chat: string, runs: boolean): Promise<void> => {
    await app.createChat(chat);
    if (!runs) daemon.holdStarts();
    const first = press(chat, 'first', runs ? ' stays busy' : '');
    first.catch(() => undefined);
    await until(
      `${chat} to begin`,
      async () =>
        (await daemon.statuses())[chat] === (runs ? 'streaming' : 'starting'),
    );
  };

  const stall = (): void => {
    daemon.freeze();
    setTimeout(() => daemon.thaw(), STALL_MS);
  };

  const shortenLimits = (waitLimitMs: number): (() => void) => {
    const { setTimeout: wait } = globalThis;
    const shortened = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((run: () => void, ms = 0) =>
        wait(
          run,
          ms === WAIT_LIMIT_MS ? waitLimitMs : (SHORT_LIMITS_MS[ms] ?? ms),
        ),
      );
    return () => shortened.mockRestore();
  };

  const holdQuitLimitsWhileSaving = (): {
    save: (run: () => Promise<unknown>) => Promise<unknown>;
    restore: () => void;
  } => {
    const { setTimeout: wait } = globalThis;
    const now = performance.now.bind(performance);
    const held = new Set<() => void>();
    let saving = 0;
    let heldSince = 0;
    let heldMs = 0;
    const spies: { mockRestore(): void }[] = [
      jest
        .spyOn(performance, 'now')
        .mockImplementation(() => (saving > 0 ? heldSince : now()) - heldMs),
      jest
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((run: () => void, ms = 0) =>
          wait(() => {
            if (ms === QUIT_PLACE_LIMIT_MS && saving > 0) held.add(run);
            else run();
          }, ms),
        ),
    ];
    return {
      save: async (run) => {
        if (saving === 0) heldSince = now();
        saving += 1;
        try {
          return await run();
        } finally {
          saving -= 1;
          if (saving === 0) {
            heldMs += now() - heldSince;
            for (const giveUp of held) giveUp();
            held.clear();
          }
        }
      },
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  };

  const ranOnce = async (
    chat: string,
    expected: readonly string[],
  ): Promise<void> => {
    daemon.releaseStarts();
    await until(
      `${chat} to end`,
      async () =>
        (await answers(chat)).length >= expected.length &&
        !['starting', 'streaming'].includes((await daemon.statuses())[chat]),
    );
    expect(await answers(chat)).toEqual(expected);
  };

  it.each([
    ['starts', 'starting', false],
    ['works', 'working', true],
  ])(
    'run once each in the order they were sent when core-daemon stalls while the first %s',
    async (_name, chat, runs) => {
      await startFirst(chat, runs);
      stall();
      await Promise.all(WORDS.map((word) => press(chat, word)));
      await ranOnce(chat, IN_ORDER);
    },
    CASE_LIMIT_MS,
  );

  it(
    'keep their order when Stop ends the turn before them',
    async () => {
      const chat = 'stopped';
      await startFirst(chat, true);
      stall();
      const sends = WORDS.map((word) => press(chat, word));
      await delay(STALL_MS / 2);
      await app.stop(chat);
      await Promise.all(sends);
      await ranOnce(chat, WORDS);
    },
    CASE_LIMIT_MS,
  );

  it(
    'go on in order without one that could not be handed over',
    async () => {
      const chat = 'refused';
      await startFirst(chat, false);
      app.handOver = (id, forward): unknown =>
        id.endsWith('-one')
          ? Promise.reject(new Error('It did not arrive'))
          : slowerWhenEarlier(id, forward);
      const [one, ...others] = WORDS.map((word) => press(chat, word));
      await expect(one).rejects.toThrow();
      await Promise.all(others);
      await ranOnce(chat, ['first', 'two', 'three']);
    },
    CASE_LIMIT_MS,
  );

  it(
    'run once when the answer to one is lost and it is sent again',
    async () => {
      const chat = 'lost-answer';
      await startFirst(chat, false);
      let lost = false;
      app.handOver = async (id, forward): Promise<unknown> => {
        const answer = await slowerWhenEarlier(id, forward);
        if (lost || !id.endsWith('-one')) return answer;
        lost = true;
        throw new CanopyOutcomeUnknownError();
      };
      const [one, ...others] = WORDS.map((word) => press(chat, word));
      await expect(one).rejects.toThrow();
      await press(chat, 'one');
      await Promise.all(others);
      await ranOnce(chat, IN_ORDER);
    },
    CASE_LIMIT_MS,
  );

  it(
    'go on after a while when one gets stuck, which still runs once later',
    async () => {
      const chat = 'stuck';
      await startFirst(chat, false);
      const restoreLimits = shortenLimits(500);
      try {
        const unstuck = Promise.withResolvers<void>();
        app.handOver = async (id, forward): Promise<unknown> => {
          if (id.endsWith('-one')) await unstuck.promise;
          return slowerWhenEarlier(id, forward);
        };
        const [one, ...others] = WORDS.map((word) => press(chat, word));
        await Promise.all(others);
        unstuck.resolve();
        await one;
        await ranOnce(chat, ['first', 'two', 'three', 'one']);
      } finally {
        restoreLimits();
      }
    },
    CASE_LIMIT_MS,
  );

  it.each([
    ['Stop names it and still waits when', 'named', true, false],
    ['Stop named it and gave up before', 'given-up', true, true],
    ['Stop named no message and ended before', 'unnamed', false, true],
  ])(
    'treat one that waits behind a stuck one as before: %s that one goes on',
    async (_name, chat, named, stopEndsFirst) => {
      await startFirst(chat, true);
      const restoreLimits = shortenLimits(10_000);
      let answer: unknown;
      try {
        const unstuck = Promise.withResolvers<void>();
        app.handOver = async (id, forward): Promise<unknown> => {
          if (id.endsWith('-one')) await unstuck.promise;
          return slowerWhenEarlier(id, forward);
        };
        const one = press(chat, 'one');
        const two = press(chat, 'two');
        const three = press(chat, 'three');
        await delay(200);
        const stop = app
          .stop(chat, named ? `${chat}-two` : undefined)
          .catch(() => undefined);
        await (stopEndsFirst ? stop : delay(100));
        unstuck.resolve();
        await Promise.all([one, stop]);
        answer = await two;
        await three;
      } finally {
        restoreLimits();
      }
      await delay(300);
      await ranOnce(chat, named ? ['first', 'one', 'three'] : WORDS);
      if (named)
        expect(answer).toMatchObject({
          refusedSend: {
            message: 'The message was stopped before it was sent.',
          },
        });
    },
    CASE_LIMIT_MS,
  );

  it(
    'leave out one that a paired device stopped by name while it waited behind a stuck one',
    async () => {
      const chat = 'paired-stop';
      await startFirst(chat, true);
      const unstuck = Promise.withResolvers<void>();
      app.handOver = async (id, forward): Promise<unknown> => {
        if (id.endsWith('-one')) await unstuck.promise;
        return slowerWhenEarlier(id, forward);
      };
      const sends = WORDS.map((word) => press(chat, word));
      await delay(200);
      const stop = app
        .stopFromPairedDevice(chat, `${chat}-two`)
        .catch(() => undefined);
      await delay(100);
      unstuck.resolve();
      const [, two] = await Promise.all([...sends, stop]);
      await delay(300);
      await ranOnce(chat, ['first', 'one', 'three']);
      expect(two).toMatchObject({
        refusedSend: { message: 'The message was stopped before it was sent.' },
      });
    },
    CASE_LIMIT_MS,
  );

  it(
    'go on behind one from an unknown sender, which is refused without waiting',
    async () => {
      const chat = 'unknown';
      await startFirst(chat, true);
      const unstuck = Promise.withResolvers<void>();
      const handedOver: string[] = [];
      app.handOver = async (id, forward): Promise<unknown> => {
        handedOver.push(id);
        if (id.endsWith('-one')) await unstuck.promise;
        return forward();
      };
      const one = press(chat, 'one');
      const unknown = app.pressFromUnknownSender(chat, `${chat}-unknown`).then(
        () => 'sent',
        () => 'refused',
      );
      const two = press(chat, 'two');
      expect(
        await Promise.race([unknown, delay(3_000).then(() => 'waits')]),
      ).toBe('refused');
      unstuck.resolve();
      await Promise.all([one, two]);
      await ranOnce(chat, ['first', 'one', 'two']);
      expect(handedOver).toEqual([`${chat}-one`, `${chat}-two`]);
    },
    CASE_LIMIT_MS,
  );

  it(
    'are not sent when the account changes while they wait',
    async () => {
      const chat = 'account';
      await startFirst(chat, true);
      const unstuck = Promise.withResolvers<void>();
      const handedOver: string[] = [];
      app.handOver = async (id, forward): Promise<unknown> => {
        const answer = await forward();
        handedOver.push(id);
        if (id.endsWith('-one')) await unstuck.promise;
        return answer;
      };
      const one = press(chat, 'one');
      const two = press(chat, 'two');
      await until('one to be saved', () => handedOver.length > 0);
      await delay(300);
      const restoreAccount = app.changeAccount();
      try {
        unstuck.resolve();
        await one.catch(() => undefined);
        expect(await two).toEqual({ ownerChanged: true });
      } finally {
        restoreAccount();
      }
      await ranOnce(chat, ['first', 'one']);
      expect(handedOver).toEqual([`${chat}-one`]);
    },
    CASE_LIMIT_MS,
  );

  it(
    'are saved behind stuck ones, and in order behind a slow one, when the window closes and the app quits while they wait',
    async () => {
      const chats: Readonly<
        Record<string, { sent: readonly string[]; saved: readonly string[] }>
      > = {
        'quit-stuck': {
          sent: ['stuck', 'two', 'three'],
          saved: ['two', 'three'],
        },
        'quit-stuck-twice': {
          sent: ['stuck', 'stuckb', 'three'],
          saved: ['three'],
        },
        'quit-stuck-often': {
          sent: ['stuck', 'stuckb', 'stuckc', 'stuckd', 'stucke', 'last'],
          saved: ['last'],
        },
        'quit-slow': {
          sent: ['slow', 'two', 'three'],
          saved: ['slow', 'two', 'three'],
        },
      };
      for (const chat of Object.keys(chats)) await startFirst(chat, true);
      let hasQuit = false;
      const handedOver = new Set<string>();
      const quitBegan = Promise.withResolvers<void>();
      const limits = holdQuitLimitsWhileSaving();
      try {
        app.handOver = async (id, forward): Promise<unknown> => {
          handedOver.add(id);
          if (hasQuit || id.includes('-stuck', id.lastIndexOf('-')))
            await new Promise(() => undefined);
          return limits.save(async () => {
            if (id.endsWith('-slow')) {
              await quitBegan.promise;
              await delay(SLOW_AFTER_QUIT_MS);
            }
            return forward();
          });
        };
        for (const [chat, { sent }] of Object.entries(chats))
          for (const word of sent) press(chat, word).catch(() => undefined);
        await delay(SENT_BEFORE_QUIT_MS);
        await until('the first of each chat to be handed over', () =>
          Object.entries(chats).every(([chat, { sent }]) =>
            handedOver.has(`${chat}-${sent[0]}`),
          ),
        );
        app.closeWindow();
        const quitEndsAt = performance.now() + QUIT_LIMIT_MS;
        const quit = settleQueuedChatCommands({
          bestEffort: async (_stage, settle): Promise<void> => {
            const quitLimit = async (): Promise<void> => {
              while (performance.now() < quitEndsAt) await delay(20);
            };
            await Promise.race([settle(), quitLimit()]);
          },
        });
        quitBegan.resolve();
        await quit;
        hasQuit = true;
      } finally {
        limits.restore();
      }

      daemon.releaseStarts();
      const ran: Record<string, readonly string[]> = {};
      for (let tries = 0; tries < 100; tries += 1) {
        for (const chat of Object.keys(chats)) ran[chat] = await answers(chat);
        if (
          Object.entries(chats).every(
            ([chat, { saved }]) => ran[chat].length > saved.length,
          )
        )
          break;
        await delay(100);
      }
      expect(ran).toEqual(
        Object.fromEntries(
          Object.entries(chats).map(([chat, { saved }]) => [
            chat,
            ['first', ...saved],
          ]),
        ),
      );
    },
    CASE_LIMIT_MS,
  );
});
