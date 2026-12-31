import { HelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import type {
  WorkerAgentHostResult,
  WorkerAgentVoiceRoute,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type * as AiCreditsRoutingModule from '../../agents/ai-credits-routing';
import type * as WorkOwnerModule from '../../agents/work-owner';
import {
  daemonChatTurnActive,
  turnChatSessionKey,
} from '../../account-proxy/daemon-chat-turns';
import { checkedWorkOwner } from '../../canopy-runtime/daemon-turn-credentials';
import {
  chatTurnWorkOwner,
  type ChatAccountChoice,
} from '../../canopy-runtime/daemon-turn-route-lease';
import type { HelperInvocation } from '../../ollama/helper-invocation';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import {
  answerVoiceRoute,
  type VoiceRouteDeps,
} from '../provider-language-model';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const PERSONAL = { kind: 'personal' } as const;
const inOrg = (organizationId: string): WorkOwner => ({
  kind: 'organization',
  organizationId,
});
const LINKED_TO_A = 'project-linked-to-a';
const MOVED_TO_B = 'project-moved-to-b';
const LEFT_A = 'project-left-a';
const SIGNED_OUT = new HelperNoBillingSourceError('claude').message;
const TARGETS = '../../services/background-execution-context';
const LINKS = '../../services/workspace-target';

const brokerUrl = `http://127.0.0.1:41234/codex-gateway/${'e'.repeat(48)}`;
const claudeEnv = {
  ANTHROPIC_BASE_URL: brokerUrl,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};
type Resolved = Omit<HelperInvocation, 'dispose'>;
const direct: Resolved = {
  harness: 'claude',
  providerType: 'claude',
  source: 'claude-managed',
  resolvedModel: 'sonnet',
  aiCreditsRouted: false,
};
const credits: Resolved = {
  ...direct,
  sdkModel: 'credits-model',
  envOverride: claudeEnv,
  aiCreditsRouted: true,
};
const proxied: Resolved = {
  ...direct,
  envOverride: claudeEnv,
  accountProxyRouted: true,
};
const swapped: Resolved = {
  harness: 'codex',
  providerType: 'codex',
  source: 'ai-gateway',
  resolvedModel: 'swapped-model',
  sdkModel: 'gateway-model',
  codexConfig: {
    model_provider: 'canopy_org_gateway',
    model: 'gateway-model',
    model_providers: {
      canopy_org_gateway: {
        name: 'canopy_org_gateway',
        base_url: brokerUrl,
        wire_api: 'responses',
        requires_openai_auth: false,
      },
    },
  },
  aiCreditsRouted: true,
  modelGatewayRouted: true,
};

interface Asked {
  readonly routing: unknown;
  readonly payer: unknown;
  readonly subscription: unknown;
}

export function registerVoiceRouteSuite(): void {
  describe('the payer and route of a voice reply (CAN-9909 W89)', () => {
    const asked: Asked[] = [];
    const world: {
      selected: WorkspaceContext | null;
      signedIn: boolean;
      ownKey: boolean;
      mode: 'on' | 'off';
      blocked: readonly string[];
      creditsLackModel: boolean;
      fixed: Resolved | Error | undefined;
      choice: ChatAccountChoice | undefined;
    } = {
      selected: PERSONAL,
      signedIn: true,
      ownKey: false,
      mode: 'off',
      blocked: [],
      creditsLackModel: false,
      fixed: undefined,
      choice: undefined,
    };
    let disposed = 0;
    let chats = 0;
    const undo: (() => void)[] = [];

    beforeAll(() => {
      jest.doMock(TARGETS, () => ({
        resolveBackgroundWorkspaceTarget: (
          projectId: string,
        ): Promise<object> =>
          Promise.resolve({
            workspaceOwner: projectId === MOVED_TO_B ? inOrg(ORG_B) : PERSONAL,
            linkedPersonalCandidate: projectId === LINKED_TO_A,
          }),
      }));
      jest.doMock(LINKS, () => ({
        resolveWorkspaceTarget: (): Promise<object> =>
          Promise.resolve({ linkedOrganizationIds: [ORG_A] }),
      }));
    });
    afterAll(() => {
      forgetDoMock(jest, TARGETS);
      forgetDoMock(jest, LINKS);
    });

    beforeEach(async () => {
      asked.length = 0;
      disposed = 0;
      Object.assign(world, {
        selected: PERSONAL,
        signedIn: true,
        ownKey: false,
        mode: 'off',
        blocked: [],
        creditsLackModel: false,
        fixed: undefined,
        choice: undefined,
      });
      const { getWorkspaceContextService } =
        await import('../../lib/workspace-context-service');
      const service = getWorkspaceContextService();
      const state = jest.spyOn(service, 'getState').mockImplementation(() => {
        if (!world.selected) throw new Error('No account is known yet.');
        return { context: world.selected, revision: 0, organizations: [] };
      });
      const start = jest
        .spyOn(service, 'initialize')
        .mockRejectedValue(new Error('No account is known yet.'));
      undo.push(
        () => state.mockRestore(),
        () => start.mockRestore(),
      );
    });
    afterEach(() => {
      for (const each of undo.splice(0)) each();
    });

    const owners = (): typeof WorkOwnerModule =>
      jest.requireActual<typeof WorkOwnerModule>('../../agents/work-owner');

    const deps = (): VoiceRouteDeps => ({
      workOwners: owners(),
      accountChoice: () => Promise.resolve(world.choice),
      accountChoiceSettled: () => Promise.resolve(true),
      pinStanding: () => Promise.resolve('serves'),
      codexOnProxy: () => Promise.resolve(false),
      resolveHelperInvocation: async (_model, routing, options) => {
        asked.push({
          routing,
          payer: options?.workOwner,
          subscription: options?.subscriptionBillingOverride,
        });
        const dispose = (): void => {
          disposed += 1;
        };
        if (world.fixed instanceof Error) throw world.fixed;
        if (world.fixed) return { ...world.fixed, dispose };
        const { resolveAiCreditsRoutingDecision } = jest.requireActual<
          typeof AiCreditsRoutingModule
        >('../../agents/ai-credits-routing');
        const decision = await resolveAiCreditsRoutingDecision(
          routing,
          'claude',
          () => Promise.resolve(world.signedIn),
          options?.subscriptionBillingOverride,
          world.mode,
        );
        if (decision.kind === 'no-billing-source')
          throw new HelperNoBillingSourceError('claude');
        return { ...(decision.kind === 'route' ? credits : direct), dispose };
      },
      creditsLackModel: () => Promise.resolve(world.creditsLackModel),
      nativeAuthenticated: (provider) =>
        Promise.resolve(provider === 'codex' || world.signedIn),
      hasOwnKey: () => world.ownKey,
      policyBlocks: (model, owner) =>
        Promise.resolve(
          world.blocked.includes(`${String(model)} ${JSON.stringify(owner)}`),
        ),
    });

    const chatIn = (
      projectId: string,
      executionContext?: string,
    ): WorkerAgentVoiceRoute['chat'] => {
      chats += 1;
      return {
        projectId,
        worktreeId: 'worktree-1',
        chatId: `voice-route-chat-${chats}`,
        ...(executionContext !== undefined && { executionContext }),
      };
    };

    const typedPayer = async (
      chat: WorkerAgentVoiceRoute['chat'],
      send: boolean,
    ): Promise<WorkOwner> => {
      const { projectId, worktreeId, chatId, executionContext } = chat;
      const work = await chatTurnWorkOwner(
        { workspaceId: projectId, worktreeId, chatId },
        executionContext,
        owners(),
      );
      const owner = checkedWorkOwner(work, executionContext);
      if (send) expect(work.commit()).toBe(true);
      return owner;
    };

    const answer = (
      chat: WorkerAgentVoiceRoute['chat'],
      billing: Pick<
        WorkerAgentVoiceRoute,
        'chatCredits' | 'chatSubscription'
      > = {},
      guess: WorkOwner | null = null,
    ): ReturnType<typeof answerVoiceRoute> =>
      answerVoiceRoute(
        {
          kind: 'helper.route.resolve',
          model: 'sonnet',
          workspaceId: chat.projectId,
          workOwner: guess,
          routing: { onDeviceOnly: false },
          voice: { chat, thinkingLevel: 'high', ...billing },
        },
        new AbortController().signal,
        deps(),
      );
    const speak = async (
      ...asking: Parameters<typeof answer>
    ): Promise<WorkerAgentHostResult> => (await answer(...asking)).result;

    const routeFor = (payer: WorkOwner): object => ({
      status: 'route',
      route: { workOwner: payer },
    });
    const refused = (message: string): object => ({
      status: 'failure',
      message,
      voiceRefused: true,
    });

    it.each([
      [
        'started with an organization selected, then Personal was',
        LINKED_TO_A,
        undefined,
        { kind: 'organization', organizationId: ORG_A },
        PERSONAL,
        inOrg(ORG_A),
      ],
      [
        'started with Personal selected, then an organization was',
        LINKED_TO_A,
        undefined,
        PERSONAL,
        { kind: 'organization', organizationId: ORG_A },
        PERSONAL,
      ],
      [
        'saved as Personal, whose project then moved to an organization',
        MOVED_TO_B,
        'personal',
        PERSONAL,
        PERSONAL,
        inOrg(ORG_B),
      ],
    ] as const)(
      'bills a chat %s to the payer of a typed message',
      async (_name, project, saved, first, later, payer) => {
        const chat = chatIn(project, saved);
        world.selected = first;
        await typedPayer(chat, true);
        world.selected = later;
        const guess = payer.kind === 'personal' ? inOrg(ORG_A) : PERSONAL;
        await expect(speak(chat, {}, guess)).resolves.toMatchObject(
          routeFor(payer),
        );
        expect(asked).toMatchObject([{ payer }]);
        await expect(typedPayer(chat, false)).resolves.toEqual(payer);
      },
    );

    it('refuses a chat saved for an organization that no longer has its project, as a typed message is', async () => {
      const chat = chatIn(LEFT_A, `org:${ORG_A}`);
      await expect(typedPayer(chat, false)).rejects.toThrow();
      await expect(speak(chat, {}, inOrg(ORG_A))).resolves.toEqual(
        refused(
          "This chat's organization can't pay for it anymore. Start a new chat to talk.",
        ),
      );
      expect(asked).toEqual([]);
    });

    it('refuses when main cannot tell who pays, and starts nothing', async () => {
      const chat = chatIn(LINKED_TO_A);
      world.selected = null;
      await expect(speak(chat, {}, PERSONAL)).resolves.toEqual(
        refused("Couldn't check who pays for this chat. Try again."),
      );
      expect(asked).toEqual([]);
    });

    it('does not bind the chat to a payer', async () => {
      const chat = chatIn(LINKED_TO_A);
      await expect(speak(chat)).resolves.toMatchObject(routeFor(PERSONAL));
      world.selected = { kind: 'organization', organizationId: ORG_A };
      await expect(typedPayer(chat, true)).resolves.toEqual(inOrg(ORG_A));
    });

    it('keeps the payers of two overlapping replies in one project apart', async () => {
      const forA = chatIn(LINKED_TO_A);
      const forMe = chatIn(LINKED_TO_A);
      world.selected = { kind: 'organization', organizationId: ORG_A };
      await typedPayer(forA, true);
      world.selected = PERSONAL;
      await typedPayer(forMe, true);
      const [first, second] = await Promise.all([speak(forA), speak(forMe)]);
      expect(first).toMatchObject(routeFor(inOrg(ORG_A)));
      expect(second).toMatchObject(routeFor(PERSONAL));
      expect(asked.map(({ payer }) => payer)).toEqual(
        expect.arrayContaining([inOrg(ORG_A), PERSONAL]),
      );
    });

    it.each(['off', 'on'] as const)(
      'tells a signed-out person whose chat is set to My subscription to reconnect, with AI Credits %s',
      async (mode) => {
        world.signedIn = false;
        world.mode = mode;
        await expect(
          speak(chatIn(LINKED_TO_A), {
            chatSubscription: true,
            chatCredits: { activatedAt: Date.now() },
          }),
        ).resolves.toEqual(refused(SIGNED_OUT));
        expect(asked).toEqual([
          { routing: undefined, payer: PERSONAL, subscription: true },
        ]);
        expect(disposed).toBe(1);
      },
    );

    it('keeps My subscription on the own sign-in or the own key', async () => {
      world.mode = 'on';
      const chosen = { chatSubscription: true } as const;
      await expect(speak(chatIn(LINKED_TO_A), chosen)).resolves.toMatchObject({
        status: 'route',
        route: { aiCreditsRouted: false },
      });
      world.signedIn = false;
      world.ownKey = true;
      await expect(speak(chatIn(LINKED_TO_A), chosen)).resolves.toMatchObject({
        status: 'route',
        route: { aiCreditsRouted: false },
      });
      expect(disposed).toBe(0);
    });

    it.each([
      ['signed in', true],
      ['signed out', false],
    ])(
      "pays with the chat's own AI Credits choice while %s, and tries no other payer",
      async (_name, signedIn) => {
        const chatCredits = { activatedAt: Date.now() };
        world.signedIn = signedIn;
        await expect(
          speak(chatIn(LINKED_TO_A), { chatCredits }),
        ).resolves.toMatchObject({ route: { aiCreditsRouted: true } });
        expect(asked).toEqual([
          {
            routing: { active: true, scope: 'persistent', ...chatCredits },
            payer: PERSONAL,
            subscription: undefined,
          },
        ]);
      },
    );

    it('leaves a chat with no AI Credits choice on the login while AI Credits are off', async () => {
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toMatchObject({
        route: { aiCreditsRouted: false },
      });
      expect(asked.map(({ routing }) => routing)).toEqual([undefined]);
    });

    it.each([
      ['the login', direct],
      ['the account proxy', proxied],
    ])(
      'refuses a chat set to AI Credits as a typed message is when only %s would pay',
      async (_name, resolved) => {
        const chatCredits = { activatedAt: Date.now() };
        world.fixed = resolved;
        await expect(
          speak(chatIn(LINKED_TO_A), { chatCredits }),
        ).resolves.toEqual(
          refused(
            "Couldn't use credits for this message. Check your credits balance, or choose another provider for this chat.",
          ),
        );
        await expect(
          speak(chatIn(MOVED_TO_B, `org:${ORG_B}`), { chatCredits }),
        ).resolves.toEqual(
          refused(
            "Couldn't send this message for your organization. Ask an organization admin to check your access and its billing.",
          ),
        );
        expect(asked).toHaveLength(2);
        expect(disposed).toBe(2);
      },
    );

    it.each([
      ['a personal chat', LINKED_TO_A, undefined],
      ["an organization's chat", MOVED_TO_B, `org:${ORG_B}`],
    ])(
      'says to choose another voice model in %s set to AI Credits when credits lack the model',
      async (_name, project, saved) => {
        world.fixed = direct;
        world.creditsLackModel = true;
        await expect(
          speak(chatIn(project, saved), {
            chatCredits: { activatedAt: Date.now() },
          }),
        ).resolves.toEqual(
          refused(
            "The model voice uses isn't available with credits. Choose another model in Settings, Voice.",
          ),
        );
        expect(asked).toHaveLength(1);
        expect(disposed).toBe(1);
      },
    );

    it('refuses with the reason when nothing pays', async () => {
      world.signedIn = false;
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toEqual(
        refused(SIGNED_OUT),
      );
      expect(asked).toHaveLength(1);
    });

    it("tries no other payer when a route can't be read", async () => {
      world.fixed = new Error("Couldn't load your AI gateway settings.");
      await expect(
        speak(chatIn(LINKED_TO_A), { chatCredits: { activatedAt: 1 } }),
      ).rejects.toThrow("Couldn't load your AI gateway settings.");
      expect(asked).toHaveLength(1);
    });

    it.each([
      ['AI Credits', credits],
      ['an AI gateway that swaps the model', swapped],
      ['the account proxy', proxied],
    ])('leases %s with a thinking level', async (_name, resolved) => {
      world.fixed = resolved;
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toEqual({
        status: 'route',
        route: {
          ...resolved,
          leaseId: expect.any(String) as string,
          workOwner: PERSONAL,
          thinkingLevel: expect.any(String) as string,
        },
      });
      expect(disposed).toBe(0);
    });

    it('closes a route core-daemon never gives back, and lets go of the chat with it', async () => {
      const timer = jest.spyOn(globalThis, 'setTimeout');
      undo.push(() => timer.mockRestore());
      world.fixed = proxied;
      const chat = chatIn(LINKED_TO_A);
      const key = turnChatSessionKey({ ...chat, workspaceId: chat.projectId });
      const { lease } = await answer(chat);
      expect(daemonChatTurnActive(key)).toBe(true);
      expect(disposed).toBe(0);
      const limit = timer.mock.calls.find(([, delay]) => delay === 90_000)?.[0];
      limit?.();
      expect(daemonChatTurnActive(key)).toBe(false);
      expect(disposed).toBe(1);
      lease?.[1].release();
      expect(daemonChatTurnActive(key)).toBe(false);
    });

    it('closes a route on the proxy that started to pay while a chat on its Claude login opened it', async () => {
      world.choice = { key: 'chat', ownLogin: true };
      world.fixed = proxied;
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toEqual(
        refused(
          'This chat uses your Claude login, not the account proxy. Choose a Claude model in Settings, Voice.',
        ),
      );
      expect(disposed).toBe(1);
    });

    it('leaves a chat on its Claude login to a required AI gateway, signed in or not', async () => {
      world.choice = { key: 'chat', ownLogin: true };
      world.fixed = swapped;
      world.signedIn = false;
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toMatchObject({
        status: 'route',
        route: { modelGatewayRouted: true },
      });
      expect(disposed).toBe(0);
    });

    it("checks a swapped model against the payer's policy, and refuses a gateway with no model", async () => {
      world.fixed = swapped;
      world.blocked = [`swapped-model ${JSON.stringify(inOrg(ORG_B))}`];
      await expect(speak(chatIn(MOVED_TO_B), {}, PERSONAL)).resolves.toEqual(
        refused(
          "Your organization's model policy doesn't allow the model voice uses.",
        ),
      );
      expect(disposed).toBe(1);
      world.fixed = { ...credits, resolvedModel: undefined };
      await expect(speak(chatIn(LINKED_TO_A))).resolves.toEqual(
        refused("Your AI gateway doesn't offer the model voice uses."),
      );
      expect(disposed).toBe(2);
    });
  });
}
