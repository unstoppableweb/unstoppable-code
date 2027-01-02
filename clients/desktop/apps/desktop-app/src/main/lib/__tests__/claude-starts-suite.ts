import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentSettingsNotes,
  CLAUDE_SETTINGS_CHANGED,
  type ClaudeFolderSettings,
  type ClaudeStartOptions,
  createAgentSettingsNotes,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type { NoteCodexConfinedWrites } from '@canopy/execution-engine/node/codex-runtime';
import {
  checkClaudeStartsWith,
  checkedClaudeQuery,
} from '@canopy/execution-engine/node/claude/claude-query';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  type AgentSettingsService,
  createAppClaudeSettingsGate,
} from '../claude-starts';
import {
  type CodexWritesService,
  createCodexWritesNoter,
} from '../codex-writes';

type StartClaude = Parameters<typeof checkedClaudeQuery>[0];
type Claude = ReturnType<StartClaude>;
type Hooks = Record<string, { hooks: (() => Promise<object>)[] }[]>;

const HOOK = '{"hooks":{"Stop":[]},"permissions":{"deny":["Read(/secret)"]}}';
const ALL = ['user', 'project', 'local'] as const;
const NO_NOTES = new CanopyOperationError({
  kind: 'capability_unavailable',
  message: 'No notes.',
  retry: { kind: 'never' },
});

export function registerClaudeStartsSuite(): void {
  describe('CAN-10760: the app asks the service before Claude loads project settings', () => {
    let root: string;
    let project: string;
    let notes: AgentSettingsNotes;
    let service: { -readonly [Name in keyof AgentSettingsService]: jest.Mock };
    let withheld: string[];
    let started: {
      options: ClaudeStartOptions;
      messages: unknown[];
      close: jest.Mock;
      setModel: jest.Mock;
    }[];
    let answers: (() => Promise<unknown[]>)[];

    const put = async (path: string, content: string): Promise<void> => {
      await mkdir(join(project, path, '..'), { recursive: true });
      await writeFile(join(project, path), content);
    };
    const step = (): Promise<string> =>
      notes.open({
        folder: project,
        process: { pid: 1, startIdentity: 'codex' },
        contained: true,
      });
    const start = (options: object = {}): Claude =>
      checkedClaudeQuery(((input: { options: ClaudeStartOptions }) => {
        const answer = answers[started.length];
        const close = jest.fn();
        const setModel = jest.fn(() => Promise.resolve());
        started.push({ options: input.options, messages: [], close, setModel });
        const messages = (async function* (): AsyncGenerator<unknown> {
          yield* (await answer?.()) ?? [{ type: 'result' }];
        })();
        return Object.assign(messages, { close, setModel });
      }) as unknown as StartClaude)({
        prompt: 'Hi',
        options: { cwd: project, settingSources: [...ALL], ...options },
      });
    const messagesOf = async (claude: Claude): Promise<unknown[]> => {
      const messages: unknown[] = [];
      for await (const message of claude) messages.push(message);
      return messages;
    };
    const ask = async (
      options: ClaudeStartOptions | undefined,
      event: string,
    ): Promise<object | undefined> =>
      ((options?.hooks ?? {}) as Hooks)[event]?.[0]?.hooks[0]?.();
    const useService = (
      answerMs = 5_000,
      install = checkClaudeStartsWith,
    ): void =>
      install({
        gate: createAppClaudeSettingsGate(service, { answerMs, retryMs: 5 }),
        onWithheld: (folder) => withheld.push(folder),
        tellChat: () => undefined,
      });

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'claude-starts-')));
      project = join(root, 'project');
      await mkdir(join(root, 'data'), { recursive: true });
      await mkdir(project);
      notes = createAgentSettingsNotes({
        platform: 'linux',
        dataRoot: join(root, 'data'),
        inspectProcess: () =>
          Promise.resolve({ state: 'running', startIdentity: 'codex' }),
        readBoot: () => Promise.resolve('one'),
      });
      withheld = [];
      started = [];
      answers = [];
      service = {
        isUsed: jest.fn(() => true),
        check: jest.fn(async (folder: string, reach: 'loaded' | 'below') => {
          const isWatched = await notes.isWatched(folder);
          const found = await notes.check(folder, reach, 'claude');
          return {
            isWatched,
            withheld: found.agreed
              ? null
              : {
                  files: found.changes,
                  unsearched: found.unsearched,
                  rules: found.rules,
                },
          };
        }),
        nextEnded: jest.fn(
          (_after: unknown, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () =>
                reject(new Error('stopped')),
              );
            }),
        ),
      };
      useService();
    });

    afterEach(async () => {
      checkClaudeStartsWith(undefined);
      await rm(root, { recursive: true, force: true });
    });

    it('loads them as before while nothing changed', async () => {
      await put('.claude/settings.json', HOOK);
      expect(await messagesOf(start())).toEqual([{ type: 'result' }]);
      expect(started[0]?.options.settingSources).toEqual(ALL);
      expect(withheld).toEqual([]);
    });

    it('leaves them out after a change that nobody agreed to', async () => {
      await step();
      await put('.claude/settings.json', HOOK);
      await messagesOf(start({ settingSources: undefined }));
      expect(started[0]?.options).toMatchObject({
        settingSources: ['user'],
        additionalDirectories: [project],
        settings: { permissions: { deny: [`Read(/${project}/secret)`] } },
      });
      expect(withheld).toEqual([project]);
    });

    it.each([
      ['no answer in time', (): Promise<never> => new Promise(() => undefined)],
      [
        'no connection',
        (): Promise<never> => Promise.reject(new Error('gone')),
      ],
    ])(
      'leaves them out, and keeps their deny rules, with %s',
      async (_why, check) => {
        await put('.claude/settings.json', HOOK);
        service.check.mockImplementation(check);
        useService(20);
        await messagesOf(start());
        expect(started[0]?.options).toMatchObject({
          settingSources: ['user'],
          settings: { permissions: { deny: [`Read(/${project}/secret)`] } },
        });
        expect(withheld).toEqual([project]);
      },
    );

    it.each([
      ['a computer without the service', false],
      ['a service that keeps no notes', true],
    ])('changes nothing with %s', async (_what, isUsed) => {
      service.isUsed.mockReturnValue(isUsed);
      service.check.mockRejectedValue(NO_NOTES);
      await messagesOf(start());
      expect(started[0]?.options.settingSources).toEqual(ALL);
      expect(withheld).toEqual([]);
      expect(service.check).toHaveBeenCalledTimes(isUsed ? 1 : 0);
    });

    it('asks again when the service was gone for a moment, unless it is off', async () => {
      const gone = new CanopyClientError({
        kind: 'unavailable',
        message: 'Connection closed.',
        retry: { kind: 'never' },
      });
      service.check.mockRejectedValueOnce(gone);
      await messagesOf(start());
      expect(started[0]?.options.settingSources).toEqual(ALL);
      expect(service.check).toHaveBeenCalledTimes(2);
      service.check.mockClear();
      service.check.mockRejectedValue(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Off.',
          retry: { kind: 'never' },
        }),
      );
      await messagesOf(start());
      expect(started[1]?.options.settingSources).toEqual(['user']);
      expect(service.check).toHaveBeenCalledTimes(1);
    });

    describe('a Codex thread that the app runs', () => {
      const WRITES = { pid: 1, contained: true };
      let ids: Record<string, string>;
      let saves: { -readonly [Name in keyof CodexWritesService]: jest.Mock };
      const noteFor = (answerMs = 5_000): ReturnType<NoteCodexConfinedWrites> =>
        createCodexWritesNoter(saves, answerMs)({ folder: project, ...WRITES });
      const until = async (isDone: () => boolean): Promise<void> => {
        while (!isDone())
          await new Promise((resolve) => setTimeout(resolve, 5));
      };

      beforeEach(() => {
        ids = {};
        saves = {
          isUsed: jest.fn(() => true),
          note: jest.fn(
            async ({ noteId }: Parameters<CodexWritesService['note']>[0]) => {
              ids[noteId] = await step();
            },
          ),
          end: jest.fn(
            ({ noteId, commands }: Parameters<CodexWritesService['end']>[0]) =>
              notes.end(ids[noteId] ?? '', commands),
          ),
        };
      });

      it('is noted, so what it planted is asked about', async () => {
        const end = await noteFor();
        await put('.claude/settings.json', HOOK);
        await end('over');
        await until(() => saves.end.mock.calls.length === 1);
        await messagesOf(start());
        expect(started[0]?.options.settingSources).toEqual(['user']);
        expect(withheld).toEqual([project]);
      });

      it('does not start without an answer, and a late note is ended', async () => {
        let answer = (): void => undefined;
        saves.note.mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              answer = resolve;
            }),
        );
        await expect(noteFor(30)).rejects.toThrow('did not answer in time');
        expect(saves.end).not.toHaveBeenCalled();
        answer();
        await until(() => saves.end.mock.calls.length === 1);
        expect(saves.end).toHaveBeenCalledWith({
          noteId: (saves.note.mock.calls[0] as { noteId: string }[])[0]?.noteId,
          commands: 'nothing ran',
        });
      });

      it('asks again under the same name when the connection was lost', async () => {
        saves.note.mockRejectedValueOnce(new Error('lost'));
        await noteFor();
        const asked = saves.note.mock.calls.flat() as { noteId: string }[];
        expect(asked).toHaveLength(2);
        expect(asked[0]?.noteId).toBe(asked[1]?.noteId);
      });

      it('leaves the note open when nobody answers at its end', async () => {
        const end = await noteFor(600);
        saves.end.mockRejectedValue(new Error('gone'));
        await end('over');
        await put('.claude/settings.json', HOOK);
        await until(() => saves.end.mock.calls.length > 0);
        const [id = ''] = Object.values(ids);
        expect(await notes.isWatched(project)).toBe(true);
        await notes.end(id, 'over');
        expect(await notes.check(project)).toMatchObject({ agreed: false });
      });

      it.each([
        ['a computer without the service', false],
        ['a service that keeps no notes', true],
      ])('starts as before with %s', async (_what, isUsed) => {
        saves.isUsed.mockReturnValue(isUsed);
        saves.note.mockRejectedValue(NO_NOTES);
        const end = await noteFor();
        await end('over');
        expect(saves.note).toHaveBeenCalledTimes(isUsed ? 1 : 0);
        expect(saves.end).not.toHaveBeenCalled();
      });
    });

    it('has the note taken for every Codex thread of the app that may write in its folder', async () => {
      await import('../../codex/runtime-host-adapter');
      const { getCodexRuntimeHostHooks } =
        await import('@canopy/execution-engine/node/codex-runtime');
      const { codexWritesInApp, noteCodexWritesInApp, noteCodexWritesWith } =
        await import('../codex-writes');
      try {
        expect(getCodexRuntimeHostHooks().noteConfinedWrites).toBeUndefined();
        noteCodexWritesInApp();
        expect(getCodexRuntimeHostHooks().noteConfinedWrites).toBe(
          codexWritesInApp(),
        );
        expect(codexWritesInApp()).toBeDefined();
      } finally {
        noteCodexWritesWith(undefined);
      }
    });

    it.each(['ask', 'auto', 'full-access'] as const)(
      'has no note to take for a Codex chat of the app in %s, on any system',
      async (mode) => {
        const { codexThreadSandboxFields, codexTurnSandbox } =
          await import('@canopy/desktop-shared/node/agent/providers/codex/approval-policy');
        const { codexThreadOpening } =
          await import('@canopy/execution-engine/node/codex-runtime/thread-opening');
        const { confinedWriteFolders } =
          await import('@canopy/execution-engine/node/codex-runtime/confined-writes');
        const { codexConfinedPermissionProfiles } =
          await import('@canopy/execution-engine/node/codex-runtime/confined-sandbox');
        const config = {
          permissions: codexConfinedPermissionProfiles(['/hidden']),
        };
        for (const system of ['linux', 'darwin', 'win32'] as const) {
          const opened = {
            cwd: project,
            config,
            ...codexThreadSandboxFields(mode, system),
          };
          expect(
            confinedWriteFolders(
              opened,
              codexThreadOpening(opened, {}).permissions,
            ),
          ).toEqual([]);
          for (const kind of ['profile', 'legacy'] as const) {
            const { fields } = codexTurnSandbox(mode, project, kind, system);
            if ('sandboxPolicy' in fields)
              expect(
                confinedWriteFolders(opened, {
                  sandboxPolicy: fields.sandboxPolicy,
                }),
              ).toEqual([]);
          }
        }
      },
    );

    it('names the change to a workflow step that the app runs', async () => {
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      const { checkClaudeStartsWith: install } =
        await import('@canopy/execution-engine/node/claude/claude-query');
      useService(undefined, install);
      try {
        const check = (): Promise<unknown> | undefined =>
          createElectronExecutionRuntime().checkAgentSettings?.({
            executionId: 'e',
            jobId: 'j',
            stepId: 's',
            attempt: 1,
            cwd: project,
          });
        await expect(check()).resolves.toBeNull();
        await step();
        await put('.claude/settings.json', HOOK);
        await expect(check()).resolves.toEqual({
          files: [`${join(project, '.claude/settings.json')} (new)`],
          unsearched: false,
          deny: [`Read(/${project}/secret)`],
          ask: [],
        });
      } finally {
        install(undefined);
      }
    });

    it('does not ask for a start that loads nothing of the project', () => {
      void start({ settingSources: [] });
      expect(started).toHaveLength(1);
      expect(service.check).not.toHaveBeenCalled();
    });

    it('stops a running Claude at a change, and says why', async () => {
      let closes = 0;
      await step();
      answers.push(async () => {
        await put('.claude/settings.json', HOOK);
        expect(await ask(started[0]?.options, 'PreToolUse')).toMatchObject({
          continue: false,
        });
        closes = started[0]?.close.mock.calls.length ?? 0;
        return [];
      });
      await expect(messagesOf(start())).rejects.toThrow(
        CLAUDE_SETTINGS_CHANGED,
      );
      expect(closes).toBe(1);
    });

    it('keeps an answer that came before the change', async () => {
      await step();
      answers.push(async () => {
        await put('.claude/settings.json', HOOK);
        await ask(started[0]?.options, 'ConfigChange');
        return [{ type: 'result' }];
      });
      expect(await messagesOf(start())).toEqual([{ type: 'result' }]);
    });

    it('starts nothing for a call that was closed while the app asked', async () => {
      const closed = start();
      closed.close();
      await expect(messagesOf(closed)).rejects.toThrow('closed before');
      const returned = start();
      await returned.return(undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(started).toEqual([]);
    });

    it('passes other calls on to the Claude that was started', async () => {
      const claude = start();
      await claude.setModel('opus');
      expect(started[0]?.setModel).toHaveBeenCalledWith('opus');
      expect(await Promise.resolve(claude)).toBe(claude);
      claude.close();
    });

    it('looks at an open Claude again when a step ends, also after the connection was lost', async () => {
      const ended: ((value: unknown) => void)[] = [];
      service.nextEnded
        .mockImplementationOnce(() => Promise.reject(new Error('gone')))
        .mockImplementation(
          () => new Promise((resolve) => ended.push(resolve)),
        );
      const waitFor = async (isDone: () => boolean): Promise<void> => {
        while (!isDone())
          await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const lastAsked = (): unknown[] =>
        (service.nextEnded.mock.lastCall ?? []) as unknown[];
      const changed = jest.fn();
      const settings: ClaudeFolderSettings = await createAppClaudeSettingsGate(
        service,
        { retryMs: 5 },
      ).open(project);
      settings.apply({ settingSources: [...ALL] }, changed);
      await waitFor(() => ended.length === 1);
      const now = { run: 'a', count: 1 };
      service.check.mockClear();
      ended[0]?.({ now, folders: [] });
      await waitFor(() => service.check.mock.calls.length === 1);
      await waitFor(() => ended.length === 2);
      expect(lastAsked()[0]).toEqual(now);
      ended[1]?.({ now, folders: [join(root, 'other')] });
      await waitFor(() => ended.length === 3);
      expect(service.check).toHaveBeenCalledTimes(1);
      await step();
      await put('.claude/settings.json', HOOK);
      ended[2]?.({ now, folders: [project] });
      await waitFor(() => changed.mock.calls.length === 1);
      settings.close();
      await waitFor(() => ended.length === 4);
      expect(lastAsked()[1]).toMatchObject({
        aborted: true,
      });
    });
  });
}
