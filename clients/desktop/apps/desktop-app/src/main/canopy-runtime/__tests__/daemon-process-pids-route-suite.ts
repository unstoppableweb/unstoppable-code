/**
 * CAN-9909 PR A migration golden: Electron main keeps its Claude CLI and
 * Codex app-server PID records on core-daemon, their single writer. The
 * execution engine's registries run unchanged over the daemon-backed store:
 * main lists its previous run, reaps its own orphans, and replaces its own
 * slice with typed records as the launching desktop's proven peer, on macOS,
 * Linux and Windows. It never opens the PID files and has no file fallback.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type * as ClaudeRegistry from '../../agents/claude-process-registry';
import type * as CodexRegistry from '../../codex/app-server-process-registry';

type Platform = 'darwin' | 'linux' | 'win32';

interface Harness {
  readonly claude: typeof ClaudeRegistry;
  readonly codex: typeof CodexRegistry;
  readonly calls: { kind: string; name: string; params: unknown }[];
  readonly callers: unknown[];
}

const MAIN = join(__dirname, '..', '..');
const DATA = '/data/canopy';

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly claudeProcesses?: unknown[];
  readonly appServerPids?: number[];
  /** How many list calls reject before the daemon answers (per registry). */
  readonly failedLists?: Partial<
    Record<'claude_cli' | 'codex_app_server', number>
  >;
}

/**
 * The connection service's session rule (electron-daemon-connection.ts):
 * a caller key's session is reused only for the same owner signal; another
 * owner closes it, which cancels that session's in-flight calls. Calls
 * settle a few milliseconds later, so overlapping startup calls overlap.
 */
interface FakeSession {
  readonly owner: AbortSignal;
  readonly closed: AbortController;
}

type Call = Harness['calls'][number];

interface FakeClient {
  query(name: string, params: { registry: string }): Promise<unknown>;
  instruction(name: string, params: unknown): Promise<{ recordedAtMs: number }>;
}

function settleOn<T>(session: FakeSession, value: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (session.closed.signal.aborted)
        reject(new Error('Desktop connection owner closed the session.'));
      else {
        try {
          resolve(value());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }, 5);
  });
}

function fakeClient(
  options: HarnessOptions,
  calls: Call[],
  session: FakeSession,
): FakeClient {
  const failures = options.failedLists ?? {};
  return {
    query: (name, params) => {
      calls.push({ kind: 'query', name, params });
      return settleOn(session, () => {
        const registry = params.registry as 'claude_cli' | 'codex_app_server';
        if ((failures[registry] ?? 0) > 0) {
          failures[registry] = (failures[registry] ?? 0) - 1;
          throw new Error('core-daemon is unreachable.');
        }
        return registry === 'claude_cli'
          ? {
              registry: 'claude_cli',
              processes: options.claudeProcesses ?? [],
              recordedAtMs: 1,
            }
          : {
              registry: 'codex_app_server',
              pids: options.appServerPids ?? [],
              recordedAtMs: 1,
            };
      });
    },
    instruction: (name, params) =>
      settleOn(session, () => {
        calls.push({ kind: 'instruction', name, params });
        return { recordedAtMs: 2 };
      }),
  };
}

async function harness(options: HarnessOptions): Promise<Harness> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  let current: FakeSession | undefined;
  // One failure budget across sessions, as one daemon would answer.
  const failures = { ...options.failedLists };
  const sharedOptions: HarnessOptions = { ...options, failedLists: failures };
  let client: FakeClient | undefined;
  let loaded: Pick<Harness, 'claude' | 'codex'> | undefined;
  await jest.isolateModulesAsync(async () => {
    const actualPlatform: Record<string, unknown> = jest.requireActual(
      '@canopy/core-platform',
    );
    jest.doMock(
      '@canopy/core-platform',
      (): Record<string, unknown> => ({
        ...actualPlatform,
        hostPlatformOperatingSystem: (): Platform =>
          options.platform ?? 'linux',
      }),
    );
    jest.doMock(
      '../electron-daemon-access',
      (): Record<string, unknown> => ({
        getElectronDaemonFilesContext: (): Promise<{
          authorityId: string;
          canonicalDataRoot: string;
        }> =>
          Promise.resolve({
            authorityId: 'authority-1',
            canonicalDataRoot: options.daemonDataRoot ?? DATA,
          }),
        getElectronDaemonConnections: (): {
          get(
            caller: unknown,
            owner: AbortSignal,
          ): Promise<{ client: FakeClient }>;
        } => ({
          get: (caller, owner) => {
            callers.push(caller);
            if (!current || current.owner !== owner || !client) {
              current?.closed.abort();
              current = { owner, closed: new AbortController() };
              client = fakeClient(sharedOptions, calls, current);
            }
            return Promise.resolve({ client });
          },
        }),
      }),
    );
    jest.doMock(
      '../electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: (): { isLatched(): boolean } => ({
          isLatched: () => options.latched === true,
        }),
      }),
    );
    jest.doMock(
      '../../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: (): string => DATA,
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    jest.doMock(
      '../../lib/process-kill',
      (): Record<string, unknown> => ({
        killChildProcessGroup: jest.fn(),
      }),
    );
    loaded = {
      claude: await import('../../agents/claude-process-registry'),
      codex: await import('../../codex/app-server-process-registry'),
    };
  });
  if (!loaded) throw new Error('registries did not load');
  loaded.claude.resetClaudeProcessRegistryForTests();
  loaded.codex.resetCodexAppServerProcessRegistryForTests();
  return { ...loaded, calls, callers };
}

const record = (
  pid: number,
): { pid: number; startedAtMs: number; executable: string } => ({
  pid,
  startedAtMs: 1_765_000_000_000,
  executable: '/opt/claude/bin/claude',
});

const fakeChild = (pid: number): ChildProcess =>
  ({ pid, exitCode: null, signalCode: null }) as unknown as ChildProcess;

export function registerDaemonProcessPidsRouteSuite(): void {
  describe('Electron main PID records on core-daemon (CAN-9909 PR A)', () => {
    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../../lib/paths');
      jest.dontMock('../../lib/process-kill');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const)
      it(`on ${platform} main reaps its own previous CLIs and replaces only its slice, as the proven peer`, async () => {
        const { claude, calls, callers } = await harness({
          platform,
          claudeProcesses: [record(4242), record(4343)],
        });
        expect(claude.selectDaemonProcessPids(platform)).toBe(true);
        claude.enableClaudeProcessPidPersistence();
        const killed: number[] = [];
        const reaped = await claude.reapStaleClaudeProcesses({
          readProcessIdentity: (pid) =>
            Promise.resolve(
              pid === 4242
                ? {
                    commandLine: '/opt/claude/bin/claude --print',
                    startedAtMs: 1_765_000_000_000,
                  }
                : null,
            ),
          killProcessTree: (pid) => {
            killed.push(pid);
            return Promise.resolve();
          },
        });
        expect(reaped.map(({ pid }) => pid)).toEqual([4242]);
        expect(killed).toEqual([4242]);
        claude.registerHostedClaudeProcess({
          ...record(5151),
          sessionKey: 'chat-1',
        });
        await claude.flushClaudeProcessPidPersistenceForTests();
        expect(calls[0]).toEqual({
          kind: 'query',
          name: 'core.agent.processPids.list',
          params: { registry: 'claude_cli' },
        });
        expect(calls.at(-1)).toEqual({
          kind: 'instruction',
          name: 'core.agent.processPids.replace',
          params: {
            registry: 'claude_cli',
            processes: [{ ...record(5151), sessionKey: 'chat-1' }],
          },
        });
        expect(callers[0]).toMatchObject({
          interfaceKind: 'desktop',
          authorityId: 'authority-1',
          grants: ['core.agent.processPids.host'],
        });
      });

    it('routes the Codex app-server registry the same way', async () => {
      const { codex, calls } = await harness({
        platform: 'win32',
        appServerPids: [888, 999],
      });
      codex.enableCodexAppServerPidPersistence();
      const killed: number[] = [];
      await expect(
        codex.reapStaleCodexAppServerProcesses({
          isCodexAppServerProcess: (pid) => Promise.resolve(pid === 888),
          killProcessTree: (pid) => {
            killed.push(pid);
            return Promise.resolve();
          },
        }),
      ).resolves.toBe(1);
      expect(killed).toEqual([888]);
      codex.registerCodexAppServerProcess(fakeChild(777));
      await codex.flushCodexAppServerPidPersistenceForTests();
      expect(calls.at(-1)).toEqual({
        kind: 'instruction',
        name: 'core.agent.processPids.replace',
        params: { registry: 'codex_app_server', pids: [777] },
      });
    });

    it('overlapping startup lookups of both registries share one session and both reap', async () => {
      const { claude, codex, calls } = await harness({
        claudeProcesses: [record(4242)],
        appServerPids: [888],
      });
      // As index.ts does: both registries enable and sweep at once.
      claude.enableClaudeProcessPidPersistence();
      codex.enableCodexAppServerPidPersistence();
      const killed: number[] = [];
      const kill = (pid: number): Promise<void> => {
        killed.push(pid);
        return Promise.resolve();
      };
      const [claudeReaped, appServers] = await Promise.all([
        claude.reapStaleClaudeProcesses({
          readProcessIdentity: () =>
            Promise.resolve({
              commandLine: '/opt/claude/bin/claude',
              startedAtMs: 1_765_000_000_000,
            }),
          killProcessTree: kill,
        }),
        codex.reapStaleCodexAppServerProcesses({
          isCodexAppServerProcess: () => Promise.resolve(true),
          killProcessTree: kill,
        }),
      ]);
      expect(claudeReaped.map(({ pid }) => pid)).toEqual([4242]);
      expect(appServers).toBe(1);
      expect([...killed].sort((a, b) => a - b)).toEqual([888, 4242]);
      expect(
        calls
          .filter(({ kind }) => kind === 'query')
          .map(({ params }) => params),
      ).toEqual(
        expect.arrayContaining([
          { registry: 'claude_cli' },
          { registry: 'codex_app_server' },
        ]),
      );
    });

    it('a failed lookup never erases the records it could not reap', async () => {
      const { claude, codex, calls } = await harness({
        claudeProcesses: [record(4242)],
        appServerPids: [888],
        failedLists: { claude_cli: 1, codex_app_server: 1 },
      });
      claude.enableClaudeProcessPidPersistence();
      codex.enableCodexAppServerPidPersistence();
      const kill = jest.fn((): Promise<void> => Promise.resolve());
      await claude.reapStaleClaudeProcesses({
        readProcessIdentity: () => Promise.resolve(null),
        killProcessTree: kill,
      });
      await codex.reapStaleCodexAppServerProcesses({
        isCodexAppServerProcess: () => Promise.resolve(true),
        killProcessTree: kill,
      });
      expect(kill).not.toHaveBeenCalled();
      // Every replacement keeps the previous run's records for the next sweep.
      for (const call of calls.filter(({ kind }) => kind === 'instruction')) {
        const params = call.params as {
          registry: string;
          processes?: { pid: number }[];
          pids?: number[];
        };
        if (params.registry === 'claude_cli')
          expect(params.processes?.map(({ pid }) => pid)).toContain(4242);
        else expect(params.pids).toContain(888);
      }
      claude.registerHostedClaudeProcess(record(5151));
      codex.registerCodexAppServerProcess(fakeChild(777));
      await claude.flushClaudeProcessPidPersistenceForTests();
      await codex.flushCodexAppServerPidPersistenceForTests();
      const last = (registry: string): unknown =>
        calls
          .filter(
            (call) =>
              call.kind === 'instruction' &&
              (call.params as { registry: string }).registry === registry,
          )
          .at(-1)?.params;
      expect(last('claude_cli')).toEqual({
        registry: 'claude_cli',
        processes: [record(5151), record(4242)],
      });
      expect(last('codex_app_server')).toEqual({
        registry: 'codex_app_server',
        pids: [777, 888],
      });
    });

    // index.ts can prewarm an app-server while the startup lookup is still
    // in flight: that registration's replacement must wait for the lookup.
    it('a registration during the pending startup lookup never erases the records it could not reap', async () => {
      const { codex, calls } = await harness({
        appServerPids: [888],
        failedLists: { codex_app_server: 1 },
      });
      codex.enableCodexAppServerPidPersistence();
      const kill = jest.fn((): Promise<void> => Promise.resolve());
      const sweep = codex.reapStaleCodexAppServerProcesses({
        isCodexAppServerProcess: () => Promise.resolve(true),
        killProcessTree: kill,
      });
      // The lookup is still pending: register before it settles.
      codex.registerCodexAppServerProcess(fakeChild(777));
      await sweep;
      await codex.flushCodexAppServerPidPersistenceForTests();
      expect(kill).not.toHaveBeenCalled();
      const replacements = calls
        .filter(({ kind }) => kind === 'instruction')
        .map(({ params }) => params as { pids: number[] });
      expect(replacements.length).toBeGreaterThan(0);
      for (const { pids } of replacements) expect(pids).toContain(888);
      expect(replacements.at(-1)).toEqual({
        registry: 'codex_app_server',
        pids: [777, 888],
      });
    });

    it('a registration before any startup lookup keeps the previous run', async () => {
      const { codex, calls } = await harness({ appServerPids: [888] });
      codex.enableCodexAppServerPidPersistence();
      codex.registerCodexAppServerProcess(fakeChild(777));
      await codex.flushCodexAppServerPidPersistenceForTests();
      expect(
        calls
          .filter(({ kind }) => kind === 'instruction')
          .map(({ params }) => params),
      ).toEqual([{ registry: 'codex_app_server', pids: [777, 888] }]);
    });

    it('sends no replacement while the previous run cannot be read', async () => {
      const { claude, calls } = await harness({
        claudeProcesses: [record(4242)],
        failedLists: { claude_cli: 100 },
      });
      claude.enableClaudeProcessPidPersistence();
      await claude.reapStaleClaudeProcesses({
        readProcessIdentity: () => Promise.resolve(null),
        killProcessTree: () => Promise.resolve(),
      });
      claude.registerHostedClaudeProcess(record(5151));
      await claude.flushClaudeProcessPidPersistenceForTests();
      expect(calls.filter(({ kind }) => kind === 'instruction')).toEqual([]);
    });

    it('reaps nothing and sends nothing while the daemon is latched or serves another data root', async () => {
      for (const options of [
        { latched: true },
        { daemonDataRoot: '/elsewhere' },
      ]) {
        const { claude, codex, calls } = await harness({
          ...options,
          claudeProcesses: [record(4242)],
          appServerPids: [888],
        });
        claude.enableClaudeProcessPidPersistence();
        codex.enableCodexAppServerPidPersistence();
        const kill = jest.fn((): Promise<void> => Promise.resolve());
        await expect(
          claude.reapStaleClaudeProcesses({
            readProcessIdentity: () =>
              Promise.resolve({
                commandLine: '/opt/claude/bin/claude',
                startedAtMs: 1_765_000_000_000,
              }),
            killProcessTree: kill,
          }),
        ).resolves.toEqual([]);
        await expect(
          codex.reapStaleCodexAppServerProcesses({
            isCodexAppServerProcess: () => Promise.resolve(true),
            killProcessTree: kill,
          }),
        ).resolves.toBe(0);
        expect(kill).not.toHaveBeenCalled();
        // A failed write is dropped, as a file error was; the next one retries.
        claude.registerHostedClaudeProcess(record(5151));
        await claude.flushClaudeProcessPidPersistenceForTests();
        expect(calls).toEqual([]);
      }
    });

    it('refuses records the protocol refuses, before any send', async () => {
      const { claude, calls } = await harness({});
      expect(() =>
        claude.processPidReplaceParams(
          'codex_app_server',
          JSON.stringify({ version: 1, pids: [0] }),
        ),
      ).toThrow();
      expect(() =>
        claude.processPidReplaceParams(
          'claude_cli',
          JSON.stringify({
            version: 1,
            processes: [{ ...record(1), argv: ['--token'] }],
          }),
        ),
      ).toThrow();
      await expect(
        claude
          .daemonProcessPidStore('claude_cli')
          .write(JSON.stringify({ version: 1, processes: [{ pid: -1 }] })),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    });

    it('main opens no PID file and imports no PID file resolver', () => {
      for (const file of [
        'agents/claude-process-registry.ts',
        'codex/app-server-process-registry.ts',
      ]) {
        const source = readFileSync(join(MAIN, file), 'utf8');
        expect(source).not.toMatch(/node:fs/);
        expect(source).not.toMatch(/PidsFilePath/);
      }
    });

    // Only the persistence moved: Electron main keeps the identity probes and
    // kills of the processes it spawned, which the execution engine's
    // registries run through execFileAsync (ps or PowerShell, taskkill).
    it('main keeps its identity probes and kills in the registries it binds', () => {
      const engine = join(
        MAIN,
        '..',
        '..',
        '..',
        '..',
        'packages/execution-engine/src/node/agent-host/process',
      );
      for (const file of [
        'claude-process-registry.ts',
        'codex-app-server-process-registry.ts',
      ]) {
        const source = readFileSync(join(engine, file), 'utf8');
        expect(source).toMatch(/await execFileAsync\(/);
        expect(source).not.toMatch(/node:fs/);
      }
    });
  });
}
