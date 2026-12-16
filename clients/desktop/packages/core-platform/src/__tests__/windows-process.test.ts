import { createWindowsClosureWitness } from '../supervision/windows-closure';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { LocalAuthorityIdentityError } from '../local-authority';
import {
  createWindowsTerminator,
  runWindowsProcess,
  windowsStartTicks,
  windowsTerminationReceipt,
  windowsPrincipal,
  windowsPrincipalObserver,
  windowsPrincipalSid,
  windowsStartIdentity,
  windowsProcessObserver,
  WindowsColdInspectionError,
} from '../supervision/windows-process';

const FILE = 'C:\\trusted\\canopy-process-identity.exe';
const RECEIPT = 'canopy-process-v1 4242 134359142061234569\n';
const ID = 'win32:v1:4242:20261008062326123456';
type Execute = NonNullable<Parameters<typeof runWindowsProcess>[3]>;
function pending(): {
  child: ChildProcess;
  execute: Execute;
  finish: (error?: Error | null, stdout?: string, stderr?: string) => void;
} {
  const child = new ChildProcess();
  jest.spyOn(child, 'kill').mockReturnValue(true);
  let callback: Parameters<Execute>[3] = () => {};
  const execute: Execute = jest.fn((_file, _args, _options, done) => {
    callback = done;
    return child;
  });
  return {
    child,
    execute,
    finish: (error = null, stdout = RECEIPT, stderr = '') =>
      callback(error, stdout, stderr),
  };
}
function close(child: ChildProcess): void {
  child.emit('close', 0, null);
}

it('normalizes integer FILETIME without rounding or losing microseconds', () => {
  for (let remainder = BigInt(0); remainder < BigInt(10); remainder++)
    expect(
      windowsStartIdentity(
        `canopy-process-v1 4242 ${BigInt('134359142061234560') + remainder}\n`,
        4242,
      ),
    ).toBe(ID);
  expect(
    windowsStartIdentity('canopy-process-v1 4242 134359142061234570\r\n', 4242),
  ).toBe(ID.replace(/56$/, '57'));
  for (const [iso, micros] of [
    ['2024-02-29T23:59:59Z', '999999'],
    ['2025-01-01T00:00:00Z', '000001'],
  ]) {
    const ticks =
      (BigInt(Date.parse(iso ?? '') / 1000) + BigInt(11644473600)) *
        BigInt(10000000) +
      BigInt(micros ?? '') * BigInt(10);
    expect(
      windowsStartIdentity(`canopy-process-v1 4242 ${ticks}\n`, 4242),
    ).toBe(`win32:v1:4242:${iso?.replace(/[-T:Z]/g, '')}${micros}`);
  }
});
it('rejects malformed, mismatched, default and unavailable identity receipts', () => {
  for (const text of [
    '',
    'null',
    RECEIPT + RECEIPT,
    RECEIPT.trim(),
    RECEIPT.replace('4242', '7'),
    RECEIPT.replace('4242', '04242'),
    RECEIPT.replace('v1', 'v2'),
    RECEIPT.replace('134359142061234569', '2650467744000000000'),
    RECEIPT.replace('134359142061234569', '-1'),
    ...Array.from({ length: 10 }, (_, n) => `canopy-process-v1 4242 ${n}\n`),
  ])
    expect(windowsStartIdentity(text, 4242)).toBeNull();
});
it('missing, relative, wrong-name and wrong-architecture helpers fail closed', async () => {
  for (const file of [
    '',
    'canopy-process-identity.exe',
    'C:\\trusted\\wrong.exe',
    FILE,
  ])
    await expect(windowsProcessObserver(file)(4242)).rejects.toThrow();
});

describe('Windows helper child lifecycle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
  it('does not spawn pre-aborted work and preserves exact abort reasons', () => {
    const work = pending();
    const reason = new Error('exact');
    expect(() =>
      runWindowsProcess(FILE, 4242, AbortSignal.abort(reason), work.execute),
    ).toThrow(reason);
    expect(work.execute).not.toHaveBeenCalled();
  });
  it('uses fixed bounded exec inputs and waits for successful close', async () => {
    const work = pending();
    const result = runWindowsProcess(FILE, 4242, undefined, work.execute);
    work.finish();
    expect(work.execute).toHaveBeenCalledWith(
      FILE,
      ['4242'],
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 65536,
        env: {},
        cwd: 'C:\\trusted',
      },
      expect.any(Function),
    );
    await expect(
      Promise.race([result, Promise.resolve('pending')]),
    ).resolves.toBe('pending');
    close(work.child);
    await expect(result).resolves.toBe(RECEIPT);
  });
  it.each(['abort', 'timeout', 'error', 'output', 'stderr', 'exit'] as const)(
    '%s retains admission across independent callers until close and consumes late callbacks',
    async (mode) => {
      const works = Array.from({ length: 4 }, pending);
      const controller = new AbortController();
      const reason = new Error('exact reason');
      const results = works.map((work) =>
        runWindowsProcess(FILE, 4242, controller.signal, work.execute).catch(
          (error: unknown) => error,
        ),
      );
      if (mode === 'abort') controller.abort(reason);
      if (mode === 'timeout') await jest.advanceTimersByTimeAsync(4000);
      for (const work of works) {
        if (mode === 'error') work.child.emit('error', new Error('spawn'));
        if (mode === 'output') work.finish(null, 'x'.repeat(65537));
        if (mode === 'stderr') work.finish(null, RECEIPT, 'diagnostic');
        if (mode === 'exit') {
          work.finish(new Error('exit'));
        }
      }
      for (const result of results)
        expect(await result).toEqual(
          mode === 'abort' ? reason : expect.any(Error),
        );
      await expect(
        runWindowsProcess(FILE, 4242, undefined, pending().execute),
      ).rejects.toThrow();
      for (const work of works) {
        work.finish();
        close(work.child);
        work.finish(new Error('late'));
      }
      const retry = pending();
      const result = runWindowsProcess(FILE, 4242, undefined, retry.execute);
      retry.finish();
      close(retry.child);
      await expect(result).resolves.toBe(RECEIPT);
    },
  );
  it('consumes kill errors without retrying a failed termination or releasing admission early', async () => {
    const work = pending();
    const controller = new AbortController();
    const reason = new Error('cancel');
    const kill = jest.spyOn(work.child, 'kill').mockImplementation(() => {
      work.child.emit('error', new Error('kill denied'));
      return false;
    });
    const result = runWindowsProcess(
      FILE,
      4242,
      controller.signal,
      work.execute,
    );
    try {
      controller.abort(reason);
      await expect(result).rejects.toBe(reason);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(() =>
        work.child.emit('error', new Error('late error')),
      ).not.toThrow();
      work.finish();
    } finally {
      close(work.child);
    }
  });
  it('releases admission on synchronous no-child throw and rejects signalled/nonzero close', async () => {
    const execute: Execute = () => {
      throw new Error('spawn');
    };
    for (let i = 0; i < 8; i++)
      await expect(
        runWindowsProcess(FILE, 4242, undefined, execute),
      ).rejects.toThrow();
    for (const [code, signal] of [
      [1, null],
      [null, 'SIGTERM'],
    ]) {
      const work = pending();
      const result = runWindowsProcess(FILE, 4242, undefined, work.execute);
      work.finish();
      work.child.emit('close', code, signal);
      await expect(result).rejects.toThrow();
    }
  });
});

it('bounds helper validation and retains its slot until the no-child tail finishes', async () => {
  jest.useFakeTimers();
  const works = Array.from({ length: 4 }, pending);
  const finishes: Array<() => void> = [];
  const results = works.map((work) =>
    runWindowsProcess(
      FILE,
      4242,
      undefined,
      work.execute,
      () => new Promise<void>((resolve) => finishes.push(resolve)),
    ).catch((error: unknown) => error),
  );
  await jest.advanceTimersByTimeAsync(4000);
  for (const result of results) expect(await result).toEqual(expect.any(Error));
  await expect(
    runWindowsProcess(FILE, 4242, undefined, pending().execute),
  ).rejects.toThrow();
  for (const finish of finishes) finish();
  await jest.advanceTimersByTimeAsync(0);
  for (const work of works) expect(work.execute).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

it('fresh inspectors share admission and successful callback cancellation preserves the exact public reason', async () => {
  const { createProcessInspector } = await import('../supervision/inspect');
  const { NODE_SUPERVISION } = await import('../supervision/shared');
  const controller = new AbortController();
  const reason = new Error('cancel before successful close');
  const works = Array.from({ length: 5 }, pending);
  const inspectors = works.map((work) =>
    createProcessInspector('win32', {
      ...NODE_SUPERVISION,
      kill: () => {},
      windowsProcess: (pid, signal) =>
        runWindowsProcess(FILE, pid, signal, work.execute),
    }),
  );
  const results = inspectors
    .slice(0, 4)
    .map((inspect) =>
      inspect({ pid: 4242, signal: controller.signal }).catch(
        (error: unknown) => error,
      ),
    );
  await expect(inspectors[4]?.({ pid: 4242 })).resolves.toMatchObject({
    state: 'unverifiable',
  });
  expect(works[4]?.execute).not.toHaveBeenCalled();
  works[0]?.finish();
  controller.abort(reason);
  for (const result of results) expect(await result).toBe(reason);
  for (const work of works.slice(0, 4)) {
    work.finish();
    close(work.child);
  }
});

it('closure retains a rejected helper tail and cannot erase it with a later success', async () => {
  const witness = createWindowsClosureWitness();
  const first = pending();
  const second = pending();
  await witness.run(async () => {
    const failed = runWindowsProcess(FILE, 4242, undefined, first.execute);
    first.finish(new Error('failed observation'));
    await expect(failed).rejects.toThrow();
    const successful = runWindowsProcess(FILE, 4242, undefined, second.execute);
    second.finish();
    close(second.child);
    await expect(successful).resolves.toBe(RECEIPT);
  });
  const report = witness.finalize();
  try {
    expect(report.started).toBe(2);
    expect(report.pending).toBe(1);
    expect(witness.accepts(report)).toBe(false);
  } finally {
    close(first.child);
  }
  expect(witness.accepts(report)).toBe(false);
});

it.each(['throw', 'prepare', 'invalid', 'admission'] as const)(
  'closure refuses a pre-launch %s identity failure despite successful helpers',
  async (mode) => {
    const witness = createWindowsClosureWitness();
    const helpers = Array.from(
      { length: mode === 'admission' ? 4 : 1 },
      pending,
    );
    const throws: Execute = () => {
      throw new Error('spawn');
    };
    const execute = mode === 'throw' ? throws : pending().execute;
    const notPe = (): Promise<void> => Promise.reject(new Error('not PE'));
    await witness.run(async () => {
      const works = helpers.map((helper) =>
        runWindowsProcess(FILE, 4242, undefined, helper.execute),
      );
      await expect(
        mode === 'invalid'
          ? windowsProcessObserver('C:\\trusted\\wrong.exe')(4242)
          : runWindowsProcess(
              FILE,
              4242,
              undefined,
              execute,
              mode === 'prepare' ? notPe : undefined,
            ),
      ).rejects.toThrow();
      for (const { finish, child } of helpers) {
        finish();
        close(child);
      }
      for (const work of works) await expect(work).resolves.toBe(RECEIPT);
    });
    const report = witness.finalize();
    expect(report).toMatchObject({ started: helpers.length + 1, pending: 0 });
    expect(witness.accepts(report)).toBe(false);
  },
);

it('closure accepts successful native-helper callback plus original child close', async () => {
  const witness = createWindowsClosureWitness();
  const helper = pending();
  await witness.run(async () => {
    const work = runWindowsProcess(FILE, 4242, undefined, helper.execute);
    helper.finish();
    close(helper.child);
    await expect(work).resolves.toBe(RECEIPT);
  });
  const report = witness.finalize();
  expect(report).toMatchObject({ started: 1, pending: 0, unsafe: false });
  expect(witness.accepts(report)).toBe(true);
});

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';
const PRINCIPAL = `canopy-principal-v1 ${SID}\n`;
const MAX_SID = `S-1-281474976710655${'-4294967295'.repeat(15)}`;
const unavailable = (error: unknown): boolean =>
  error instanceof LocalAuthorityIdentityError &&
  error.code === 'principal_unavailable' &&
  !error.message.includes('S-1') &&
  !error.message.includes('trusted');

it('pins canonical decimal SID receipts at every structural boundary', () => {
  expect(MAX_SID).toHaveLength(184);
  for (const sid of [
    SID,
    'S-1-0',
    'S-1-5',
    'S-1-0-0',
    'S-1-5-18',
    'S-1-4294967296-0',
    'S-1-281474976710655',
    `S-1-5${'-0'.repeat(15)}`,
    MAX_SID,
  ]) {
    expect(windowsPrincipalSid(`canopy-principal-v1 ${sid}\n`)).toBe(sid);
    expect(windowsPrincipalSid(`canopy-principal-v1 ${sid}\r\n`)).toBe(sid);
  }
});
it('rejects noncanonical, out-of-range, duplicate and malformed principal receipts', () => {
  const row = (sid: string): string => `canopy-principal-v1 ${sid}\n`;
  for (const text of [
    '',
    'null',
    RECEIPT,
    PRINCIPAL.trim(),
    `${PRINCIPAL.trim()}\r`,
    PRINCIPAL + PRINCIPAL,
    `${PRINCIPAL}\n`,
    `${PRINCIPAL}${'x'.repeat(300)}`,
    ` ${PRINCIPAL}`,
    PRINCIPAL.replace(' ', '  '),
    PRINCIPAL.replace('\n', ' \n'),
    PRINCIPAL.replace('v1', 'v2'),
    PRINCIPAL.replace('principal', 'process'),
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
      'S-1-5-00',
      'S-1-+5-18',
      'S-1--5-18',
      'S-1-0x5-18',
      'S-1-0x000100000000-0',
      'S-1-5-1e3',
      'S-1-281474976710656',
      'S-1-1000000000000000',
      'S-1-5-4294967296',
      'S-1-5-10000000000',
      `S-1-5${'-0'.repeat(16)}`,
      `${MAX_SID}-0`,
      'S-1-5-1\u00008',
      'S-1-5-\uff11',
      'S-1-5-\u0661',
      'S-1-5-18\u200b',
      'S\u20111-5-18',
    ].map(row),
  ])
    expect(windowsPrincipalSid(text)).toBeNull();
});
it('principal observer refuses untrusted locations and preserves exact pre-launch abort reasons', async () => {
  for (const file of [
    '',
    'canopy-process-identity.exe',
    'C:\\trusted\\wrong.exe',
    `${FILE}\n`,
    FILE,
  ]) {
    const error: unknown = await windowsPrincipalObserver(file)().catch(
      (caught: unknown) => caught,
    );
    expect(unavailable(error)).toBe(true);
  }
  const reason = new Error('exact');
  await expect(
    windowsPrincipalObserver(FILE)(AbortSignal.abort(reason)),
  ).rejects.toBe(reason);
});

describe('Windows principal helper lifecycle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
  it('launches only the fixed token-user mode with PID-mode inputs and waits for close', async () => {
    const work = pending();
    const result = windowsPrincipal(
      runWindowsProcess(FILE, 'token-user', undefined, work.execute),
    );
    work.finish(null, PRINCIPAL);
    expect(work.execute).toHaveBeenCalledWith(
      FILE,
      ['--token-user'],
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 65536,
        env: {},
        cwd: 'C:\\trusted',
      },
      expect.any(Function),
    );
    await expect(
      Promise.race([result, Promise.resolve('pending')]),
    ).resolves.toBe('pending');
    close(work.child);
    await expect(result).resolves.toBe(SID);
  });
  it.each([
    'receipt',
    'pid-receipt',
    'empty',
    'timeout',
    'error',
    'output',
    'stderr',
    'exit',
    'nonzero',
    'signal',
    'abort',
  ] as const)(
    '%s maps to the fixed principal refusal (abort keeps its reason) and keeps admission until close',
    async (mode) => {
      const work = pending();
      const controller = new AbortController();
      const reason = new Error('exact reason');
      const result = windowsPrincipal(
        runWindowsProcess(FILE, 'token-user', controller.signal, work.execute),
        controller.signal,
      ).catch((error: unknown) => error);
      if (mode === 'receipt')
        work.finish(null, PRINCIPAL.replace('-5-', '-05-'));
      if (mode === 'pid-receipt') work.finish(null, RECEIPT);
      if (mode === 'empty') work.finish(null, '');
      if (mode === 'timeout') await jest.advanceTimersByTimeAsync(4000);
      if (mode === 'error') work.child.emit('error', new Error(SID));
      if (mode === 'output') work.finish(null, PRINCIPAL.repeat(4096));
      if (mode === 'stderr') work.finish(null, PRINCIPAL, SID);
      if (mode === 'exit') work.finish(new Error(SID), PRINCIPAL);
      if (mode === 'nonzero' || mode === 'signal') {
        work.finish(null, PRINCIPAL);
        work.child.emit(
          'close',
          mode === 'nonzero' ? 1 : null,
          mode === 'signal' ? 'SIGTERM' : null,
        );
      }
      if (mode === 'abort') controller.abort(reason);
      if (['receipt', 'pid-receipt', 'empty'].includes(mode)) close(work.child);
      const error = await result;
      if (mode === 'abort') expect(error).toBe(reason);
      else expect(unavailable(error)).toBe(true);
      // Every admitted slot is still owned by its child until close.
      const others = Array.from({ length: 3 }, pending);
      const held = others.map((other) =>
        runWindowsProcess(FILE, 'token-user', undefined, other.execute),
      );
      const closedChild = ![
        'timeout',
        'error',
        'output',
        'stderr',
        'exit',
        'abort',
      ].includes(mode);
      const extra = pending();
      const fifth = windowsPrincipal(
        runWindowsProcess(FILE, 'token-user', undefined, extra.execute),
      ).catch((caught: unknown) => caught);
      if (!closedChild) {
        expect(unavailable(await fifth)).toBe(true);
        expect(extra.execute).not.toHaveBeenCalled();
        work.finish();
        close(work.child);
      } else {
        extra.finish(null, PRINCIPAL);
        close(extra.child);
        expect(await fifth).toBe(SID);
      }
      for (const other of others) {
        other.finish(null, PRINCIPAL);
        close(other.child);
      }
      for (const item of held) await expect(item).resolves.toBe(PRINCIPAL);
    },
  );
  it('shares four-child admission across PID and principal modes until each child closes', async () => {
    const works = Array.from({ length: 4 }, pending);
    const results = works.map((work, index) =>
      index % 2
        ? windowsPrincipal(
            runWindowsProcess(FILE, 'token-user', undefined, work.execute),
          )
        : runWindowsProcess(FILE, 4242, undefined, work.execute),
    );
    const extra = pending();
    const refusedPrincipal = windowsPrincipal(
      runWindowsProcess(FILE, 'token-user', undefined, extra.execute),
    ).catch((error: unknown) => error);
    expect(unavailable(await refusedPrincipal)).toBe(true);
    await expect(
      runWindowsProcess(FILE, 4242, undefined, extra.execute),
    ).rejects.toThrow();
    expect(extra.execute).not.toHaveBeenCalled();
    works.forEach((work, index) => {
      work.finish(null, index % 2 ? PRINCIPAL : RECEIPT);
      close(work.child);
    });
    expect(await Promise.all(results)).toEqual([RECEIPT, SID, RECEIPT, SID]);
    const retry = pending();
    const again = windowsPrincipal(
      runWindowsProcess(FILE, 'token-user', undefined, retry.execute),
    );
    retry.finish(null, PRINCIPAL);
    close(retry.child);
    await expect(again).resolves.toBe(SID);
  });
});

it('closure accepts a closed principal child and refuses a pre-launch principal refusal', async () => {
  for (const mode of ['closed', 'invalid'] as const) {
    const witness = createWindowsClosureWitness();
    const helper = pending();
    await witness.run(async () => {
      if (mode === 'invalid') {
        await expect(
          windowsPrincipalObserver('C:\\trusted\\wrong.exe')(),
        ).rejects.toBeInstanceOf(LocalAuthorityIdentityError);
        return;
      }
      const work = windowsPrincipal(
        runWindowsProcess(FILE, 'token-user', undefined, helper.execute),
      );
      helper.finish(null, PRINCIPAL);
      close(helper.child);
      await expect(work).resolves.toBe(SID);
    });
    const report = witness.finalize();
    expect(report).toMatchObject({ started: 1, pending: 0 });
    expect(witness.accepts(report)).toBe(mode === 'closed');
  }
});

describe('Windows proven termination (CAN-9905)', () => {
  const TICKS = '134359142061234560';
  it("names the identity's own creation time, to the microsecond it keeps", () => {
    expect(windowsStartTicks(ID, 4242)).toBe(TICKS);
    expect(
      windowsStartIdentity(`canopy-process-v1 4242 ${TICKS}\n`, 4242),
    ).toBe(ID);
    for (const [iso, micros] of [
      ['2024-02-29T23:59:59Z', '999999'],
      ['1601-01-01T00:00:01Z', '000000'],
    ]) {
      const identity = `win32:v1:4242:${iso?.replace(/[-T:Z]/g, '')}${micros}`;
      const ticks = windowsStartTicks(identity, 4242);
      expect(ticks).not.toBeNull();
      expect(
        windowsStartIdentity(`canopy-process-v1 4242 ${ticks}\n`, 4242),
      ).toBe(identity);
    }
  });
  it('refuses anything but a Windows identity for this PID', () => {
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
      'linux:v1:4242:0b1f6c6e-4d0e-4b7a-9e1c-1234567890ab:123',
    ])
      expect(windowsStartTicks(identity, 4242)).toBeNull();
  });
  it('reads only one pinned termination receipt for this PID', () => {
    expect(
      windowsTerminationReceipt('canopy-terminate-v1 4242 terminated\n', 4242),
    ).toBe('terminated');
    expect(
      windowsTerminationReceipt('canopy-terminate-v1 4242 absent\r\n', 4242),
    ).toBe('absent');
    expect(
      windowsTerminationReceipt('canopy-terminate-v1 4242 not-same\n', 4242),
    ).toBe('not_same');
    expect(
      windowsTerminationReceipt(
        'canopy-terminate-v1 4242 still-running\n',
        4242,
      ),
    ).toBe('still_running');
    for (const text of [
      '',
      'canopy-terminate-v1 4243 terminated\n',
      'canopy-terminate-v1 4242 terminated',
      'canopy-terminate-v1 4242 terminated\ncanopy-terminate-v1 4242 terminated\n',
      'canopy-terminate-v1 4242 not_same\n',
      'canopy-terminate-v2 4242 terminated\n',
      RECEIPT,
    ])
      expect(windowsTerminationReceipt(text, 4242)).toBeNull();
  });
  it('launches only the fixed terminate mode with the PID and creation ticks', async () => {
    jest.useFakeTimers();
    try {
      const work = pending();
      const result = runWindowsProcess(
        FILE,
        { mode: 'terminate', pid: 4242, ticks: TICKS },
        undefined,
        work.execute,
      );
      work.finish(null, 'canopy-terminate-v1 4242 terminated\n');
      expect(work.execute).toHaveBeenCalledWith(
        FILE,
        ['--terminate', '4242', TICKS],
        {
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 65536,
          env: {},
          cwd: 'C:\\trusted',
        },
        expect.any(Function),
      );
      close(work.child);
      await expect(result).resolves.toBe(
        'canopy-terminate-v1 4242 terminated\n',
      );
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
  it("gives a terminate the helper's exit wait before its deadline", async () => {
    jest.useFakeTimers();
    try {
      const work = pending();
      const result = runWindowsProcess(
        FILE,
        { mode: 'terminate', pid: 4242, ticks: TICKS },
        undefined,
        work.execute,
      ).catch((error: unknown) => error);
      jest.advanceTimersByTime(4000);
      await expect(
        Promise.race([result, Promise.resolve('pending')]),
      ).resolves.toBe('pending');
      jest.advanceTimersByTime(4000);
      await expect(result).resolves.toBeInstanceOf(Error);
      close(work.child);
    } finally {
      jest.useRealTimers();
    }
  });
  it('terminates only by the recorded identity and never reads a failure as absent', async () => {
    const native = jest.fn(
      (pid: number): Promise<string> =>
        Promise.resolve(`canopy-terminate-v1 ${pid} not-same\n`),
    );
    const terminate = createWindowsTerminator(native);
    await expect(terminate({ pid: 4242, startIdentity: ID })).resolves.toEqual({
      state: 'not_same',
    });
    expect(native).toHaveBeenCalledWith(4242, TICKS, undefined);
    native.mockClear();
    // A PID alone, or another platform's identity, never reaches the helper.
    for (const startIdentity of [
      '',
      ID.replace('4242', '4243'),
      'linux:v1:4242:x:1',
    ])
      await expect(
        terminate({ pid: 4242, startIdentity }),
      ).resolves.toMatchObject({ state: 'unverifiable' });
    expect(native).not.toHaveBeenCalled();
    native.mockRejectedValueOnce(new Error('helper failed'));
    await expect(
      terminate({ pid: 4242, startIdentity: ID }),
    ).resolves.toMatchObject({ state: 'unverifiable' });
    native.mockResolvedValueOnce('canopy-terminate-v1 4243 terminated\n');
    await expect(
      terminate({ pid: 4242, startIdentity: ID }),
    ).resolves.toMatchObject({ state: 'unverifiable' });
    native.mockResolvedValueOnce('canopy-terminate-v1 4242 terminated\n');
    await expect(terminate({ pid: 4242, startIdentity: ID })).resolves.toEqual({
      state: 'terminated',
    });
    const reason = new Error('exact');
    await expect(
      terminate({
        pid: 4242,
        startIdentity: ID,
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
  });
});

// CAN-10259: a File query on a foreign handle can wait forever on that object's
// lock (an idle console prompt). The helper bounds it and refuses with a typed
// receipt that names the process; anything malformed stays an untyped refusal.
it('reads a blocked File query receipt as a typed refusal naming the process', async () => {
  const image = 'C:\\Windows\\System32\\conhost.exe';
  const hex = Array.from(image, (char) =>
    char.charCodeAt(0).toString(16).padStart(4, '0'),
  ).join('');
  const ticks = '00134359142061234569';
  const receipt = `canopy-cold-handle-blocked-v1 4242 ${ticks} final-path 13654 ${hex}\nclose ${image} (pid 4242) and retry\n`;
  const refuse = async (stderr: string): Promise<unknown> => {
    const work = pending();
    const result = runWindowsProcess(
      FILE,
      { mode: 'cold-snapshot', pid: 4242 },
      undefined,
      work.execute,
    ).catch((error: unknown) => error);
    work.finish(
      Object.assign(new Error('helper exited 1'), { code: 1 }),
      'canopy-cold-v1\n',
      stderr,
    );
    close(work.child);
    return result;
  };
  const typed = await refuse(receipt);
  expect(typed).toBeInstanceOf(WindowsColdInspectionError);
  expect(typed).toMatchObject({
    reason: 'handle-blocked',
    stage: 'final-path',
    pid: 4242,
    image,
    startIdentity: `win32:v1:4242:${ticks}`,
    message: `close ${image} (pid 4242) and retry`,
    elapsedMs: 13654,
  });
  for (const malformed of [
    receipt.replace('final-path', 'image-name'),
    receipt.replace(' 13654 ', ' 0 '),
    receipt.replace(' 13654 ', ' 123456 '),
    receipt.replace(` ${ticks} `, ' 00000000000000000009 '),
    receipt.replace('\nclose', 'close'),
    receipt + receipt,
  ]) {
    const error = await refuse(malformed);
    expect(error).not.toBeInstanceOf(WindowsColdInspectionError);
    expect(String(error)).toContain('Windows process observation unavailable');
  }
});

// CAN-10259: the helper exits right after its receipt; if that exit lags past
// the caller's 30 s deadline, the receipt already read is still the refusal.
it('reads a blocked File query receipt written before the deadline as the refusal', async () => {
  jest.useFakeTimers();
  try {
    const image =
      'C:\\Program Files\\Microsoft OneDrive\\OneDrive.Sync.Service.exe';
    const hex = Array.from(image, (char) =>
      char.charCodeAt(0).toString(16).padStart(4, '0'),
    ).join('');
    const receipt = `canopy-cold-handle-blocked-v1 19792 00134359142061234569 file-type 24000 ${hex}\n`;
    const deadline = async (written: string): Promise<unknown> => {
      const work = pending();
      const stderr = new PassThrough();
      work.child.stderr = stderr;
      const result = runWindowsProcess(
        FILE,
        { mode: 'cold-snapshot', pid: 4242 },
        undefined,
        work.execute,
      ).catch((error: unknown) => error);
      if (written) stderr.write(written);
      await jest.advanceTimersByTimeAsync(30_000);
      const error = await result;
      close(work.child);
      return error;
    };
    await expect(deadline(receipt)).resolves.toMatchObject({
      reason: 'handle-blocked',
      pid: 19792,
      image,
      stage: 'file-type',
      elapsedMs: 24000,
    });
    // The helper writes the close-and-retry line after the receipt; the
    // deadline can land while that line is still partial.
    await expect(
      deadline(`${receipt}close ${image} (pid 19792) and re`),
    ).resolves.toMatchObject({ reason: 'handle-blocked', pid: 19792 });
    for (const written of ['', receipt.slice(0, -1), receipt + receipt])
      expect(String(await deadline(written))).toContain(
        'helper code=ETIMEDOUT',
      );
  } finally {
    jest.useRealTimers();
  }
});

// CAN-10259: helper validation can be slow; the helper still gets its whole
// 30 s after spawn to write the receipt, as its 24 s budget starts there too.
it('starts the cold helper deadline at spawn, after a slow validation', async () => {
  jest.useFakeTimers();
  try {
    const image =
      'C:\\Program Files\\Microsoft OneDrive\\OneDrive.Sync.Service.exe';
    const hex = Array.from(image, (char) =>
      char.charCodeAt(0).toString(16).padStart(4, '0'),
    ).join('');
    const work = pending();
    const stderr = new PassThrough();
    work.child.stderr = stderr;
    const result = runWindowsProcess(
      FILE,
      { mode: 'cold-snapshot', pid: 4242 },
      undefined,
      work.execute,
      () => new Promise<void>((resolve) => setTimeout(resolve, 20_000)),
    ).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(work.execute).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(11_000);
    stderr.write(
      `canopy-cold-handle-blocked-v1 19792 00134359142061234569 file-type 24000 ${hex}\n`,
    );
    await jest.advanceTimersByTimeAsync(19_000);
    await expect(result).resolves.toMatchObject({
      reason: 'handle-blocked',
      pid: 19792,
      stage: 'file-type',
    });
    close(work.child);
  } finally {
    jest.useRealTimers();
  }
});
