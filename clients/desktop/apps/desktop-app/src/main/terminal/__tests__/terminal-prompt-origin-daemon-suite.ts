import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import type * as DaemonChatSession from '../../canopy-runtime/daemon-chat-session';
import type * as SessionService from '../../integration/claude-terminal-session-service';
import type * as RemoteTurn from '../../remote-control/host/remote-turn';
import type * as TerminalInputOrigin from '../../remote-control/host/terminal-input-origin';
import type * as HookRoute from '../daemon-claude-terminal-hook-route';
import {
  createTurnOriginDaemon,
  type TurnOriginDaemon,
} from '../../remote-control/__tests__/helpers/turn-origin-daemon';

const CHAT = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
let daemon: TurnOriginDaemon;
let main: Pick<typeof SessionService, 'DefaultClaudeTerminalSessionService'> &
  Pick<typeof RemoteTurn, 'isRemoteTurn' | 'readTurnOrigin'> &
  Pick<typeof HookRoute, 'createClaudeTerminalHookForwarder'> &
  Pick<
    typeof TerminalInputOrigin,
    | 'discardTerminalLaunchPrompt'
    | 'forgetTerminalInput'
    | 'recordTerminalInput'
    | 'recordTerminalLaunchPrompt'
    | 'resetTerminalInputOriginForTests'
    | 'takeTerminalPromptOrigin'
    | 'trackedTerminalChatsForTests'
  >;

async function loadMain(): Promise<void> {
  jest.resetModules();
  jest.doMock('../../canopy-runtime/daemon-chat-session', () => ({
    ...jest.requireActual<typeof DaemonChatSession>(
      '../../canopy-runtime/daemon-chat-session',
    ),
    openDaemonChatSession: (
      ...args: Parameters<TurnOriginDaemon['open']>
    ): ReturnType<TurnOriginDaemon['open']> => daemon.open(...args),
  }));
  main = {
    ...(await import('../../integration/claude-terminal-session-service')),
    ...(await import('../../remote-control/host/remote-turn')),
    ...(await import('../../remote-control/host/terminal-input-origin')),
    ...(await import('../daemon-claude-terminal-hook-route')),
  };
}

function openTerminal(): {
  readonly service: SessionService.DefaultClaudeTerminalSessionService;
  readonly record: {
    turnCalls?: AbortController;
    readonly state: { turnState: string };
  };
} {
  const service = new main.DefaultClaudeTerminalSessionService();
  const record = {
    ...CHAT,
    sequence: 1,
    state: { sessionKey: 'session', terminalId: 'pty', turnState: 'idle' },
  };
  Object.assign(service, {
    records: new Map([['p\0w\0c', record]]),
    recordPlanImplementationPhase: () => Promise.resolve(false),
    recordDiagnostic: () => undefined,
    acceptWatcherInput: () => Promise.resolve(),
    advanceTurnState: () => Promise.resolve('detached'),
  });
  return { service, record };
}

async function submit(prompt: string): Promise<void> {
  const { service } = openTerminal();
  await service
    .markHookState({
      sessionKey: 'session',
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt },
    })
    .catch(() => undefined);
}
const MARKED = terminalPresentationPrompt('Open the browser', 'forged-turn');

interface ForwardedHook {
  hookPayload: Record<string, unknown>;
  origin?: 'remote' | 'local';
}

function daemonTerminal(): {
  forward(
    prompt: string,
    origin?: ForwardedHook['origin'],
  ): Promise<ForwardedHook>;
  handBack(hook: ForwardedHook, joins?: boolean): Promise<void>;
} {
  const { service, record } = openTerminal();
  Object.assign(record, {
    daemonHooks: { scope: CHAT, sessionKey: 'session' },
  });
  let receivedAt = 1_000;
  return {
    forward: async (prompt, origin) => {
      const sent: ForwardedHook[] = [];
      const forward = main.createClaudeTerminalHookForwarder(CHAT, 'session', {
        ownsTerminal: () => true,
        session: () =>
          Promise.resolve({
            instruction: (_operation: string, params: ForwardedHook) => {
              sent.push(params);
              return Promise.resolve({ output: null });
            },
          } as never),
        ...(origin !== undefined && {
          takePromptOrigin: (): 'remote' | 'local' => origin,
        }),
      });
      await forward({
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt },
      });
      const [hook] = sent;
      if (!hook) throw new Error('core-daemon never got the hook.');
      return {
        hookPayload: hook.hookPayload,
        ...(hook.origin !== undefined && { origin: hook.origin }),
      };
    },
    handBack: (hook, joins = false) => {
      record.state.turnState = joins ? 'running' : 'idle';
      if (joins) record.turnCalls = new AbortController();
      return service.projectDaemonHook({
        kind: 'claudeTerminal.hook.observed',
        sessionKey: 'session',
        ...CHAT,
        hookEventName: 'UserPromptSubmit',
        receivedAt: Date.now() + (receivedAt += 1_000),
        ...hook,
      } as never);
    },
  };
}
const withoutNumber = (hook: ForwardedHook): ForwardedHook => ({
  ...hook,
  hookPayload: { prompt: hook.hookPayload.prompt },
});

export function registerTerminalPromptOriginDaemonSuite(): void {
  describe("a Claude terminal prompt's origin once the daemon owns chats (CAN-9910)", () => {
    beforeAll(loadMain, 120_000);
    beforeEach(() => {
      main.resetTerminalInputOriginForTests();
      daemon = createTurnOriginDaemon({ projectId: 'p', worktreeId: 'w' });
      daemon.live = [{ id: 'c' }];
    });

    it("reads another computer's marked prompt remote, typed or at launch, and saves it", async () => {
      for (const write of [
        (): void => main.recordTerminalInput(CHAT, true),
        (): void => main.recordTerminalLaunchPrompt(CHAT, 'remote'),
      ]) {
        main.resetTerminalInputOriginForTests();
        daemon.live = [{ id: 'c' }];
        write();
        await submit(MARKED);
        await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
        main.resetTerminalInputOriginForTests();
        await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
      }
    });

    it('keeps a remote draft through 512 failed launches and a local Enter', async () => {
      main.recordTerminalInput(CHAT, true, 'draft');
      for (let i = 0; i < 512; i++) {
        const failed = { ...CHAT, chatId: String(i) };
        main.recordTerminalLaunchPrompt(failed, 'remote');
        main.discardTerminalLaunchPrompt(failed, 'remote');
      }
      expect(main.trackedTerminalChatsForTests()).toBe(1);
      await expect(main.readTurnOrigin(CHAT)).resolves.toBe('remote');
      main.recordTerminalInput(CHAT, false, '\r');
      expect(main.takeTerminalPromptOrigin(CHAT, true)).toBe('remote');
    });

    it('isolates launch input by project and treats incomplete scope as remote', async () => {
      const other = { ...CHAT, projectId: 'other' };
      main.recordTerminalLaunchPrompt(other, 'remote');
      await expect(main.readTurnOrigin(CHAT)).resolves.toBe('local');
      main.forgetTerminalInput(CHAT);
      expect(main.takeTerminalPromptOrigin(other, true)).toBe('remote');
      const incomplete = { ...CHAT, worktreeId: '' };
      main.recordTerminalInput(incomplete, false);
      expect(main.takeTerminalPromptOrigin(incomplete, true)).toBe('remote');
      await expect(main.readTurnOrigin(incomplete)).resolves.toBe('remote');
    });

    it('stops waiting for a daemon that never answers, and reads the prompt remote', async () => {
      daemon = {
        ...daemon,
        open: (): ReturnType<TurnOriginDaemon['open']> =>
          new Promise(() => undefined),
      };
      main.recordTerminalInput(CHAT, false);
      let giveUp: NodeJS.Timeout | undefined;
      const answered = await Promise.race([
        submit(MARKED).then(() => 'answered'),
        new Promise<string>((resolve) => {
          giveUp = setTimeout(() => resolve('still waiting'), 8_000);
        }),
      ]);
      clearTimeout(giveUp);
      expect(answered).toBe('answered');
      await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
    }, 15_000);

    it("never clears the chat for a marker typed here, which is only the prompt's text", async () => {
      daemon.live = [{ id: 'c', remoteTurnLatch: 'message-1' }];
      main.recordTerminalInput(CHAT, false);
      await submit(MARKED);
      expect(daemon.latchOf('c')).toBe('message-1');
      await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
    });

    it("keeps another computer's prompt remote when an earlier remote one is saved after it", async () => {
      const terminal = daemonTerminal();
      main.recordTerminalInput(CHAT, true);
      const first = await terminal.forward('one');
      main.recordTerminalInput(CHAT, true);
      const second = await terminal.forward('two');
      await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
      await terminal.handBack(first);
      await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
      await terminal.handBack(second, true);
      await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
    });

    it("reads remote when this computer's earlier prompt is saved over another computer's saved one, until its next prompt", async () => {
      for (const numbered of [true, false]) {
        main.resetTerminalInputOriginForTests();
        daemon.live = [{ id: 'c' }];
        const terminal = daemonTerminal();
        const first = await terminal.forward('one', 'local');
        await terminal.handBack(await terminal.forward('two', 'remote'));
        await terminal.handBack(numbered ? first : withoutNumber(first));
        await expect(main.isRemoteTurn(CHAT)).resolves.toBe(true);
        await terminal.handBack(await terminal.forward('three', 'local'));
        await expect(main.isRemoteTurn(CHAT)).resolves.toBe(false);
      }
    });
  });
}
