/**
 * CAN-9909 delegated command output spools golden: Electron main keeps a
 * delegated Codex run's command output on core-daemon, the spools' single
 * writer, as the launching desktop's proven peer on macOS, Linux and
 * Windows. The run keeps its DelegationCommandSpools owner, but each call
 * sends a generation UUID and a command key, never a path, and has no file
 * fallback: every refusal is typed.
 */
import type * as SpoolRoute from '../daemon-command-spool-route';

const GENERATION = '3b9f0a6e-1c2d-4e5f-8a7b-9c0d1e2f3a4b';
const CHUNK = 512 * 1024;

/** A daemon stand-in with the served operations' observable contract. */
function fakeDaemon(): {
  readonly answer: (call: SpoolRoute.CommandSpoolCall) => unknown;
  readonly staged: Map<string, string>;
} {
  const staged = new Map<string, string>();
  const id = (params: { generation: string; key?: string }): string =>
    `${params.generation}:${params.key ?? ''}`;
  return {
    staged,
    answer: (call) => {
      switch (call.operation) {
        case 'core.agent.commandSpool.acquire':
          if (!staged.has(id(call.params))) staged.set(id(call.params), '');
          return {};
        case 'core.agent.commandSpool.append':
          staged.set(
            id(call.params),
            `${staged.get(id(call.params)) ?? ''}${call.params.text}`,
          );
          return {};
        case 'core.agent.commandSpool.read': {
          const whole = staged.get(id(call.params)) ?? '';
          return {
            text: whole.slice(call.params.offset, call.params.offset + CHUNK),
            length: whole.length,
          };
        }
        case 'core.agent.commandSpool.discard':
          staged.delete(id(call.params));
          return {};
        case 'core.agent.commandSpool.close':
          for (const key of staged.keys())
            if (key.startsWith(`${call.params.generation}:`))
              staged.delete(key);
          return {};
      }
    },
  };
}

async function route(
  options: {
    readonly platform?: 'darwin' | 'linux' | 'win32' | null;
    readonly latched?: boolean;
    readonly sameRoot?: boolean;
    readonly answer?: (call: SpoolRoute.CommandSpoolCall) => unknown;
    readonly coalesce?: SpoolRoute.CommandSpoolCoalescing;
  } = {},
): Promise<{
  readonly calls: SpoolRoute.CommandSpoolCalls;
  readonly sent: SpoolRoute.CommandSpoolCall[];
  readonly staged: Map<string, string>;
  readonly owner: () => Promise<
    ReturnType<typeof SpoolRoute.createDaemonBackedCommandSpools>
  >;
}> {
  const { createDaemonCommandSpoolRoute, createDaemonBackedCommandSpools } =
    await import('../daemon-command-spool-route');
  const daemon = fakeDaemon();
  const sent: SpoolRoute.CommandSpoolCall[] = [];
  const calls = createDaemonCommandSpoolRoute({
    platform: options.platform === undefined ? 'darwin' : options.platform,
    reachable: () => options.latched !== true,
    daemonDataRoot: () => Promise.resolve('/data/canopy'),
    sameDataRoot: () => Promise.resolve(options.sameRoot !== false),
    send: (call) => {
      sent.push(call);
      return new Promise((resolve) =>
        resolve((options.answer ?? daemon.answer)(call)),
      );
    },
  });
  return {
    calls,
    sent,
    staged: daemon.staged,
    owner: () =>
      Promise.resolve(
        createDaemonBackedCommandSpools(calls, GENERATION, options.coalesce),
      ),
  };
}

export function registerDaemonCommandSpoolRouteSuite(): void {
  describe('delegated command output spools on core-daemon (CAN-9909)', () => {
    it('stages, reads once and removes output through the daemon on every desktop platform, Windows included', async () => {
      const { DAEMON_COMMAND_SPOOL_PLATFORMS } =
        await import('../daemon-command-spool-route');
      expect(DAEMON_COMMAND_SPOOL_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const { sent, staged, owner } = await route({ platform });
        const spools = await owner();
        // Construction sends nothing.
        expect(sent).toEqual([]);
        const spool = await spools.acquire('cmd-1');
        // A live key answers the same spool, with no second acquire.
        expect(await spools.acquire('cmd-1')).toBe(spool);
        await spool.append('part-1-');
        await spool.append('');
        await spool.append('part-2');
        const read = spool.read();
        // Read once: a repeat answers the same promise.
        expect(spool.read()).toBe(read);
        await expect(read).resolves.toBe('part-1-part-2');
        await spool.discard();
        await spool.discard();
        await spools.close();
        await spools.close();
        expect(staged.size).toBe(0);
        expect(sent).toEqual([
          {
            operation: 'core.agent.commandSpool.acquire',
            params: { generation: GENERATION, key: 'cmd-1' },
          },
          // Both deltas go in one append, flushed before the read.
          {
            operation: 'core.agent.commandSpool.append',
            params: {
              generation: GENERATION,
              key: 'cmd-1',
              text: 'part-1-part-2',
            },
          },
          {
            operation: 'core.agent.commandSpool.read',
            params: { generation: GENERATION, key: 'cmd-1', offset: 0 },
          },
          {
            operation: 'core.agent.commandSpool.discard',
            params: { generation: GENERATION, key: 'cmd-1' },
          },
          {
            operation: 'core.agent.commandSpool.close',
            params: { generation: GENERATION },
          },
        ]);
        // No call names a path.
        expect(JSON.stringify(sent)).not.toMatch(/[\\/]/);
      }
    });

    it('splits large output into bounded appends and pages it back exactly', async () => {
      const { sent, owner } = await route();
      const spools = await owner();
      const spool = await spools.acquire('cmd');
      // A surrogate pair straddles the first chunk boundary.
      const text = `${'x'.repeat(CHUNK - 1)}\ud83d\ude00${'y'.repeat(CHUNK + 7)}`;
      await spool.append(text);
      await expect(spool.read()).resolves.toBe(text);
      const appends = sent.filter(
        (call) => call.operation === 'core.agent.commandSpool.append',
      );
      expect(appends).toHaveLength(3);
      for (const call of appends)
        if (call.operation === 'core.agent.commandSpool.append')
          expect(call.params.text.length).toBeLessThanOrEqual(CHUNK);
      expect(
        sent
          .filter((call) => call.operation === 'core.agent.commandSpool.read')
          .map((call) =>
            call.operation === 'core.agent.commandSpool.read'
              ? call.params.offset
              : -1,
          ),
      ).toEqual([0, CHUNK, 2 * CHUNK]);
      await spools.close();
    });

    it('coalesces many deltas into one ordered append, flushed before the read', async () => {
      const { sent, owner } = await route();
      const spools = await owner();
      const spool = await spools.acquire('cmd');
      const deltas = Array.from({ length: 500 }, (_, i) => `line ${i}\n`);
      for (const delta of deltas) await spool.append(delta);
      // Staged in main until the read: nothing but the acquire is sent yet.
      expect(sent.map((call) => call.operation)).toEqual([
        'core.agent.commandSpool.acquire',
      ]);
      await expect(spool.read()).resolves.toBe(deltas.join(''));
      expect(sent.map((call) => call.operation)).toEqual([
        'core.agent.commandSpool.acquire',
        'core.agent.commandSpool.append',
        'core.agent.commandSpool.read',
      ]);
      await spools.close();
    });

    it('flushes at the size threshold and after the idle delay, in order', async () => {
      const { sent, staged, owner } = await route({
        coalesce: { flushCodeUnits: 10, flushDelayMs: 5 },
      });
      const spools = await owner();
      const spool = await spools.acquire('cmd');
      const appended = (): string[] =>
        sent.flatMap((call) =>
          call.operation === 'core.agent.commandSpool.append'
            ? [call.params.text]
            : [],
        );
      await spool.append('abcdef');
      expect(appended()).toEqual([]);
      // Reaching the threshold sends what is staged before append resolves.
      await spool.append('ghijk');
      expect(appended()).toEqual(['abcdefghijk']);
      // An idle spool flushes after the delay without a read.
      await spool.append('z');
      expect(appended()).toEqual(['abcdefghijk']);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(appended()).toEqual(['abcdefghijk', 'z']);
      expect(staged.get(`${GENERATION}:cmd`)).toBe('abcdefghijkz');
      await expect(spool.read()).resolves.toBe('abcdefghijkz');
      await spools.close();
    });

    it('drops staged output on discard and close without sending it', async () => {
      const { sent, owner } = await route({
        coalesce: { flushCodeUnits: 1_000, flushDelayMs: 5 },
      });
      const spools = await owner();
      const discarded = await spools.acquire('discarded');
      await discarded.append('gone');
      await discarded.discard();
      const open = await spools.acquire('open');
      await open.append('also gone');
      await spools.close();
      // Neither a discard nor a close waits on, or sends, staged text.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        sent.filter(
          (call) => call.operation === 'core.agent.commandSpool.append',
        ),
      ).toEqual([]);
      expect(sent.map((call) => call.operation)).toEqual([
        'core.agent.commandSpool.acquire',
        'core.agent.commandSpool.discard',
        'core.agent.commandSpool.acquire',
        'core.agent.commandSpool.close',
      ]);
    });

    it('closes an owner that never staged anything without a send, and refuses use after close', async () => {
      const { sent, owner } = await route();
      const spools = await owner();
      await spools.close();
      expect(sent).toEqual([]);
      await expect(spools.acquire('cmd')).rejects.toThrow(
        'Command spools are closed',
      );
    });

    it('refuses before any send: unknown platform, latched daemon, other data root, a bad key', async () => {
      for (const [options, key, kind] of [
        [{ platform: null }, 'cmd', 'capability_unavailable'],
        [{ latched: true }, 'cmd', 'unavailable'],
        [{ sameRoot: false }, 'cmd', 'unavailable'],
        [{}, '', 'invalid_argument'],
        [{}, 'cmd\nforged', 'invalid_argument'],
        [{}, 'k'.repeat(1025), 'invalid_argument'],
      ] as const) {
        const { sent, owner } = await route(options);
        const spools = await owner();
        // Typed, never a bare Error, and never a file write in main.
        await expect(spools.acquire(key)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: { kind },
        });
        expect(sent).toEqual([]);
      }
    });

    it('surfaces a daemon refusal as sent, latches a failed spool closed, and reads an unreadable answer as unavailable', async () => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const refusal = new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.agent.commandSpool.unavailable',
        message: "Couldn't stage the command's output.",
        retry: { kind: 'never' },
      });
      const daemon = fakeDaemon();
      const failing = await route({
        answer: (call) => {
          if (call.operation === 'core.agent.commandSpool.append')
            throw refusal;
          return daemon.answer(call);
        },
      });
      const spools = await failing.owner();
      const spool = await spools.acquire('cmd');
      await spool.append('text');
      // The flush before the read fails, and the read surfaces it as sent.
      await expect(spool.read()).rejects.toBe(refusal);
      // The failed spool stays closed; nothing else is sent for it.
      const before = failing.sent.length;
      await expect(spool.append('more')).rejects.toBe(refusal);
      await expect(spool.read()).rejects.toBe(refusal);
      expect(failing.sent).toHaveLength(before);
      await spools.close();

      // A background (idle) flush that fails latches the spool the same way.
      const idle = await route({
        answer: (call) => {
          if (call.operation === 'core.agent.commandSpool.append')
            throw refusal;
          return daemon.answer(call);
        },
        coalesce: { flushCodeUnits: 1_000, flushDelayMs: 1 },
      });
      const idleSpools = await idle.owner();
      const idleSpool = await idleSpools.acquire('cmd');
      await idleSpool.append('text');
      await new Promise((resolve) => setTimeout(resolve, 30));
      await expect(idleSpool.append('more')).rejects.toBe(refusal);
      await expect(idleSpool.read()).rejects.toBe(refusal);
      await idleSpools.close();

      // An unread append reply may have staged its text: never replay it.
      const unreadAppend = await route({ answer: () => null });
      await expect(
        unreadAppend.calls.append(GENERATION, 'cmd', 'text'),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      // Another data root needs a restart, not a repeat.
      const otherRoot = await route({ sameRoot: false });
      await expect(
        otherRoot.calls.acquire(GENERATION, 'cmd'),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });

      for (const answer of [{ text: 'x' }, { ok: true }, null]) {
        const unreadable = await route({ answer: () => answer });
        await expect(
          unreadable.calls.read(GENERATION, 'cmd', 0),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.agent.commandSpool.unavailable',
          },
        });
      }
    });
  });
}
