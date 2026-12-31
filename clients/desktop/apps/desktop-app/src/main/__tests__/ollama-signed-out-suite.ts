import {
  initModelHarnessAssignments,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type * as AiCreditsRoutingModule from '../agents/ai-credits-routing';
import { UNRUN_MESSAGE } from '../lib/unrun-message-refusal';

type Agent = 'claude' | 'codex';
type Provider = Agent | 'ollama';

export interface OllamaSignedOutHost {
  readonly message: (id: string) => {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
    readonly text: string;
  };
  readonly start: () => Promise<{
    readonly saved: jest.Mock;
    readonly launch: jest.SpyInstance;
  }>;
  readonly saveChat: (
    row: Pick<PersistedChatTab, 'model' | 'providerType' | 'executionHarness'>,
  ) => void;
  readonly send: (data: object, saved: jest.Mock) => Promise<unknown>;
}

const LOCAL = 'ollama-qwen3-coder';
const PAID = { claude: 'claude-sonnet-4-6', codex: 'gpt-5.5' } as const;
const AGENTS = ['codex', 'claude'] as const;
const CHATS = ['new', 'saved'] as const;
const MARKS = ["providerType: 'ollama'", 'only the model name'] as const;
const NOBODY = { claude: false, codex: false };
const BOTH = { claude: true, codex: true };
const OTHER = { claude: 'codex', codex: 'claude' } as const;
const SIGNED_OUT = {
  claude: "You're signed out of Claude.",
  codex: "You're signed out of Codex.",
} as const;

interface Sent {
  readonly agent: Agent;
  readonly chat: (typeof CHATS)[number];
  readonly model?: string;
  readonly namesModel?: boolean;
  readonly providerType?: Provider;
  readonly namesAgent?: boolean;
  readonly signedIn: Readonly<Record<Agent, boolean>>;
  readonly credits?: 'off' | 'on';
  readonly statesPayer?: boolean;
  readonly toolsOff?: boolean;
  readonly savedAs?: Provider;
}

interface GivenBack extends Omit<Sent, 'signedIn'> {
  readonly what: string;
  readonly payerCheck?: unknown;
}

const NOT_RUN = `threw CanopyOperationError: ${UNRUN_MESSAGE}`;

const RUNS_ONCE = {
  reason: 'none',
  payerCheck: 'nothing to pay in the app',
  refused: 'no',
  saves: 1,
  starts: 1,
};

export function registerOllamaSignedOutSuite(host: OllamaSignedOutHost): void {
  describe('an Ollama message while no provider is signed in (CAN-3166)', () => {
    const undo: (() => void)[] = [];
    let messages = 0;
    const replace = (target: object, fields: object): void => {
      const before = Object.keys(fields).map(
        (key) => [key, Object.getOwnPropertyDescriptor(target, key)] as const,
      );
      Object.assign(target, fields);
      undo.push(() => {
        for (const [key, was] of before) {
          if (was) Object.defineProperty(target, key, was);
          else Reflect.deleteProperty(target, key);
        }
      });
    };

    const signIn = (
      signedIn: Sent['signedIn'],
      credits: NonNullable<Sent['credits']>,
    ): void => {
      const answer = (provider: Agent): Promise<boolean> =>
        Promise.resolve(signedIn[provider]);
      replace(jest.requireMock<object>('../auth/provider-auth-state'), {
        isProviderNativelyAuthenticatedForRouting: answer,
        isProviderNativelyAuthenticatedBeforeRefusal: answer,
        peekProviderNativeAuthAvailability: () => signedIn,
      });
      const actual = jest.requireActual<typeof AiCreditsRoutingModule>(
        '../agents/ai-credits-routing',
      );
      actual.setAiCreditsRoutingModeCache(credits);
      undo.push(() => actual.clearAiCreditsRoutingModeCache());
      replace(jest.requireMock<object>('../agents/ai-credits-routing'), {
        signedOutRoutesToAiCredits: actual.signedOutRoutesToAiCredits,
        resolveAiCreditsRoutingActivation:
          actual.resolveAiCreditsRoutingActivation,
        resolveAiCreditsRoutingOverride: actual.resolveAiCreditsRoutingOverride,
      });
    };

    const send = async (
      sent: Sent,
      beforeSend?: () => Promise<void>,
    ): Promise<typeof RUNS_ONCE> => {
      const { agent, model, providerType } = sent;
      const { saved, launch } = await host.start();
      const owner = await import('../canopy-runtime/electron-daemon-owner');
      jest.mocked(owner.unservedTurnBilling).mockRestore();
      const payer = jest.spyOn(owner, 'unservedTurnBilling');
      signIn(sent.signedIn, sent.credits ?? 'off');
      initModelHarnessAssignments({
        revision: 1,
        assignments: [
          {
            modelId: LOCAL,
            source: 'ollama',
            harness: agent,
            defaultHarness: 'codex',
            configurable: true,
            overridden: agent !== 'codex',
            availableHarnesses: ['claude', 'codex'],
            chatHarnesses: ['claude', 'codex'],
          },
        ],
      });
      if (sent.chat === 'saved')
        host.saveChat({
          ...(model && { model }),
          providerType: sent.savedAs ?? providerType ?? agent,
          executionHarness: agent,
        });
      await beforeSend?.();
      messages += 1;
      const request = {
        ...host.message(`ollama-signed-out-${String(messages)}`),
        ...(model && sent.namesModel !== false && { model }),
        deferredToolsAllowed: sent.toolsOff !== true,
        ...(sent.statesPayer && {
          billing: {
            from: 'composer' as const,
            displayed: 'pending' as const,
            choice: { kind: 'default' as const },
          },
        }),
        ...(providerType && { providerType }),
        ...(sent.namesAgent !== false && { executionHarness: agent }),
      };
      const { chatKeptInApp } = await import('../lib/stored-send-settings');
      const reason = (await chatKeptInApp(request)) ?? 'none';
      const refused = await host.send(request, saved).then(
        (result) =>
          result && typeof result === 'object' && 'refusedSend' in result
            ? String((result.refusedSend as { message?: string }).message)
            : 'no',
        (error: unknown) => `threw ${String(error)}`,
      );
      const answers = await Promise.allSettled(
        payer.mock.results.map(({ value }) => value as Promise<unknown>),
      );
      const payerCheck =
        [
          ...new Set(
            answers.map((answer) =>
              answer.status === 'rejected'
                ? `threw ${String(answer.reason)}`
                : answer.value === undefined
                  ? RUNS_ONCE.payerCheck
                  : JSON.stringify(answer.value),
            ),
          ),
        ].join(', ') || 'never asked';
      return {
        reason,
        payerCheck,
        refused,
        saves: saved.mock.calls.length,
        starts: launch.mock.calls.length,
      };
    };

    afterEach(() => {
      for (const restore of undo.splice(0).reverse()) restore();
    });

    const LOCAL_CHATS = AGENTS.flatMap((agent) =>
      CHATS.flatMap((chat) => MARKS.map((mark) => ({ agent, chat, mark }))),
    );
    const marked = (mark: (typeof MARKS)[number]): Partial<Sent> =>
      mark === MARKS[0] ? { providerType: 'ollama' } : {};

    it.each(LOCAL_CHATS)(
      'runs on $agent in a $chat chat marked by $mark, with nobody signed in',
      async ({ agent, chat, mark }) => {
        expect(
          await send({
            agent,
            chat,
            model: LOCAL,
            signedIn: NOBODY,
            ...marked(mark),
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(LOCAL_CHATS)(
      'runs on $agent in a $chat chat marked by $mark, with both signed in',
      async ({ agent, chat, mark }) => {
        expect(
          await send({
            agent,
            chat,
            model: LOCAL,
            signedIn: BOTH,
            ...marked(mark),
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(AGENTS)(
      'runs on %s in a saved chat when the window does not name the agent, with nobody signed in',
      async (agent) => {
        expect(
          await send({
            agent,
            chat: 'saved',
            model: LOCAL,
            providerType: 'ollama',
            namesAgent: false,
            signedIn: NOBODY,
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(AGENTS)(
      'runs on %s when only the other provider is signed in',
      async (agent) => {
        expect(
          await send({
            agent,
            chat: 'new',
            model: LOCAL,
            providerType: 'ollama',
            signedIn: { ...NOBODY, [OTHER[agent]]: true },
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(AGENTS)(
      'runs on %s with nobody signed in while the AI Credits setting is on',
      async (agent) => {
        expect(
          await send({
            agent,
            chat: 'new',
            model: LOCAL,
            providerType: 'ollama',
            signedIn: NOBODY,
            credits: 'on',
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(AGENTS)(
      'is held back on %s by the check for a missing sign-in and nothing after it',
      async (agent) => {
        expect(
          await send(
            {
              agent,
              chat: 'new',
              model: LOCAL,
              providerType: 'ollama',
              signedIn: NOBODY,
            },
            async () => {
              const refusal =
                await import('../agents/no-billing-source-refusal');
              jest
                .spyOn(refusal, 'isNoBillingSourceRefusalCached')
                .mockReturnValue(false);
            },
          ),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(
      AGENTS.flatMap((agent) =>
        CHATS.flatMap((chat) =>
          ([agent, 'ollama'] as const).map((providerType) => ({
            agent,
            chat,
            providerType,
            model: PAID[agent],
          })),
        ),
      ),
    )(
      'never sends $model in a $chat chat marked $providerType, with nobody signed in',
      async (paid) => {
        const result = await send({ ...paid, signedIn: NOBODY });
        expect(result).toEqual({
          ...RUNS_ONCE,
          reason: 'billing',
          refused:
            paid.providerType === 'ollama'
              ? NOT_RUN
              : (expect.stringContaining(SIGNED_OUT[paid.agent]) as string),
          saves: 0,
          starts: 0,
        });
      },
      30_000,
    );

    it.each(AGENTS)(
      'runs on %s in a saved chat when the message names no model, with nobody signed in',
      async (agent) => {
        expect(
          await send({
            agent,
            chat: 'saved',
            model: LOCAL,
            namesModel: false,
            providerType: 'ollama',
            signedIn: NOBODY,
          }),
        ).toEqual(RUNS_ONCE);
      },
      30_000,
    );

    it.each(
      AGENTS.flatMap((agent): GivenBack[] => [
        {
          agent,
          what: 'a saved paid model the message does not name',
          chat: 'saved',
          model: PAID[agent],
          namesModel: false,
        },
        { agent, what: 'no known model', chat: 'new' },
        {
          agent,
          what: 'a gateway model named like a local one',
          chat: 'new',
          model: 'ollama-team@0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
          statesPayer: true,
          ...(agent === 'codex' && {
            payerCheck: expect.stringMatching(/^threw /) as unknown,
          }),
        },
      ]),
    )(
      "gives back a message marked providerType: 'ollama' on $agent with $what, with nobody signed in",
      async ({ payerCheck = RUNS_ONCE.payerCheck, ...chat }) => {
        const result = await send({
          ...chat,
          providerType: 'ollama',
          signedIn: NOBODY,
        });
        expect(result).toEqual({
          reason: 'billing',
          payerCheck,
          refused: NOT_RUN,
          saves: 0,
          starts: 0,
        });
      },
      30_000,
    );

    describe('ollama tools off:', () => {
      const LOGINS = [
        { login: 'both signed in', signedIn: BOTH },
        { login: 'nobody signed in', signedIn: NOBODY },
      ] as const;
      const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';

      it.each(
        AGENTS.flatMap((agent) =>
          LOGINS.flatMap((login) =>
            (['ollama', undefined] as const).map((providerType) => ({
              ...login,
              agent,
              providerType,
              named: providerType ?? 'no provider',
            })),
          ),
        ),
      )(
        'a chat saved as Ollama runs on $agent when the message names $named, with $login',
        async ({ agent, providerType, signedIn }) => {
          expect(
            await send({
              agent,
              chat: 'saved',
              savedAs: 'ollama',
              model: LOCAL,
              toolsOff: true,
              signedIn,
              ...(providerType && { providerType }),
            }),
          ).toEqual(RUNS_ONCE);
        },
        30_000,
      );

      it.each(
        AGENTS.flatMap((agent) =>
          LOGINS.flatMap((login) =>
            [
              { what: 'a paid model', model: PAID[agent] },
              { what: 'a gateway model', model: `team-model@${ORG}` },
              {
                what: 'a gateway model named like a local one',
                model: `ollama-team@${ORG}`,
              },
            ].map((marked) => ({ ...login, ...marked, agent })),
          ),
        ),
      )(
        'the Ollama mark never lets $what through on $agent, with $login',
        async ({ agent, model, signedIn }) => {
          const result = await send({
            agent,
            chat: 'saved',
            model,
            providerType: 'ollama',
            toolsOff: true,
            signedIn,
          });
          expect(result).toMatchObject({
            refused: expect.stringContaining(
              model === PAID[agent]
                ? 'This chat runs on another agent'
                : "This model cannot be used while this chat's tools are off",
            ) as string,
            saves: 0,
            starts: 0,
          });
        },
        30_000,
      );

      it.each(
        AGENTS.flatMap((agent) =>
          (['ollama', OTHER[agent]] as const).map((savedAs) => ({
            agent,
            savedAs,
            says:
              savedAs === 'ollama'
                ? 'This chat runs on another agent'
                : savedAs === 'claude'
                  ? 'This chat runs on Claude'
                  : 'This chat runs on Codex',
          })),
        ),
      )(
        'a chat saved as $savedAs does not change to a paid model of $agent',
        async ({ agent, savedAs, says }) => {
          expect(
            await send({
              agent,
              chat: 'saved',
              savedAs,
              model: PAID[agent],
              providerType: agent,
              toolsOff: true,
              signedIn: BOTH,
            }),
          ).toMatchObject({
            refused: expect.stringContaining(says) as string,
            saves: 0,
            starts: 0,
          });
        },
        30_000,
      );
    });
  });
}
