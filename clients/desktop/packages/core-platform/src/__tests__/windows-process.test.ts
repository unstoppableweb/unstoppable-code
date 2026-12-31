import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { LocalAuthorityIdentityError } from '../local-authority';
import { createWindowsClosureWitness } from '../supervision/windows-closure';
import {
  createWindowsTerminator,
  runWindowsProcess,
  windowsPrincipal,
  windowsPrincipalObserver,
  windowsProcessObserver,
  windowsProcessTerminator,
  windowsStartIdentity,
  windowsStartTicks,
  WindowsColdInspectionError,
} from '../supervision/windows-process';

const FILE = 'C:\\trusted\\canopy-process-identity.exe';
const PID = 4242;
const TICKS = '134359142061234560';
const ID = 'win32:v1:4242:20261008062326123456';
const RECEIPT = `canopy-process-v1 ${PID} ${TICKS}\n`;
const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';
const PRINCIPAL = `canopy-principal-v1 ${SID}\n`;
const terminate = { mode: 'terminate', pid: PID, ticks: TICKS } as const;
const cold = { mode: 'cold-snapshot', pid: PID } as const;

type Execute = NonNullable<Parameters<typeof runWindowsProcess>[3]>;
function helper(): {
  child: ChildProcess;
  kill: jest.SpyInstance;
  execute: jest.MockedFunction<Execute>;
  finish: (stdout: string, stderr?: string, error?: Error) => void;
  close: (code?: number | null, signal?: string) => void;
} {
  const child = new ChildProcess();
  const kill = jest.spyOn(child, 'kill').mockImplementation(() => {
    child.emit('error', new Error('kill denied'));
    return false;
  });
  const execute = jest.fn<ChildProcess, Parameters<Execute>>(() => child);
  return {
    child,
    kill,
    execute,
    finish: (stdout, stderr = '', error) =>
      execute.mock.calls[0]?.[3](error ?? null, stdout, stderr),
    close: (code = 0, signal) => child.emit('close', code, signal ?? null),
  };
}
const caught = (work: Promise<unknown>): Promise<unknown> =>
  work.catch((error: unknown) => error);
const waiting = (work: Promise<unknown>): Promise<unknown> =>
  Promise.race([work, Promise.resolve('waiting')]);
async function works(): Promise<void> {
  const next = helper();
  const result = runWindowsProcess(FILE, PID, undefined, next.execute);
  next.finish(RECEIPT);
  next.close();
  expect(await result).toBe(RECEIPT);
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

describe('telling Windows processes apart', () => {
  it('names a process by when it started, to the microsecond, and back', () => {
    for (const [ticks, identity] of [
      [TICKS, ID],
      ['133537247999999990', 'win32:v1:4242:20240229235959999999'],
      ['133801632000000010', 'win32:v1:4242:20250101000000000001'],
      ['10000000', 'win32:v1:4242:16010101000001000000'],
    ] as const) {
      for (const end of ['\n', '\r\n'])
        expect(
          windowsStartIdentity(`canopy-process-v1 ${PID} ${ticks}${end}`, PID),
        ).toBe(identity);
      expect(windowsStartTicks(identity, PID)).toBe(ticks);
    }
    expect(windowsStartIdentity(RECEIPT.replace('560\n', '569\n'), PID)).toBe(
      ID,
    );
  });

  it('accepts no other receipt or identity', () => {
    for (const text of [
      '',
      'null',
      RECEIPT + RECEIPT,
      RECEIPT.trim(),
      RECEIPT.replace('4242', '7'),
      RECEIPT.replace('4242', '04242'),
      RECEIPT.replace('v1', 'v2'),
      ...['2650467744000000000', '-1', '0', '9'].map((ticks) =>
        RECEIPT.replace(TICKS, ticks),
      ),
    ])
      expect([text, windowsStartIdentity(text, PID)]).toEqual([text, null]);
    for (const identity of [
      '',
      ID.replace('4242', '4243'),
      ID.replace('win32', 'linux'),
      ID.replace('v1', 'v2'),
      `${ID}0`,
      ID.slice(0, -1),
      'win32:v1:4242:20260230062326123456',
      'win32:v1:4242:20261008246026123456',
      'win32:v1:4242:16000101000000000000',
    ])
      expect([identity, windowsStartTicks(identity, PID)]).toEqual([
        identity,
        null,
      ]);
  });
});

const refusedAccount = (error: unknown): boolean =>
  error instanceof LocalAuthorityIdentityError &&
  error.code === 'principal_unavailable' &&
  !/S-1|trusted/.test(error.message);

it('takes the Windows account only from one exact receipt, and never repeats a bad one', async () => {
  const longest = `S-1-281474976710655${'-4294967295'.repeat(15)}`;
  for (const sid of [
    SID,
    'S-1-0',
    'S-1-5-18',
    'S-1-4294967296-0',
    `S-1-5${'-0'.repeat(15)}`,
    longest,
  ])
    for (const end of ['\n', '\r\n'])
      expect(
        await windowsPrincipal(
          Promise.resolve(`canopy-principal-v1 ${sid}${end}`),
        ),
      ).toBe(sid);
  for (const text of [
    '',
    'null',
    RECEIPT,
    PRINCIPAL.trim(),
    PRINCIPAL + PRINCIPAL,
    `${PRINCIPAL}\n`,
    ` ${PRINCIPAL}`,
    PRINCIPAL.replace(' ', '  '),
    PRINCIPAL.replace('\n', ' \n'),
    PRINCIPAL.replace('v1', 'v2'),
    ...[
      '',
      'S-1',
      'S-1-',
      'S-1-5-',
      'S-1-5--18',
      's-1-5-18',
      'S-2-5-18',
      'S-01-5-18',
      'S-1-05-18',
      'S-1-5-018',
      'S-1-+5-18',
      'S-1-0x5-18',
      'S-1-5-1e3',
      'S-1-281474976710656',
      'S-1-5-4294967296',
      `S-1-5${'-0'.repeat(16)}`,
      `${longest}-0`,
      'S-1-5-1\u00008',
      'S-1-5-\uff11',
      'S-1-5-18\u200b',
    ].map((sid) => `canopy-principal-v1 ${sid}\n`),
  ])
    expect([
      text,
      refusedAccount(await caught(windowsPrincipal(Promise.resolve(text)))),
    ]).toEqual([text, true]);
});

it('runs only the shipped helper, and nothing for a caller who already left', async () => {
  jest.useRealTimers();
  for (const file of [
    '',
    'canopy-process-identity.exe',
    'C:\\trusted\\wrong.exe',
    `${FILE}\n`,
    FILE,
  ]) {
    await expect(windowsProcessObserver(file)(PID)).rejects.toThrow();
    await expect(windowsProcessTerminator(file)(PID, TICKS)).rejects.toThrow();
    expect(refusedAccount(await caught(windowsPrincipalObserver(file)()))).toBe(
      true,
    );
  }
  await expect(
    windowsPrincipalObserver(FILE)(AbortSignal.abort('left')),
  ).rejects.toBe('left');
  jest.useFakeTimers();
});

describe('running the Windows helper', () => {
  it.each([
    [PID, ['4242'], 64, 4_000],
    ['token-user', ['--token-user'], 64, 4_000],
    [terminate, ['--terminate', '4242', TICKS], 64, 8_000],
    [cold, ['--cold-snapshot', '4242'], 64 * 1024, 30_000],
  ] as const)(
    'for %j passes no environment, waits for it to close, and limits its time and output',
    async (request, args, kib, deadline) => {
      const good = helper();
      const result = runWindowsProcess(FILE, request, undefined, good.execute);
      expect(good.execute).toHaveBeenCalledWith(
        FILE,
        args,
        {
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: kib * 1024,
          env: {},
          cwd: 'C:\\trusted',
        },
        expect.any(Function),
      );
      good.finish('answer');
      expect(await waiting(result)).toBe('waiting');
      good.close();
      expect(await result).toBe('answer');

      const slow = helper();
      const late = caught(
        runWindowsProcess(FILE, request, undefined, slow.execute),
      );
      await jest.advanceTimersByTimeAsync(deadline - 1);
      expect(await waiting(late)).toBe('waiting');
      await jest.advanceTimersByTimeAsync(1);
      expect(String(await late)).toContain('observation unavailable');
      slow.close();
    },
  );

  it.each<[string, (work: ReturnType<typeof helper>) => unknown]>([
    ['is cancelled', (): undefined => undefined],
    ['times out', (): unknown => jest.advanceTimersByTimeAsync(4_000)],
    ['breaks', ({ child }): unknown => child.emit('error', new Error(SID))],
    ['prints too much', ({ finish }): unknown => finish('x'.repeat(65_537))],
    ['prints a warning', ({ finish }): unknown => finish(PRINCIPAL, SID)],
    ['fails', ({ finish }): unknown => finish(PRINCIPAL, '', new Error(SID))],
  ])(
    'keeps at most four at once, counting one that %s until it has closed',
    async (how, end) => {
      const control = new AbortController();
      const all = Array.from({ length: 4 }, helper);
      const results = all.map(({ execute }, index) => {
        const run = runWindowsProcess(
          FILE,
          index % 2 ? 'token-user' : PID,
          control.signal,
          execute,
        );
        return caught(index % 2 ? windowsPrincipal(run, control.signal) : run);
      });
      all[0]?.finish(RECEIPT);
      if (how === 'is cancelled') control.abort('left');
      for (const work of all) await end(work);
      for (const [index, result] of results.entries()) {
        const error = await result;
        if (how === 'is cancelled') expect(error).toBe('left');
        else if (index % 2) expect(refusedAccount(error)).toBe(true);
        else expect(String(error)).not.toContain(SID);
      }
      for (const { kill } of all) expect(kill).toHaveBeenCalledTimes(1);
      const fifth = helper();
      await expect(
        runWindowsProcess(FILE, PID, undefined, fifth.execute),
      ).rejects.toThrow();
      expect(fifth.execute).not.toHaveBeenCalled();
      for (const work of all) {
        work.finish(RECEIPT);
        work.close();
        work.finish('', '', new Error('late'));
      }
      await works();
    },
  );

  it('frees the place of one that never started or closed with an error', async () => {
    for (let index = 0; index < 5; index += 1) {
      await expect(
        runWindowsProcess(FILE, PID, undefined, () => {
          throw new Error('spawn');
        }),
      ).rejects.toThrow();
      const failed = helper();
      const result = runWindowsProcess(FILE, PID, undefined, failed.execute);
      failed.finish(RECEIPT);
      if (index % 2) failed.close(1);
      else failed.close(null, 'SIGTERM');
      await expect(result).rejects.toThrow();
    }
    await works();
  });

  it('counts one still being checked, and never starts it after the deadline', async () => {
    const checked = Promise.withResolvers<void>();
    const all = Array.from({ length: 4 }, helper);
    const results = all.map(({ execute }) =>
      caught(
        runWindowsProcess(FILE, PID, undefined, execute, () => checked.promise),
      ),
    );
    await jest.advanceTimersByTimeAsync(4_000);
    for (const result of results) expect(await result).toBeInstanceOf(Error);
    await expect(
      runWindowsProcess(FILE, PID, undefined, helper().execute),
    ).rejects.toThrow();
    checked.resolve();
    await jest.advanceTimersByTimeAsync(0);
    for (const { execute } of all) expect(execute).not.toHaveBeenCalled();
    await works();
  });
});

describe('vouching for a run that used the helper', () => {
  const succeed = async (): Promise<void> => {
    const work = helper();
    const result = windowsPrincipal(
      runWindowsProcess(FILE, 'token-user', undefined, work.execute),
    );
    work.finish(PRINCIPAL);
    work.close();
    expect(await result).toBe(SID);
  };
  const notPe = (): Promise<void> => Promise.reject(new Error('not PE'));
  it.each<[string, boolean, () => Promise<unknown>]>([
    ['every helper closed', true, (): Promise<void> => Promise.resolve()],
    [
      'one could not start',
      false,
      (): Promise<string> =>
        runWindowsProcess(FILE, PID, undefined, () => {
          throw new Error('spawn');
        }),
    ],
    [
      'one was not a program',
      false,
      (): Promise<string> =>
        runWindowsProcess(FILE, PID, undefined, helper().execute, notPe),
    ],
    [
      'one was not the shipped helper',
      false,
      (): Promise<string> =>
        windowsProcessObserver('C:\\trusted\\wrong.exe')(PID),
    ],
    [
      'an account check was refused',
      false,
      (): Promise<string> =>
        windowsPrincipalObserver('C:\\trusted\\wrong.exe')(),
    ],
  ])('when %s: %s', async (_case, accepted, act) => {
    const witness = createWindowsClosureWitness();
    await witness.run(async () => {
      expect(await caught(act()).then((error) => !error)).toBe(accepted);
      await succeed();
    });
    expect(witness.accepts(witness.finalize())).toBe(accepted);
  });

  it('never when one failed and was still open at the end, even once it closes', async () => {
    const witness = createWindowsClosureWitness();
    const open = Array.from({ length: 4 }, helper);
    await witness.run(async () => {
      for (const { execute, finish } of open) {
        const failed = runWindowsProcess(FILE, PID, undefined, execute);
        finish('', '', new Error('failed'));
        await expect(failed).rejects.toThrow();
      }
      await expect(
        runWindowsProcess(FILE, PID, undefined, helper().execute),
      ).rejects.toThrow();
    });
    const report = witness.finalize();
    expect(report).toMatchObject({ started: 5, pending: 4 });
    expect(witness.accepts(report)).toBe(false);
    for (const { close } of open) close();
    expect(witness.accepts(report)).toBe(false);
  });
});

it('stops only the exact process recorded, and never reads a failure as stopped', async () => {
  const native = jest.fn<Promise<string>, unknown[]>();
  const stop = createWindowsTerminator(native);
  const target = { pid: PID, startIdentity: ID };
  for (const [answer, state] of [
    ['terminated\n', 'terminated'],
    ['absent\r\n', 'absent'],
    ['not-same\n', 'not_same'],
    ['still-running\n', 'still_running'],
    ['terminated', 'unverifiable'],
    ['not_same\n', 'unverifiable'],
    ['terminated\ncanopy-terminate-v1 4242 terminated\n', 'unverifiable'],
  ]) {
    native.mockResolvedValueOnce(`canopy-terminate-v1 ${PID} ${answer}`);
    expect(await stop(target)).toMatchObject({ state });
  }
  expect(native).toHaveBeenLastCalledWith(PID, TICKS, undefined);
  for (const text of [
    RECEIPT,
    'canopy-terminate-v1 4243 terminated\n',
    'canopy-terminate-v2 4242 terminated\n',
  ]) {
    native.mockResolvedValueOnce(text);
    expect((await stop(target)).state).toBe('unverifiable');
  }
  native.mockRejectedValueOnce(new Error('helper failed'));
  expect((await stop(target)).state).toBe('unverifiable');
  native.mockClear();
  for (const startIdentity of ['', ID.replace('4242', '4243'), 'linux:v1:1'])
    expect((await stop({ pid: PID, startIdentity })).state).toBe(
      'unverifiable',
    );
  await expect(
    stop({ ...target, signal: AbortSignal.abort('left') }),
  ).rejects.toBe('left');
  expect(native).not.toHaveBeenCalled();
});

describe('a check blocked by another program', () => {
  const image = 'C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe';
  const hex = Array.from(image, (char) =>
    char.charCodeAt(0).toString(16).padStart(4, '0'),
  ).join('');
  const ticks = '00134359142061234569';
  const receipt = `canopy-cold-handle-blocked-v1 19792 ${ticks} final-path 13654 ${hex}\n`;
  const advice = `close ${image} (pid 19792) and retry`;
  const blocked = {
    reason: 'handle-blocked',
    stage: 'final-path',
    pid: 19792,
    image,
    startIdentity: `win32:v1:19792:${ticks}`,
    message: advice,
    elapsedMs: 13654,
  };

  it('names the program to close, only from one exact receipt', async () => {
    const refuse = async (stderr: string): Promise<unknown> => {
      const work = helper();
      const result = caught(
        runWindowsProcess(FILE, cold, undefined, work.execute),
      );
      const exited = Object.assign(new Error('exited 1'), { code: 1 });
      work.finish('canopy-cold-v1\n', stderr, exited);
      work.close();
      return result;
    };
    const refusal = await refuse(`${receipt}${advice}\n`);
    expect(refusal).toBeInstanceOf(WindowsColdInspectionError);
    expect(refusal).toMatchObject(blocked);
    for (const malformed of [
      receipt.replace('final-path', 'image-name'),
      receipt.replace(' 13654 ', ' 0 '),
      receipt.replace(' 13654 ', ' 123456 '),
      receipt.replace(ticks, '00000000000000000009'),
      receipt.replace('\n', 'close'),
      receipt + receipt,
    ]) {
      const error = await refuse(malformed);
      expect(error).not.toBeInstanceOf(WindowsColdInspectionError);
      expect(String(error)).toContain(
        'Windows process observation unavailable',
      );
    }
  });

  it('names it at the deadline too, counted from when the helper started', async () => {
    for (const [written, expected] of [
      [receipt, blocked],
      [`${receipt}${advice.slice(0, -3)}`, blocked],
      ['', undefined],
      [receipt.slice(0, -1), undefined],
      [receipt + receipt, undefined],
    ] as const) {
      const work = helper();
      const stderr = new PassThrough();
      work.child.stderr = stderr;
      const result = caught(
        runWindowsProcess(
          FILE,
          cold,
          undefined,
          work.execute,
          () => new Promise((resolve) => setTimeout(resolve, 20_000)),
        ),
      );
      await jest.advanceTimersByTimeAsync(31_000);
      if (written) stderr.write(written);
      await jest.advanceTimersByTimeAsync(18_999);
      expect(await waiting(result)).toBe('waiting');
      await jest.advanceTimersByTimeAsync(1);
      if (expected) expect(await result).toMatchObject(expected);
      else expect(String(await result)).toContain('helper code=ETIMEDOUT');
      work.close();
    }
  });
});
