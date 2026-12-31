import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import type { InMemoryApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  ChatSecretStore,
  setChatSecretStoreForTests,
} from '../../agent-secrets/chat-secret-store';
import * as githubPatEnv from '../../lib/github-pat-env';
import * as userEnvironment from '../../lib/user-environment-runtime';
import type { SendableBrowserWindow } from '../../lib/window-send';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  hideQuestionsForDaemonTurn,
  runForDaemonTurn,
} from '../daemon-turn-requests';
import { resolveApproval } from '../pending-approvals';
import {
  requestApprovalDecision,
  type ApprovalBridgeResult,
} from '../prompt-bridge';
import { holdStatedDaemonTurn } from '../stated-daemon-turns';

const CHAT = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const SECRET = 'canary-value-1234567890';
const HIDDEN = '[secret:API_KEY]';
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };

type Asked = Omit<ApprovalRequestEvent, 'requestId' | 'policyRevision'>;
type Shown = Partial<ApprovalRequestEvent>;

export const xorEncryption = {
  available: (): boolean => true,
  encrypt: (text: string): Buffer =>
    Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
  decrypt: (ciphertext: Buffer): string =>
    Buffer.from(ciphertext.map((byte) => byte ^ 0x5a)).toString('utf8'),
};

export function secretStoreIn(dir: string): ChatSecretStore {
  return new ChatSecretStore({
    filePath: () => join(dir, 'chat-secrets.json'),
    auditFilePath: () => join(dir, 'audit.jsonl'),
    encryption: xorEncryption,
  });
}

interface Harness<Window extends SendableBrowserWindow> {
  readonly daemon: InMemoryApprovalDaemon;
  readonly fakeWindow: () => Window;
  readonly requestsTo: (window: Window) => ApprovalRequestEvent[];
  readonly responder: (window: Window) => { id: string; owners: object[] };
  readonly flush: () => Promise<void>;
  readonly setClientWindow: (window: Window | null) => void;
  readonly attention: { readonly mark: jest.Mock };
}

export function describeDaemonTurnRequests<
  Window extends SendableBrowserWindow,
>({
  daemon,
  fakeWindow,
  requestsTo,
  responder,
  flush,
  setClientWindow,
  attention,
}: Harness<Window>): void {
  describe('CAN-9905: what the app asks the person for a turn in core-daemon', () => {
    let dir: string;
    let window: Window;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'daemon-turn-requests-'));
      window = fakeWindow();
      setClientWindow(window);
      daemon.calls.length = 0;
      attention.mark.mockClear();
      const store = secretStoreIn(dir);
      await store.put(CHAT, { API_KEY: SECRET });
      setChatSecretStoreForTests(store);
    });
    afterEach(async () => {
      setChatSecretStoreForTests(null);
      setClientWindow(null);
      daemon.disconnect();
      daemon.calls.length = 0;
      await flush();
      await rm(dir, { recursive: true, force: true });
    });

    const request = (event: Partial<Asked>): Promise<ApprovalBridgeResult> =>
      requestApprovalDecision({
        sessionKey: 'session-1',
        event: {
          ...CHAT,
          provider: 'claude',
          title: 'Run a tool',
          details: { kind: 'tool', toolName: 'app.action' },
          ...event,
        },
        getWindow: () => window,
        revalidate: () => Promise.resolve('prompt'),
      });
    const inTurn = (
      event: Partial<Asked>,
    ): Promise<{ result: ApprovalBridgeResult; unhidden: boolean }> =>
      runForDaemonTurn(CHAT, () => request(event));
    const settled = async (): Promise<void> => {
      for (let tries = 0; tries < 50; tries += 1) {
        if (requestsTo(window).length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const shownFor = async (
      asking: Promise<unknown>,
      decision = ALLOW,
    ): Promise<Shown> => {
      await settled();
      const [shown] = requestsTo(window);
      if (!shown) throw new Error('Nothing was asked.');
      await resolveApproval(
        shown.requestId,
        decision,
        responder(window),
        CHAT,
        shown.policyRevision,
      );
      await asking;
      return shown;
    };

    it('hides a saved value everywhere the request is shown or kept, and offers no rule that holds it', async () => {
      const path = `/wt/${SECRET}.txt`;
      const encoded = Buffer.from(SECRET).toString('base64');
      const shown = await shownFor(
        inTurn({
          title: `Save ${SECRET}?`,
          description: `Sends ${encoded}.`,
          details: { kind: 'file-write', path, reason: SECRET },
          suggestedTarget: { kind: 'file-write', path },
        }),
      );
      expect(shown).toMatchObject({
        title: `Save ${HIDDEN}?`,
        description: `Sends ${HIDDEN}.`,
        details: {
          kind: 'file-write',
          path: `/wt/${HIDDEN}.txt`,
          reason: HIDDEN,
        },
      });
      expect(shown).not.toHaveProperty('suggestedTarget');
      const kept = JSON.stringify([daemon.calls, attention.mark.mock.calls]);
      expect(kept).toContain(HIDDEN);
      for (const value of [SECRET, encoded]) expect(kept).not.toContain(value);
    });

    describe('CAN-9908: values of the Settings', () => {
      const VARIABLE = 'made-up-variable-4711';
      const TOKEN = 'made-up-github-token-4712';
      let variables: jest.SpyInstance;
      let token: jest.SpyInstance;

      beforeEach(() => {
        variables = jest
          .spyOn(userEnvironment, 'resolveRuntimeEnvironmentSecrets')
          .mockReturnValue({ tracker_key: VARIABLE, VERBOSE: 'true' });
        token = jest
          .spyOn(githubPatEnv, 'readGitHubPatForExecution')
          .mockReturnValue(TOKEN);
      });
      afterEach(() => {
        variables.mockRestore();
        token.mockRestore();
      });

      it('are hidden where the request is shown or kept, also once replaced, and a short one stays readable', async () => {
        const path = `/wt/${VARIABLE}.txt`;
        const asked = {
          title: `Save true ${VARIABLE}?`,
          description: `Sends ${TOKEN}.`,
          details: { kind: 'file-write', path } as const,
          suggestedTarget: { kind: 'file-write', path } as const,
        };
        const hidden = {
          title: 'Save true [secret:TRACKER_KEY]?',
          description: 'Sends [secret:GH_TOKEN].',
          details: {
            kind: 'file-write',
            path: '/wt/[secret:TRACKER_KEY].txt',
          },
        };
        const shown = await shownFor(inTurn(asked));
        expect(shown).toMatchObject(hidden);
        expect(shown).not.toHaveProperty('suggestedTarget');
        const kept = JSON.stringify([daemon.calls, attention.mark.mock.calls]);
        expect(kept).toContain('[secret:TRACKER_KEY]');
        expect(kept).not.toContain('made-up');
        variables.mockReturnValue({ tracker_key: 'replaced-value-4713' });
        token.mockReturnValue(null);
        window = fakeWindow();
        setClientWindow(window);
        await expect(shownFor(inTurn(asked))).resolves.toMatchObject(hidden);
      });

      it.each(['variables', 'token'] as const)(
        'ask nobody while the %s cannot be read',
        async (source) => {
          (source === 'token' ? token : variables).mockImplementation(() => {
            throw new Error(VARIABLE);
          });
          await expect(inTurn({ title: `Use ${VARIABLE}?` })).rejects.toThrow(
            DAEMON_TURN_REQUEST_UNHIDDEN,
          );
          expect(requestsTo(window)).toEqual([]);
          expect(daemon.calls).toEqual([]);
        },
      );
    });

    it('sends a request without a saved value as it was asked, with its rule', async () => {
      const suggestedTarget = { kind: 'tool', toolName: 'app.action' } as const;
      const asked = {
        title: 'Run it on site abc?',
        details: { ...suggestedTarget, inputSummary: '{"id":"abc"}' },
        suggestedTarget,
      };
      const store = secretStoreIn(dir);
      await store.put(CHAT, { SHORT: 'abc' });
      setChatSecretStoreForTests(store);
      await expect(shownFor(inTurn(asked))).resolves.toMatchObject(asked);
    });

    it.each([
      ['no secret is saved', undefined],
      ['the secrets cannot be read', '{"version":2}'],
    ])(
      'asks only while it can tell what to hide: %s',
      async (_state, stored) => {
        const other = await mkdtemp(join(tmpdir(), 'daemon-turn-requests-'));
        if (stored !== undefined)
          await writeFile(join(other, 'chat-secrets.json'), stored);
        setChatSecretStoreForTests(secretStoreIn(other));
        try {
          const asked = { title: `Use ${SECRET}?` };
          if (stored === undefined) {
            await expect(shownFor(inTurn(asked))).resolves.toMatchObject(asked);
            return;
          }
          await expect(inTurn(asked)).rejects.toThrow(
            DAEMON_TURN_REQUEST_UNHIDDEN,
          );
          await expect(
            runForDaemonTurn(CHAT, () =>
              request(asked).catch(() => 'not allowed'),
            ),
          ).resolves.toEqual({ result: 'not allowed', unhidden: true });
          expect(requestsTo(window)).toEqual([]);
          expect(daemon.calls).toEqual([]);
        } finally {
          await rm(other, { recursive: true, force: true });
        }
      },
    );

    it('shows no part of a long value where a text is cut, with or without a mark', async () => {
      const long = `-----BEGIN ${'PRIVATE'} KEY-----\n${randomBytes(1_200).toString('base64')}`;
      const store = secretStoreIn(dir);
      await store.put(CHAT, { KEY: long });
      setChatSecretStoreForTests(store);
      const part = long.slice(0, 900);
      const shown = await shownFor(
        inTurn({
          title: `${'x'.repeat(3_500)}${long}`,
          description: `Sends ${part}\u2026`,
          details: {
            kind: 'file-write',
            path: '/wt/key.pem',
            change: {
              kind: 'write',
              content: `${'y'.repeat(200)}${part}`,
              truncated: true,
            },
          },
        }),
      );
      expect(shown).toMatchObject({
        title: `${'x'.repeat(3_500)}[secret:KEY]`,
        description: 'Sends [secret:KEY]\u2026',
        details: {
          change: { content: `${'y'.repeat(200)}[secret:KEY]` },
        },
      });
      expect(JSON.stringify(daemon.calls)).not.toContain('BEGIN PRIVATE');
    });

    it('covers a call whose own context was lost, and leaves the turns the app runs as they were', async () => {
      const release = holdStatedDaemonTurn(CHAT, 'ask');
      try {
        await expect(
          shownFor(request({ title: `Use ${SECRET}?` })),
        ).resolves.toMatchObject({ title: `Use ${HIDDEN}?` });
      } finally {
        release();
      }
      const other = { ...CHAT, chatId: 'chat-2' };
      const asking = runForDaemonTurn(other, () =>
        request({ title: `Use ${SECRET}?` }),
      );
      await flush();
      const shown = requestsTo(window).at(-1);
      expect(shown?.title).toBe(`Use ${SECRET}?`);
      await resolveApproval(
        shown?.requestId ?? '',
        ALLOW,
        responder(window),
        CHAT,
        shown?.policyRevision,
      );
      await asking;
    });

    it('hides a question and hands back the option the action knows', async () => {
      const ask = (options: string[]): ReturnType<typeof answersOf> =>
        runForDaemonTurn(CHAT, () => answersOf(options)).then(
          ({ result }) => result,
        );
      const answersOf = async (
        options: string[],
      ): Promise<{ shown: unknown; picked: unknown }> => {
        const { questions, answered } = await hideQuestionsForDaemonTurn(CHAT, [
          { question: `Delete ${SECRET}?`, options },
        ]);
        const answers = answered([
          {
            question: questions[0]?.question ?? '',
            selectedOptions: [questions[0]?.options[0] ?? ''],
          },
        ]);
        return { shown: questions, picked: answers[0]?.selectedOptions };
      };
      await expect(ask([`Delete ${SECRET}`, 'Keep it'])).resolves.toEqual({
        shown: [
          {
            question: `Delete ${HIDDEN}?`,
            options: [`Delete ${HIDDEN}`, 'Keep it'],
          },
        ],
        picked: [`Delete ${SECRET}`],
      });
      await expect(ask([SECRET, HIDDEN])).rejects.toThrow(
        DAEMON_TURN_REQUEST_UNHIDDEN,
      );
    });
  });
}
