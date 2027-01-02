import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import type {
  AgentSettingsQuestion,
  ClaudeModsGetArgs,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
import {
  AgentSettingsNotice,
  ClaudeCodeMcpDetail,
} from '@canopy/ui-app/capability';

const QUESTION: AgentSettingsQuestion = {
  files: [
    { path: '/work/.mcp.json', fingerprint: 'a', kind: 'new' },
    { path: '/work/.claude/settings.json', fingerprint: 'b', kind: 'changed' },
  ],
  unsearched: false,
  project: 'My app',
};

export function registerAgentSettingsNoticeSuite(): void {
  describe('The question about changed agent settings (CAN-10760)', () => {
    let host: HTMLElement;
    let root: Root;
    let question: AgentSettingsQuestion | null;
    let reads: ClaudeModsGetArgs[];
    let sent: ClaudeModsUpdate[];
    let answer: () => ClaudeModsUpdateResult;
    let chats = 0;

    const state = (): Extract<ClaudeModsUpdateResult, { ok: true }> => ({
      ok: true,
      state: {
        enabled: false,
        modsDisabled: false,
        authorityUnreadable: false,
        agentSettings: question,
      },
    });
    const context = (): {
      projectId: string;
      worktreeId: string;
      chatId: string;
    } => ({ projectId: 'ws', worktreeId: 'ws', chatId: `settings-${chats}` });
    const show = async (): Promise<void> => {
      const client = {
        capabilities: { claudeModAdmission: false },
        query: (_name: string, args: ClaudeModsGetArgs): Promise<unknown> => {
          reads.push(args);
          return Promise.resolve(state().state);
        },
        command: (
          _name: string,
          update: ClaudeModsUpdate,
        ): Promise<unknown> => {
          sent.push(update);
          return Promise.resolve(answer());
        },
      } as unknown as CanopyClient;
      await act(async () => {
        root.render(
          <CanopyClientProvider client={client}>
            <AgentSettingsNotice context={context()} />
          </CanopyClientProvider>,
        );
        await Promise.resolve();
      });
    };
    const press = async (selector: string): Promise<void> => {
      const button = host.querySelector<HTMLElement>(selector);
      if (!button) throw new Error(`No ${selector}`);
      await act(async () => {
        button.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    const ALLOW = '[data-testid="agent-settings-allow"]';

    beforeEach(() => {
      question = QUESTION;
      reads = [];
      sent = [];
      answer = (): ClaudeModsUpdateResult => {
        question = null;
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

    it.each([
      [
        'settings_changed',
        "Review the changed agent settings in this project's chat first. If you trust the changes, choose Allow, then try logging in again.",
      ],
      [
        'settings_unavailable',
        "We couldn't check this project's agent settings, so the login didn't start. Try again.",
      ],
    ] as const)('shows the login message for %s', async (status, message) => {
      act(() => {
        root.render(
          <ClaudeCodeMcpDetail
            name="Calendar"
            serverName="calendar"
            server={{ name: 'calendar', status: 'needs_login' }}
            checking={false}
            onSignIn={() => Promise.resolve(status)}
            onCancelSignIn={() => Promise.resolve()}
            onRecheck={() => undefined}
            McpServerLogoComponent={() => null}
          />,
        );
      });
      const button = Array.from(host.querySelectorAll('button')).find(
        (item) => item.textContent === 'Log in',
      );
      if (!button) throw new Error('Missing Log in button');
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
      expect(host.textContent).toContain(message);
    });

    it('names every file, and does not say who changed them', async () => {
      await show();
      const text = host.textContent ?? '';
      for (const part of [
        'Use the changed agent settings of My app?',
        "we can't tell who changed them",
        'New: /work/.mcp.json',
        'Changed: /work/.claude/settings.json',
      ])
        expect(text).toContain(part);
      expect(reads).toEqual([{ agentSettings: true, context: context() }]);
    });

    it('agrees to exactly what was shown and goes away', async () => {
      await show();
      await press(ALLOW);
      expect(sent).toEqual([
        {
          action: 'agree-agent-settings',
          files: QUESTION.files.map(({ path, fingerprint }) => ({
            path,
            fingerprint,
          })),
          context: context(),
        },
      ]);
      expect(host.textContent).toBe('');
    });

    it('shows the files again when one changed since', async () => {
      await show();
      answer = (): ClaudeModsUpdateResult => {
        question = {
          ...QUESTION,
          files: [{ path: '/work/.codex/x', fingerprint: 'c', kind: 'new' }],
        };
        return { ok: false, code: 'digest-changed' };
      };
      await press(ALLOW);
      expect(host.textContent).toContain('A file changed since');
      expect(host.textContent).toContain('/work/.codex/x');
      expect(host.textContent).not.toContain('/work/.mcp.json');
    });

    it('offers no yes for folders that could not be checked', async () => {
      question = { files: [], unsearched: true };
      await show();
      expect(host.textContent).toContain("couldn't be checked");
      expect(host.querySelector(ALLOW)).toBeNull();
    });

    it('stays away once dismissed, until something else changes', async () => {
      await show();
      await press('[aria-label="Dismiss"]');
      expect(host.textContent).toBe('');
      act(() => root.unmount());
      root = createRoot(host);
      await show();
      expect(host.textContent).toBe('');
      question = {
        ...QUESTION,
        files: [{ path: '/work/.mcp.json', fingerprint: 'z', kind: 'changed' }],
      };
      act(() => root.unmount());
      root = createRoot(host);
      await show();
      expect(host.textContent).toContain('/work/.mcp.json');
    });

    it('comes back for each message that waits for the answer', async () => {
      const showAgain = async (waitingMessageId?: string): Promise<string> => {
        question = {
          ...QUESTION,
          ...(waitingMessageId !== undefined && { waitingMessageId }),
        };
        act(() => root.unmount());
        root = createRoot(host);
        await show();
        return host.textContent ?? '';
      };
      expect(await showAgain()).toContain('.codex');
      await press('[aria-label="Dismiss"]');
      expect(await showAgain()).toBe('');
      expect(await showAgain('m-1')).toContain('/work/.mcp.json');
      await press('[aria-label="Dismiss"]');
      expect(await showAgain('m-1')).toBe('');
      expect(await showAgain('m-2')).toContain('/work/.mcp.json');
    });

    it('shows nothing when nothing changed', async () => {
      question = null;
      await show();
      expect(host.textContent).toBe('');
    });
  });
}
