import type {
  ChatInterfaceMode,
  FileReference,
  HookChatTabStartedEvent,
} from '@canopy/desktop-shared/types';
import type {
  MainPromptRouteHarness,
  MainPromptRouteIdentity,
} from './main-prompt-route-suite';

type Params = Record<string, unknown>;

export type MainPromptTerminalFault =
  | 'window_came_first'
  | 'signed_out'
  | 'dies_before_session'
  | 'dies_after_prepare'
  | 'superseded_before_spawn'
  | 'legacy_starting'
  | 'other_prompt'
  | 'dies_after_start'
  | 'start_unanswered';

export type MainPromptWorkspaceOwner =
  | 'named'
  | 'personal'
  | 'other'
  | 'unread'
  | 'unreadable';
export const MAIN_PROMPT_OTHER_ORGANIZATION =
  '5c1d8e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
export const MAIN_PROMPT_SIDEBAR_ORGANIZATION =
  '9e7f6a5b-4c3d-4b2a-9f1e-0d9c8b7a6f5e';

export interface MainPromptTerminalLaunch {
  readonly request: Params & { readonly chatId: string };
  readonly executionContext: string | undefined;
  readonly workOwner: unknown;
  readonly initialPromptOrigin: string;
  ceiling: string | undefined;
  readonly pluginSelections: unknown;
}

export interface MainPromptKindsHarness extends MainPromptRouteHarness {
  readonly openChatsInTerminal: (mode: ChatInterfaceMode) => void;
  readonly mentionFiles: (files: readonly FileReference[]) => void;
  readonly setWorkspaceOwner: (owner: MainPromptWorkspaceOwner) => void;
  readonly setOwnerAtTurn: (owner: MainPromptWorkspaceOwner) => void;
  readonly setMembership: (account: {
    readonly signedIn: boolean;
    readonly organizations: readonly string[];
  }) => void;
  readonly assignHarness: (harness: 'claude' | 'codex') => Promise<void>;
  readonly roundTripQueue: (identity: MainPromptRouteIdentity) => Promise<void>;
  readonly restrictHook: () => void;
  readonly terminalLaunches: () => readonly MainPromptTerminalLaunch[];
  readonly terminalRuns: () => readonly string[];
  readonly terminalCleanups: () => readonly string[];
  readonly setTerminalFault: (fault: MainPromptTerminalFault) => void;
  readonly readyStop: (chatId: string) => Promise<() => void>;
  readonly duringTerminalLaunch: (run: () => void) => void;
  readonly afterTerminalStart: (run: () => void) => void;
  readonly storedAccount: (chatId: string) => string | undefined;
  readonly startedChats: () => readonly HookChatTabStartedEvent[];
}

const NAMED_OWNER = {
  kind: 'organization',
  organizationId: '0b0f7a52-6d0e-4c0f-9d53-2f4c8a1e7b11',
};
const ORGANIZATION = `org:${NAMED_OWNER.organizationId}`;
const MAY_HAVE_STARTED: readonly unknown[] = [
  expect.stringContaining('may have started'),
];

export function registerMainPromptKindsSuite(
  harness: MainPromptKindsHarness,
): void {
  describe('row 53: whose work a chat main starts is, and its terminal (CAN-10760)', () => {
    const operations = (): string[] =>
      harness.calls().map(({ operation }) => operation);
    const hookChat = (
      identity: MainPromptRouteIdentity,
      executionContext?: string,
    ): Promise<unknown> =>
      harness.launchHookChat(identity, {
        model: 'claude-sonnet-4-6',
        ...(executionContext && { executionContext }),
      });

    beforeEach(() => {
      harness.useMainRoute();
      harness.releaseWorktree();
    });

    it("a hook's chat runs bound to its organization before its prompt leaves", async () => {
      await expect(
        hookChat(await harness.runIdentity(), ORGANIZATION),
      ).resolves.toMatchObject({ status: 'started' });
      expect(harness.mainDispatches()).toMatchObject([
        { owner: ORGANIZATION, account: ORGANIZATION, workOwner: NAMED_OWNER },
      ]);
      expect(harness.mainRuns()).toHaveLength(1);
    });

    it('is refused before anything is created when the account is not in the organization its work belongs to', async () => {
      harness.setWorkspaceOwner('other');
      harness.setMembership({
        signedIn: true,
        organizations: [NAMED_OWNER.organizationId],
      });
      await expect(
        hookChat(await harness.runIdentity(), ORGANIZATION),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'account_unavailable' } },
      });
      expect(harness.calls()).toEqual([]);
      expect(harness.mainDispatches()).toEqual([]);
    });

    it.each([
      ['a chat', 'personal' as const, false],
      ['a chat', 'unread' as const, false],
      ['a terminal', 'personal' as const, true],
    ])(
      'never sends the prompt of %s whose owner became %s after the check',
      async (_kind, atTurn, inTerminal) => {
        if (inTerminal) harness.openChatsInTerminal('claude-code');
        harness.setOwnerAtTurn(atTurn);
        await expect(
          hookChat(await harness.runIdentity(), ORGANIZATION),
        ).rejects.toMatchObject({
          payload: { details: { reason: 'account_changed' } },
        });
        expect(operations()).not.toContain('core.chat.message.send');
        expect(harness.mainDispatches()).toEqual([]);
        expect(harness.terminalLaunches()).toEqual([]);
        expect(harness.chatErrors()).toEqual([
          expect.stringContaining("wasn't sent") as string,
        ]);
      },
    );

    describe("a hook's Claude chat that opens in the Claude Code terminal", () => {
      beforeEach(() => harness.openChatsInTerminal('claude-code'));

      const launchUntil = async (
        ready: () => boolean,
      ): Promise<MainPromptRouteIdentity> => {
        const identity = await harness.runIdentity();
        void hookChat(identity).catch(() => undefined);
        await harness.until(ready, 'the fault');
        await harness.restart();
        harness.releaseWorktree();
        return identity;
      };

      it('starts its terminal once with the prompt, no wider than the hook may run at as it launches', async () => {
        harness.setWorkspaceDefaultMode('full-access');
        harness.onCreate(() => harness.setWorkspaceDefaultMode('ask'));
        const identity = await harness.runIdentity();
        await expect(hookChat(identity, ORGANIZATION)).resolves.toMatchObject({
          status: 'started',
        });
        expect(operations()).toEqual([
          'core.chat.create',
          'core.chat.message.send',
        ]);
        expect(harness.mainDispatches()).toEqual([]);
        expect(harness.terminalLaunches()).toMatchObject([
          {
            ceiling: 'ask',
            executionContext: ORGANIZATION,
            workOwner: NAMED_OWNER,
            initialPromptOrigin: 'main',
          },
        ]);
        await expect(hookChat(identity, ORGANIZATION)).resolves.toMatchObject({
          status: 'already_started',
        });
        expect(harness.terminalRuns()).toEqual(['Review']);
      });

      it('ends its terminal when the person stops it as it starts', async () => {
        const identity = await harness.runIdentity();
        const chatId = `chat-hook-${identity.operationId}-0`;
        harness.afterTerminalStart(await harness.readyStop(chatId));
        await expect(hookChat(identity)).resolves.toMatchObject({
          status: 'started',
        });
        expect(harness.terminalCleanups()).toEqual([chatId]);
      });

      it.each(['core.chat.create', 'core.chat.message.send'])(
        'is replayed after main stopped at %s, and starts its terminal once',
        async (operation) => {
          harness.setFault({ operation, kind: 'dies_after', times: 1 });
          const identity = await launchUntil(() =>
            operations().includes(operation),
          );
          await harness.finished(identity);
          expect(harness.terminalRuns()).toHaveLength(1);
        },
        harness.restartTimeoutMs,
      );

      it.each([
        ['other_prompt', 0],
        ['dies_after_start', 1],
      ] as const)(
        'never starts a terminal again that may have started (%s)',
        async (fault, runs) => {
          harness.openWindow();
          harness.setTerminalFault(fault);
          await launchUntil(() =>
            runs > 0
              ? harness.terminalRuns().length > 0
              : harness.terminalLaunches().length > 0,
          );
          harness.openWindow();
          await harness.until(() => harness.notices().length > 0, 'the notice');
          expect(harness.notices()).toEqual(MAY_HAVE_STARTED);
          expect(harness.terminalRuns()).toHaveLength(runs);
        },
        harness.restartTimeoutMs,
      );
    });
  });
}
