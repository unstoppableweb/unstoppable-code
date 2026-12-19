/**
 * CAN-9909 W-a1' folder custody golden: Electron main keeps each Claude
 * worker's runtime folder on core-daemon, its single writer, as the launching
 * desktop's proven peer on macOS, Linux and Windows. It sends a launch attempt's UUID
 * and relative file names, never a path it resolved, and has no file
 * fallback: every refusal is typed and nothing is sent.
 */
import type * as RuntimeRoute from '../daemon-claude-worker-runtime-route';

const WORKER = '3b9f0a6e-1c2d-4e5f-8a7b-9c0d1e2f3a4b';
const FOLDER = `/data/canopy/claude-workers/${WORKER}`;

async function route(
  options: {
    readonly platform?: 'darwin' | 'linux' | 'win32' | null;
    readonly latched?: boolean;
    readonly sameRoot?: boolean;
    readonly answer?: (call: RuntimeRoute.ClaudeWorkerRuntimeCall) => unknown;
  } = {},
): Promise<{
  readonly custody: RuntimeRoute.ClaudeWorkerRuntimeCustody;
  readonly sent: RuntimeRoute.ClaudeWorkerRuntimeCall[];
}> {
  const { createDaemonClaudeWorkerRuntimeRoute } =
    await import('../daemon-claude-worker-runtime-route');
  const sent: RuntimeRoute.ClaudeWorkerRuntimeCall[] = [];
  const answer = (call: RuntimeRoute.ClaudeWorkerRuntimeCall): unknown => {
    if (options.answer) return options.answer(call);
    switch (call.operation) {
      case 'core.agent.claudeWorkerRuntime.create':
        return { runtimeDir: FOLDER };
      case 'core.agent.claudeWorkerRuntime.write':
        return { written: call.params.files.length };
      case 'core.agent.claudeWorkerRuntime.remove':
        return {};
    }
  };
  const custody = createDaemonClaudeWorkerRuntimeRoute({
    platform: options.platform === undefined ? 'darwin' : options.platform,
    reachable: () => options.latched !== true,
    daemonDataRoot: () => Promise.resolve('/data/canopy'),
    sameDataRoot: () => Promise.resolve(options.sameRoot !== false),
    send: (call) => {
      sent.push(call);
      return new Promise((resolve) => resolve(answer(call)));
    },
  });
  return { custody, sent };
}

export function registerDaemonClaudeWorkerRuntimeRouteSuite(): void {
  describe("Claude worker runtime folders on core-daemon (CAN-9909 W-a1')", () => {
    it('creates, writes and removes the folder on every desktop platform, Windows included', async () => {
      const { DAEMON_CLAUDE_WORKER_RUNTIME_PLATFORMS } =
        await import('../daemon-claude-worker-runtime-route');
      expect(DAEMON_CLAUDE_WORKER_RUNTIME_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const files = [
        { path: 'canopy-settings.json', content: '{}', mode: 'private' },
        { path: 'bin/caffeinate', content: '#!/bin/sh\n', mode: 'executable' },
      ] as const;
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const { custody, sent } = await route({ platform });
        await expect(custody.create(WORKER)).resolves.toBe(FOLDER);
        await expect(custody.write(WORKER, files)).resolves.toBeUndefined();
        await expect(custody.remove(WORKER)).resolves.toBeUndefined();
        expect(sent).toEqual([
          {
            operation: 'core.agent.claudeWorkerRuntime.create',
            params: { runtimeId: WORKER },
          },
          {
            operation: 'core.agent.claudeWorkerRuntime.write',
            params: { runtimeId: WORKER, files },
          },
          {
            operation: 'core.agent.claudeWorkerRuntime.remove',
            params: { runtimeId: WORKER },
          },
        ]);
      }
    });

    it('refuses before any send: unknown platform, latched daemon, other data root, a bad id or file name', async () => {
      const file = (path: string) =>
        [{ path, content: '', mode: 'private' }] as const;
      for (const [options, call, kind] of [
        [
          { platform: null },
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.create(WORKER),
          'capability_unavailable',
        ],
        [
          { latched: true },
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.remove(WORKER),
          'unavailable',
        ],
        [
          { sameRoot: false },
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.create(WORKER),
          'unavailable',
        ],
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.create('../x'),
          'invalid_argument',
        ],
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.write(WORKER, file('../escape')),
          'invalid_argument',
        ],
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.write(WORKER, file('/etc/passwd')),
          'invalid_argument',
        ],
        // Windows aliases: a trailing dot and a reserved device name.
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.write(WORKER, file('settings.json.')),
          'invalid_argument',
        ],
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.write(WORKER, file('bin/NUL.json')),
          'invalid_argument',
        ],
        [
          {},
          (c: RuntimeRoute.ClaudeWorkerRuntimeCustody): Promise<unknown> =>
            c.write(WORKER, [
              {
                path: 'big.json',
                content: 'x'.repeat(4 * 1024 * 1024 + 1),
                mode: 'private',
              },
            ]),
          'invalid_argument',
        ],
      ] as const) {
        const { custody, sent } = await route(options);
        // Typed, never a bare Error: the worker settles as a launch failure.
        await expect(call(custody)).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: { kind },
        });
        expect(sent).toEqual([]);
      }
    });

    it('surfaces a daemon refusal as sent and an unreadable answer as unavailable', async () => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const refused = await route({
        answer: () => {
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.agent.claudeWorkerRuntime.notFound',
            message: 'The Claude worker folder does not exist.',
            retry: { kind: 'never' },
          });
        },
      });
      await expect(
        refused.custody.write(WORKER, [
          { path: 'transcript-cursor.json', content: '{}', mode: 'private' },
        ]),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.agent.claudeWorkerRuntime.notFound',
        },
      });
      for (const answer of [{ runtimeDir: '' }, { path: FOLDER }, null]) {
        const unreadable = await route({ answer: () => answer });
        await expect(unreadable.custody.create(WORKER)).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.agent.claudeWorkerRuntime.unavailable',
          },
        });
      }
    });
  });
}
