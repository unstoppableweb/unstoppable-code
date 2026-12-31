import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import type {
  ClaudeModsGetArgs,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
  ClaudeProjectServers,
} from '@canopy/protocol/claude-mods';
import {
  ClaudeProjectServersAnswers,
  ClaudeProjectServersNotice,
} from '@canopy/ui-app/capability';

const digest = (letter: string): string => `sha256:${letter.repeat(64)}`;
const ASKED: ClaudeProjectServers = {
  pluginId: 'tidy@market',
  folder: '/work/my-app',
  project: 'My app',
  contentDigest: digest('a'),
  servers: [
    { name: 'docs', command: 'run-docs' },
    { name: 'far', helper: 'get-token' },
  ],
  runsHooks: false,
  available: true,
  answer: 'none',
};

export function registerClaudeProjectServersSuite(): void {
  describe('The question about plugin servers that only a project turns on (CAN-9909)', () => {
    let host: HTMLElement;
    let root: Root;
    let asked: readonly ClaudeProjectServers[];
    let reads: ClaudeModsGetArgs[];
    let sent: ClaudeModsUpdate[];
    let answers: (update: ClaudeModsUpdate) => ClaudeModsUpdateResult;
    let chats = 0;

    const state = (): Extract<ClaudeModsUpdateResult, { ok: true }> => ({
      ok: true,
      state: {
        enabled: true,
        modsDisabled: false,
        authorityUnreadable: false,
        projectServers: asked,
      },
    });
    const client = (claudeModAdmission: boolean): CanopyClient =>
      ({
        capabilities: { claudeModAdmission },
        query: (_name: string, args: ClaudeModsGetArgs): Promise<unknown> => {
          reads.push(args);
          return Promise.resolve(state().state);
        },
        command: (
          _name: string,
          update: ClaudeModsUpdate,
        ): Promise<unknown> => {
          sent.push(update);
          return Promise.resolve(answers(update));
        },
      }) as never;

    beforeEach(() => {
      asked = [ASKED];
      reads = [];
      sent = [];
      answers = (update): ClaudeModsUpdateResult => {
        if (update.action === 'answer-project-servers')
          asked = asked.map((each) =>
            each.pluginId === update.pluginId
              ? { ...each, answer: update.allowed ? 'allowed' : 'refused' }
              : each,
          );
        return state();
      };
      chats += 1;
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(() => {
      act(() => root.unmount());
      host.remove();
    });

    const show = async (node: ReactNode, mayAnswer = true): Promise<void> => {
      await act(async () => {
        root.render(
          <CanopyClientProvider client={client(mayAnswer)}>
            {node}
          </CanopyClientProvider>,
        );
        await Promise.resolve();
      });
    };
    const context = (): {
      projectId: string;
      worktreeId: string;
      chatId: string;
    } => ({ projectId: 'ws', worktreeId: 'ws', chatId: `chat-${chats}` });
    const press = async (testId: string): Promise<void> => {
      const button = host.querySelector<HTMLElement>(
        `[data-testid="${testId}"]`,
      );
      if (!button) throw new Error(`No ${testId}`);
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
    };

    it('names the plugin, the project and the servers, and says where a yes starts them', async () => {
      await show(<ClaudeProjectServersNotice context={context()} />);
      const text = host.textContent ?? '';
      for (const part of [
        'Allow the servers of “Tidy” in My app?',
        '/work/my-app',
        'chats that run in the background service keep it off until you say yes',
        'its server programs start on this computer',
        "Servers: docs (run-docs), far (helper program get-token). Arguments and other settings aren't shown.",
        "Your yes covers the plugin's own files, not other programs those servers run, such as a script in the project.",
      ])
        expect(text).toContain(part);
      expect(text).not.toContain('hooks');
      expect(reads).toEqual([{ context: context(), projectServers: true }]);
      await show(
        <ClaudeProjectServersNotice context={context()} onAnotherComputer />,
      );
      expect(host.textContent).toContain('start on the computer this chat');
      asked = [{ ...ASKED, runsHooks: true }];
      act(() => root.unmount());
      root = createRoot(host);
      await show(<ClaudeProjectServersNotice context={context()} />);
      expect(host.textContent).toContain('It also runs the hooks');
    });

    it('sends the digest that was shown, and says when the servers start', async () => {
      await show(<ClaudeProjectServersNotice context={context()} />);
      await press('claude-project-servers-allow');
      expect(sent).toEqual([
        {
          action: 'answer-project-servers',
          pluginId: ASKED.pluginId,
          contentDigest: ASKED.contentDigest,
          allowed: true,
          context: context(),
        },
      ]);
      expect(host.textContent).toContain('“Tidy” allowed in My app');
    });

    it('says that a plugin is off, or that its servers start, only of chats the background service runs, because a chat the app still runs starts them unasked', async () => {
      const claims = async (
        node: ReactNode,
        answer: ClaudeProjectServers['answer'],
        pressed?: string,
      ): Promise<string[]> => {
        asked = [{ ...ASKED, answer }];
        act(() => root.unmount());
        root = createRoot(host);
        await show(node);
        if (pressed !== undefined) await press(pressed);
        return (host.textContent ?? '')
          .split(/(?<=[.?])\s*/)
          .filter((each) => /\boff\b|next message/.test(each));
      };
      const notice = <ClaudeProjectServersNotice context={context()} />;
      const shown = [
        await claims(notice, 'none'),
        await claims(notice, 'none', 'claude-project-servers-allow'),
        await claims(<ClaudeProjectServersAnswers />, 'changed'),
      ];
      expect(shown.map((each) => each.length)).toEqual([1, 1, 1]);
      for (const each of shown.slice(0, 2).flat())
        expect(each).toContain('that run in the background service');
      expect(shown[2]?.join()).toContain('these chats keep it off');
      expect(host.textContent).toContain('that run in the background service.');
    });

    it('goes away after a no and stays away for the same content', async () => {
      await show(<ClaudeProjectServersNotice context={context()} />);
      await press('claude-project-servers-refuse');
      expect(sent).toMatchObject([{ allowed: false }]);
      expect(host.textContent).toBe('');
      asked = [{ ...ASKED, contentDigest: digest('b'), answer: 'changed' }];
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
      });
      expect(host.textContent).toContain('Changed since you answered');
    });

    it('asks again about the new content when it changed after the question', async () => {
      await show(<ClaudeProjectServersNotice context={context()} />);
      answers = (): ClaudeModsUpdateResult => {
        asked = [{ ...ASKED, contentDigest: digest('b') }];
        return { ok: false, code: 'digest-changed' };
      };
      await press('claude-project-servers-allow');
      expect(host.textContent).toContain(
        'changed since the question was shown',
      );
      await press('claude-project-servers-allow');
      expect(sent.at(-1)).toMatchObject({ contentDigest: digest('b') });
    });

    it('is not shown for an answer already given, or to someone who may not answer', async () => {
      for (const answer of ['allowed', 'refused'] as const) {
        asked = [{ ...ASKED, answer }];
        await show(<ClaudeProjectServersNotice context={context()} />);
        expect(host.textContent).toBe('');
      }
      asked = [ASKED];
      reads = [];
      await show(<ClaudeProjectServersNotice context={context()} />, false);
      expect(host.textContent).toBe('');
      expect(reads).toEqual([]);
    });

    it('lists every answer in Settings, where a person can change it', async () => {
      const other = { ...ASKED, folder: '/work/other' };
      asked = [
        { ...ASKED, answer: 'allowed' },
        { ...other, answer: 'refused', available: false, servers: [] },
      ];
      await show(<ClaudeProjectServersAnswers />);
      expect(reads).toEqual([{ projectServers: true }]);
      const toggles = [
        ...host.querySelectorAll<HTMLButtonElement>(
          '[data-testid="claude-project-servers-toggle"]',
        ),
      ];
      expect(
        toggles.map((each) => [
          each.getAttribute('aria-checked'),
          each.disabled,
        ]),
      ).toEqual([
        ['true', false],
        ['false', true],
      ]);
      expect(host.textContent).toContain('/work/other');
      await press('claude-project-servers-toggle');
      expect(sent).toEqual([
        {
          action: 'answer-project-servers',
          pluginId: ASKED.pluginId,
          folder: ASKED.folder,
          contentDigest: ASKED.contentDigest,
          allowed: false,
        },
      ]);
    });
  });
}
