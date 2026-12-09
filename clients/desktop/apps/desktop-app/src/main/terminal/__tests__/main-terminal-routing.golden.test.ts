import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TerminalClient } from '@canopy/app-core';
import type {
  TerminalAttachResponse,
  TerminalOutputEvent,
  TerminalWindowApi,
  TerminalWindowRouteResponse,
} from '@canopy/desktop-shared/types';
import { createWindowTerminalRouter } from '../../../renderer/src/client/window-terminal-router';
import {
  createPairedTerminalClient,
  routePairedTerminals,
} from '../../../renderer/src/client/paired-terminal-client';
import { createAppError } from '@canopy/protocol/app-errors';
import { setClientAppErrorResolver } from '@canopy/desktop-instrumentation/client';
import { bindTerminalClient } from '@canopy/app-state/terminal';
import { clearPairedComputers } from '../../../renderer/src/lib/paired-teardown';
import {
  startPairedTerminalClose,
  usePairedTerminalCloseRefusals,
} from '../../../renderer/src/stores/chat/paired-computer/terminal-close-refusals';
import {
  clearPairedComputerConnectionState,
  publishPairedComputerConnectionState,
} from '../../../renderer/src/stores/chat/paired-computer/connection-store';
import {
  createTerminalOutputDemand,
  type TerminalOutputDemand,
} from '../output-demand';
import {
  createTerminalWindowAdmission,
  wireTerminalOutputDemand,
  type TerminalWindowAdmission,
  type TerminalWindowAdmissionPort,
  type TerminalWindowContents,
} from '../window-admission';

describe('main terminal routing (CAN-7051)', () => {
  describe('the pre-grant relay', () => {
    // A terminal:window-route grant in flight takes the terminal off main's relay.
    type Call = { operation: string; params: Record<string, unknown> };

    let calls: Call[];
    let admitsWindows: boolean;
    let grantGate: Promise<void> | undefined;

    const contents = (): TerminalWindowContents & EventEmitter => {
      const emitter = new EventEmitter() as TerminalWindowContents &
        EventEmitter;
      Object.assign(emitter, { isDestroyed: () => false });
      return emitter;
    };

    const daemonSession = (): unknown => {
      const controller = new AbortController();
      const client = {
        manifest: {
          has: (): boolean => admitsWindows,
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
        signal: controller.signal,
        instruction: async (
          operation: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => {
          calls.push({ operation, params });
          if (operation === 'core.client.window.issue')
            return {
              ticketId: `ticket-${calls.length}`,
              secret: 'secret',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            };
          if (operation === 'core.client.window.grant') {
            await (grantGate ?? Promise.resolve());
            return { grantId: `grant-${calls.length}` };
          }
          return { revoked: true };
        },
      };
      return {
        client,
        signal: controller.signal,
        lease: {
          register: (
            _name: string,
            listener: (lease: { leaseId: string }, connected: unknown) => void,
          ) => listener({ leaseId: 'lease-1' }, client),
        },
      };
    };

    /** Main's admission and demand, wired the way daemon-terminal-route wires them. */
    const compose = (): {
      admission: TerminalWindowAdmission;
      demand: TerminalOutputDemand;
      changes: (string | undefined)[];
      wants: (terminalId: string) => boolean;
    } => {
      const demand = createTerminalOutputDemand({
        classicListening: () => false,
      });
      let id = 0;
      const wiring = wireTerminalOutputDemand(() => admission, demand);
      const admission = createTerminalWindowAdmission({
        session: () => Promise.resolve(daemonSession()),
        latched: () => false,
        endpointOf: () => ({
          kind: 'socket',
          path: '/tmp/canopyd.sock',
          auth: { secret: 's', dataRootHash: '0'.repeat(64) },
        }),
        terminal: (terminalId: string) => ({
          scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            kind: 'shell',
          },
        }),
        createId: () => `id-${++id}`,
        log: () => undefined,
        granting: wiring.granting,
      } as unknown as TerminalWindowAdmissionPort);
      const changes: (string | undefined)[] = [];
      demand.onChange((terminalId) => changes.push(terminalId));
      const wants = (terminalId: string): boolean =>
        demand.wants(terminalId, wiring.readsDirectly);
      return { admission, demand, changes, wants };
    };

    /** Holds the next window grant until the returned settle runs. */
    const holdGrant = (): ((landed: boolean) => void) => {
      let settle: (landed: boolean) => void = () => undefined;
      grantGate = new Promise<void>((resolve, reject) => {
        settle = (landed): void =>
          landed ? resolve() : reject(new Error('grant refused'));
      });
      return settle;
    };

    const granted = (): boolean =>
      calls.some(({ operation }) => operation === 'core.client.window.grant');

    async function settled(done: () => boolean): Promise<void> {
      for (let turn = 0; turn < 50 && !done(); turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    }

    beforeEach(() => {
      calls = [];
      admitsWindows = true;
      grantGate = undefined;
    });

    it('leaves window admission inert until a window asks, with main relaying what a window asked for', () => {
      const { demand, wants } = compose();
      const window = contents();
      expect(wants('t-1')).toBe(false);
      demand.noteReplayAsked(window, 't-1');
      expect(wants('t-1')).toBe(true);
      expect(calls).toEqual([]);
    });

    it('keeps main relaying to a sender that is not an admitted window', () => {
      const { demand, wants } = compose();
      const sender = {};
      demand.noteReplayAsked(sender, 't-1');
      expect(wants('t-1')).toBe(true);
    });

    it('keeps main relaying when the daemon admits no windows', async () => {
      admitsWindows = false;
      const { admission, demand, wants } = compose();
      const window = contents();
      await expect(admission.connect(window, 'main')).resolves.toBeNull();
      demand.noteReplayAsked(window, 't-1');
      await expect(admission.route(window, 'main', 't-1')).resolves.toBeNull();
      expect(wants('t-1')).toBe(true);
    });

    it.each([
      ['lands', true],
      ['fails', false],
    ])(
      'stops main reading a terminal while its grant to a window is in flight; a grant that %s settles it',
      async (_settles, lands) => {
        const { admission, demand, changes, wants } = compose();
        const window = contents();
        await expect(admission.connect(window, 'main')).resolves.not.toBeNull();
        demand.noteReplayAsked(window, 't-1');
        expect(wants('t-1')).toBe(true);
        const settle = holdGrant();
        changes.length = 0;
        const routed = admission.route(window, 'main', 't-1');
        await settled(granted);
        // The window will read it from the daemon: main stops for the gap.
        expect(changes).toContain('t-1');
        expect(wants('t-1')).toBe(false);
        settle(lands);
        if (lands)
          await expect(routed).resolves.toMatchObject({ terminalId: 't-1' });
        else await expect(routed).resolves.toBeNull();
        // A failed grant hands it back to main's relay; its replay fills the gap.
        expect(wants('t-1')).toBe(!lands);
      },
    );

    it('gives a granted window its own output only once the grant lands', async () => {
      const { admission } = compose();
      const window = contents();
      await admission.connect(window, 'main');
      const settle = holdGrant();
      const routed = admission.route(window, 'main', 't-1');
      await settled(granted);
      expect(admission.takesOver(window, 't-1')).toBe(true);
      expect(admission.reads(window, 't-1')).toBe(false);
      settle(true);
      await routed;
      expect(admission.reads(window, 't-1')).toBe(true);
    });

    it('keeps main relaying a terminal to a second window while the first takes it over', async () => {
      const { admission, demand, wants } = compose();
      const first = contents();
      const second = contents();
      await admission.connect(first, 'main');
      demand.noteReplayAsked(first, 't-1');
      demand.noteReplayAsked(second, 't-1');
      const settle = holdGrant();
      const routed = admission.route(first, 'main', 't-1');
      await settled(granted);
      expect(wants('t-1')).toBe(true);
      settle(true);
      await routed;
      expect(wants('t-1')).toBe(true);
    });

    it('hands a terminal back to main when its grant is revoked', async () => {
      const { admission, demand, wants } = compose();
      const window = contents();
      await admission.connect(window, 'main');
      demand.noteReplayAsked(window, 't-1');
      await admission.route(window, 'main', 't-1');
      expect(wants('t-1')).toBe(false);
      admission.revokeTerminal('t-1');
      expect(admission.takesOver(window, 't-1')).toBe(false);
      expect(wants('t-1')).toBe(true);
    });

    it("takes main's replay again after a grant that fails, so the gap reaches the window", async () => {
      const session = {
        id: 'term-1',
        projectId: 'proj',
        worktreeId: 'wt',
        shell: '/bin/sh',
        shellBasename: 'sh',
        cwd: '/work',
        createdAt: 0,
      };
      const bytes = (text: string): Uint8Array =>
        new TextEncoder().encode(text);
      const replayOf = (text: string): TerminalAttachResponse => ({
        session,
        replay: bytes(text),
        seq: bytes(text).length,
      });
      // Main's replay before the grant, then after the gap the grant missed.
      const replays = [replayOf('before|'), replayOf('before|gap|')];
      const attach = jest.fn(() =>
        Promise.resolve(replays.shift() ?? replayOf('')),
      );
      const relay = {
        query: jest.fn(),
        command: jest.fn((name: string) =>
          name === 'terminal.attach' ? attach() : Promise.resolve(undefined),
        ),
        subscribe: jest.fn(() => (): void => undefined),
      } as unknown as TerminalClient;
      let answerGrant: (
        granted: TerminalWindowRouteResponse | null,
      ) => void = () => undefined;
      const route = jest.fn(
        () =>
          new Promise<TerminalWindowRouteResponse | null>((resolve) => {
            answerGrant = resolve;
          }),
      );
      const terminalWindow = {
        connect: jest.fn(() => Promise.resolve(true)),
        route,
        release: jest.fn(() => Promise.resolve()),
        attach: jest.fn(),
        write: jest.fn(),
        resize: jest.fn(),
        onClosed: jest.fn(() => (): void => undefined),
        close: jest.fn(() => Promise.resolve()),
      } as unknown as TerminalWindowApi;
      const router = createWindowTerminalRouter({
        relay,
        window: terminalWindow,
        setTimeout: () => undefined,
      });
      const shown: TerminalOutputEvent[] = [];
      router.subscribe('terminal.output', (event) => shown.push(event), {
        terminalId: 'term-1',
      });

      await expect(
        router.command('terminal.attach', { terminalId: 'term-1' }),
      ).resolves.toMatchObject({ seq: 7 });
      await settled(() => route.mock.calls.length > 0);
      answerGrant(null);
      await settled(() => shown.length > 0);

      expect(shown).toEqual([
        {
          projectId: 'proj',
          worktreeId: 'wt',
          terminalId: 'term-1',
          data: bytes('before|gap|'),
          seq: 11,
        },
      ]);
    });

    it('wires main’s terminal output demand only through wireTerminalOutputDemand', () => {
      const source = readFileSync(
        join(__dirname, '..', 'daemon-terminal-route.ts'),
        'utf8',
      );
      expect(source.match(/wireTerminalOutputDemand\(/g)).toHaveLength(1);
      expect(source).not.toMatch(/\.takesOver\(/);
      expect(source).not.toMatch(/terminalOutputDemand\.changed\(/);
      expect(source).toMatch(/granting: outputDemandWiring\.granting,/);
      expect(source).toMatch(/outputDemandWiring\.readsDirectly\)/);
    });
  });

  describe('reload (W4)', () => {
    // A page that reloads or whose renderer goes ends its asks with its
    // window instance, in the same step.
    type Call = { operation: string };
    let calls: Call[];

    const daemonSession = (): unknown => {
      const controller = new AbortController();
      const client = {
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
        signal: controller.signal,
        instruction: (operation: string): Promise<unknown> => {
          calls.push({ operation });
          if (operation === 'core.client.window.issue')
            return Promise.resolve({
              ticketId: `ticket-${calls.length}`,
              secret: 'secret',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            });
          return Promise.resolve({ revoked: true });
        },
      };
      return {
        client,
        signal: controller.signal,
        lease: {
          register: (
            _name: string,
            listener: (lease: { leaseId: string }, connected: unknown) => void,
          ) => listener({ leaseId: 'lease-1' }, client),
        },
      };
    };

    const compose = (): {
      admission: TerminalWindowAdmission;
      demand: TerminalOutputDemand;
      wants: (terminalId: string) => boolean;
    } => {
      const demand = createTerminalOutputDemand({
        classicListening: () => false,
      });
      let id = 0;
      const wiring = wireTerminalOutputDemand(() => admission, demand);
      const admission = createTerminalWindowAdmission({
        session: () => Promise.resolve(daemonSession()),
        latched: () => false,
        endpointOf: () => ({
          kind: 'socket',
          path: '/tmp/canopyd.sock',
          auth: { secret: 's', dataRootHash: '0'.repeat(64) },
        }),
        terminal: (terminalId: string) => ({
          scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            kind: 'shell',
          },
        }),
        createId: () => `id-${++id}`,
        log: () => undefined,
        granting: wiring.granting,
        windowReset: wiring.windowReset,
      } as unknown as TerminalWindowAdmissionPort);
      const wants = (terminalId: string): boolean =>
        demand.wants(terminalId, wiring.readsDirectly);
      return { admission, demand, wants };
    };

    const window = (): TerminalWindowContents & EventEmitter => {
      const emitter = new EventEmitter() as TerminalWindowContents &
        EventEmitter;
      Object.assign(emitter, { isDestroyed: () => false });
      return emitter;
    };

    beforeEach(() => {
      calls = [];
    });

    it.each(['did-navigate', 'render-process-gone'])(
      'ends a window’s own asks in the step its %s resets it, while another window keeps its relay',
      async (event) => {
        const { admission, demand, wants } = compose();
        const reloading = window();
        const other = window();
        await expect(
          admission.connect(reloading, 'main'),
        ).resolves.not.toBeNull();
        await expect(admission.connect(other, 'main')).resolves.not.toBeNull();
        demand.noteReplayAsked(reloading, 't-shared');
        demand.noteReplayAsked(reloading, 't-own');
        demand.noteReplayAsked(other, 't-shared');
        expect(wants('t-own')).toBe(true);

        reloading.emit(event);

        expect(
          calls.filter(
            ({ operation }) => operation === 'core.client.window.revoke',
          ),
        ).toHaveLength(1);
        expect(wants('t-own')).toBe(false);
        expect(wants('t-shared')).toBe(true);
      },
    );

    it('wires the reset through wireTerminalOutputDemand in main', () => {
      const source = readFileSync(
        join(__dirname, '..', 'daemon-terminal-route.ts'),
        'utf8',
      );
      expect(source).toMatch(/windowReset: outputDemandWiring\.windowReset,/);
    });
  });
});

describe("a paired computer's terminal (CAN-7779, CAN-9478)", () => {
  const DEV = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const q = (id: string): string => `computer-${DEV}:${id}`;

  it('kills a terminal closed here on its computer, even one this window never read', async () => {
    publishPairedComputerConnectionState(DEV, {
      status: 'connected',
      version: { protocolVersion: 31, appVersion: '1.0.0' },
      capabilities: ['terminal'],
    });
    const sent: { channel: string; request: unknown }[] = [];
    const paired = createPairedTerminalClient({
      nextFrame: (run) => run(),
      invoke: (_deviceId, channel, request) => {
        sent.push({ channel, request });
        return Promise.resolve(
          channel === 'terminal:task-list' ? [] : undefined,
        );
      },
    });
    const localCommand = jest.fn(() => Promise.resolve());
    const local: TerminalClient = {
      query: () => Promise.reject(new Error('local')),
      command: localCommand as TerminalClient['command'],
      subscribe: () => (): void => undefined,
    };
    try {
      // Nothing listed or read yet: the close still reaches that computer.
      await routePairedTerminals(local, paired).command('terminal.kill', {
        terminalId: q('t1'),
        scope: { projectId: q('proj'), worktreeId: q('wt') },
      });
      expect(
        sent.filter((call) => call.channel === 'terminal:task-kill'),
      ).toEqual([
        {
          channel: 'terminal:task-kill',
          request: { projectId: 'proj', worktreeId: 'wt', terminalId: 't1' },
        },
      ]);
      expect(localCommand).not.toHaveBeenCalled();
    } finally {
      paired.dispose();
      clearPairedComputerConnectionState();
    }
  });

  // The host also refuses a kill (`input.not_accepted`) on pairing grounds,
  // before it closes the shell: only a list without it proves it gone.
  describe('a refused close (CAN-9478)', () => {
    const SCOPE = { projectId: q('proj'), worktreeId: q('wt') };
    let listed: unknown[];
    let paired: ReturnType<typeof createPairedTerminalClient>;
    let uninstall: () => void;
    const row = {
      id: 't1',
      projectId: 'proj',
      worktreeId: 'wt',
      shellBasename: 'zsh',
      createdAt: 1,
    };
    beforeEach(() => {
      publishPairedComputerConnectionState(DEV, {
        status: 'connected',
        version: { protocolVersion: 31, appVersion: '1.0.0' },
        capabilities: ['terminal'],
      });
      listed = [row];
      // Preload hands the renderer a plain Error; its code is resolved.
      uninstall = setClientAppErrorResolver((value) =>
        value instanceof Error && value.message === 'not accepted'
          ? createAppError('input.not_accepted', {})
          : undefined,
      );
      paired = createPairedTerminalClient({
        nextFrame: (run) => run(),
        invoke: (_deviceId, channel) =>
          channel === 'terminal:task-list'
            ? Promise.resolve(listed)
            : channel === 'terminal:task-kill'
              ? Promise.reject(new Error('not accepted'))
              : new Promise(() => undefined),
      });
    });
    afterEach(() => {
      uninstall();
      paired.dispose();
      clearPairedComputerConnectionState();
    });
    const kill = (): Promise<void> =>
      paired.command('terminal.kill', { terminalId: q('t1'), scope: SCOPE });
    const closePairedTerminal = (
      terminalId: string,
      scope: typeof SCOPE,
    ): Promise<boolean> => startPairedTerminalClose(terminalId).send(scope);

    it('keeps a listed terminal the host refused to close', async () => {
      await paired.query('terminal.list', SCOPE);
      await expect(kill()).rejects.toThrow('not accepted');
      const ids = (await paired.query('terminal.list', SCOPE)).map(
        (session) => session.id,
      );
      expect(ids).toEqual([q('t1')]);
    });

    it('keeps one this window never read when the host refused to close it', async () => {
      await expect(kill()).rejects.toThrow('not accepted');
    });

    it('closes one the host no longer lists', async () => {
      await paired.query('terminal.list', SCOPE);
      listed = [];
      await expect(kill()).resolves.toBeUndefined();
    });

    // A refused close is kept for its pane, which says why, until a close
    // goes through or that computer's pairing is torn down.
    it('keeps a refused close for its pane until a close goes through', async () => {
      const refused = (): boolean =>
        usePairedTerminalCloseRefusals.getState().refused.has(q('t1'));
      const unbind = bindTerminalClient(paired);
      try {
        await paired.query('terminal.list', SCOPE);
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(false);
        expect(refused()).toBe(true);
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(refused()).toBe(false);
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(false);
        expect(refused()).toBe(true);
        listed = [];
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(true);
        expect(refused()).toBe(false);
      } finally {
        unbind();
      }
    });

    // One that settles after that computer's teardown records nothing, so a
    // later pairing never inherits it; another computer's teardown leaves it.
    it('records nothing for a close refused after its pairing was torn down', async () => {
      const refused = (): boolean =>
        usePairedTerminalCloseRefusals.getState().refused.has(q('t1'));
      const unbind = bindTerminalClient(paired);
      try {
        await paired.query('terminal.list', SCOPE);
        const kept = closePairedTerminal(q('t1'), SCOPE);
        clearPairedComputers({ deviceIds: new Set(['another-computer']) });
        expect(await kept).toBe(false);
        expect(refused()).toBe(true);
        const closing = closePairedTerminal(q('t1'), SCOPE);
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(await closing).toBe(false);
        expect(refused()).toBe(false);
        // A close started before a wait, torn down before it's sent.
        const waiting = startPairedTerminalClose(q('t1'));
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(await waiting.send(SCOPE)).toBe(false);
        expect(refused()).toBe(false);
      } finally {
        unbind();
      }
    });
  });
});
