import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CodexGatewayProxyService } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import {
  CODEX_SETTINGS_UNREAD,
  ORGANIZATION_KEY_REFUSAL,
} from '@canopy/core-runtime/user-environment';
import {
  readCodexOwnKeyConfig,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  CodexSettingsUnreadError,
  leaseCodexKey,
  readCodexKey,
} from '../codex-own-key';
import {
  createDaemonTurnCredentialIssuer,
  turnCredentialRefusalReason,
  type DaemonTurnCredentialIssuer,
} from '../daemon-turn-credentials';
import {
  boundTurn,
  featureCaller,
  press,
  request,
  WINDOW_CALLER,
  withHostSendHarness,
} from './daemon-host-send-payer-suite';

type AttestRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;
type Settings = Readonly<Record<string, unknown>>;

const KEY = 'sk-codex-own-key-canary';
const OTHER_KEY = 'sk-codex-other-key-canary';
const SIGN_IN = 'codex-sign-in-canary';
const MODEL = 'gpt-5.3-codex';
const ORG = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
const WINDOW = { caller: WINDOW_CALLER };
const SHOWN = {
  from: 'composer' as const,
  displayed: 'subscription' as const,
  choice: { kind: 'default' as const },
};
const CODEX_CHAT = { providerType: 'codex', model: MODEL } as const;

interface Seen {
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
}

export function registerCodexOwnKeySuite(): void {
  describe("CAN-9909: a Codex chat paid for with the person's own API key", () => {
    let env: Record<string, string>;
    let settings: Settings | 'unreadable';
    let owner: WorkOwner;
    let namesRefusals: boolean;
    let gateway: boolean;
    let seen: Seen[];
    let answers: WorkerAgentHostResult[];
    let printed: string[];
    let spies: jest.SpyInstance[];
    let broker: CodexGatewayProxyService;
    let issuer: DaemonTurnCredentialIssuer;
    let reply: { status: number; body: string };
    const service = createServer((incoming, response) => {
      seen.push({ url: incoming.url, headers: incoming.headers });
      incoming.resume();
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(reply.body);
    });

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        service.listen(0, '127.0.0.1', resolve);
      });
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => {
        service.close(() => resolve());
      });
    });

    const address = (): string => {
      const { port } = service.address() as AddressInfo;
      return `http://127.0.0.1:${String(port)}/own/v1`;
    };
    const provider = (fields: Settings): Settings => ({
      model_provider: 'mine',
      model_providers: {
        mine: { name: 'Mine', base_url: address(), ...fields },
      },
    });

    beforeEach(() => {
      env = { OPENAI_API_KEY: KEY };
      settings = provider({ env_key: 'OPENAI_API_KEY' });
      owner = { kind: 'personal' };
      namesRefusals = true;
      gateway = false;
      seen = [];
      answers = [];
      reply = { status: 200, body: '{"ok":true}' };
      printed = [];
      spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
        (level) =>
          jest.spyOn(console, level).mockImplementation((...said) => {
            printed.push(said.map((each) => String(each)).join(' '));
          }),
      );
      broker = new CodexGatewayProxyService({ retryDelaysMs: [] });
      issuer = createDaemonTurnCredentialIssuer({
        testProfile: () => Promise.resolve(undefined),
        nativeAuthenticated: () => Promise.resolve(true),
        userSuppliedCredential: () =>
          Promise.resolve(env.OPENAI_API_KEY !== undefined),
        servesBilling: () => true,
        workOwner: () => Promise.resolve({ owner, commit: () => true }),
        routing: () =>
          Promise.resolve(
            gateway
              ? { accountProxyRouted: false, modelGatewayRouted: true }
              : null,
          ),
        leaseRoute: () => Promise.reject(new Error('Another payer was asked.')),
        codexKey: () => {
          if (settings === 'unreadable')
            return Promise.reject(new CodexSettingsUnreadError());
          const config = settings;
          const now = (): ReturnType<typeof readCodexKey> =>
            readCodexKey(config, env);
          return Promise.resolve({ read: now(), now });
        },
        leaseCodexKey: (key, signal) => leaseCodexKey(key, broker, signal),
        namesCodexKeyRefusals: () => namesRefusals,
      });
    });
    afterEach(async () => {
      issuer.releaseAll();
      await broker.shutdown();
      for (const spy of spies) spy.mockRestore();
    });

    const vouch = async (
      asked: AttestRequest,
    ): Promise<WorkerAgentHostResult> => {
      const result = await issuer
        .answer(asked, new AbortController().signal)
        .then(
          (answer) => answer.result,
          (error: unknown): WorkerAgentHostResult => {
            const reason = turnCredentialRefusalReason(error);
            return {
              status: 'failure',
              message: error instanceof Error ? error.message : 'Refused.',
              ...(reason && { reason }),
            };
          },
        );
      answers.push(result);
      return result;
    };
    type Payer = NonNullable<
      NonNullable<Parameters<typeof withHostSendHarness>[1]>['payer']
    >;
    const payer = (): Payer => ({
      preferences: { aiCreditsRoutingMode: 'off' },
      now: () => Date.now(),
      asked: [],
      vouch,
    });
    const inHarness = (
      run: Parameters<typeof withHostSendHarness>[0],
      pays = payer(),
    ): Promise<void> =>
      withHostSendHarness(run, { payer: pays, providerType: 'codex' });

    const ask = (route: 'native' | 'apiKey'): Promise<WorkerAgentHostResult> =>
      vouch({
        kind: 'owner.turnCredential.attest',
        binding: {
          attemptRef: `attempt-${String(answers.length)}`,
          admissionGeneration: 1,
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
          provider: 'codex',
          route,
        },
        model: MODEL,
      });
    const lent = (): NonNullable<ReturnType<typeof readCodexOwnKeyConfig>> => {
      const last = answers.at(-1);
      const config =
        last?.status === 'turnCredential.attested'
          ? readCodexOwnKeyConfig(last.attestation.lease?.codexConfig)
          : undefined;
      if (!config) throw new Error('Expected a lent key.');
      return config;
    };
    const asCodex = async (
      headers: Record<string, string> = {},
    ): Promise<{ status: number; text: string }> => {
      const response = await fetch(
        `${lent().model_providers.canopy_own_key.base_url}/responses`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: '{}',
        },
      );
      return { status: response.status, text: await response.text() };
    };

    const SET_UPS: readonly [
      string,
      () => void,
      Readonly<Record<string, string>>,
    ][] = [
      [
        'env_key names OPENAI_API_KEY',
        (): void => undefined,
        { authorization: `Bearer ${KEY}` },
      ],
      [
        'env_key names CODEX_API_KEY',
        (): void => {
          env = { CODEX_API_KEY: KEY, OPENAI_API_KEY: 'sk-unused-canary' };
          settings = provider({ env_key: 'CODEX_API_KEY' });
        },
        { authorization: `Bearer ${KEY}` },
      ],
      [
        'env_http_headers name OPENAI_API_KEY',
        (): void => {
          settings = provider({
            env_http_headers: { 'Api-Key': 'OPENAI_API_KEY' },
          });
        },
        { 'api-key': KEY },
      ],
    ];

    describe.each(SET_UPS)('%s', (_setUp, prepare, sent) => {
      const paid = async (): Promise<void> => {
        await expect(asCodex()).resolves.toMatchObject({ status: 200 });
        expect(seen).toHaveLength(1);
        expect(seen[0]?.headers).toMatchObject(sent);
        if (!('authorization' in sent))
          expect(seen[0]?.headers).not.toHaveProperty('authorization');
      };
      const staysInApp = (...given: unknown[]): void => {
        const text = JSON.stringify([given, answers, printed]);
        expect(text).toContain('canopy_own_key');
        expect(text).not.toContain(KEY);
      };

      it('pays for a message typed in the window', async () => {
        prepare();
        const pays = payer();
        await inHarness(async ({ route, binds, stored }) => {
          await expect(
            route(press('m-own', SHOWN, CODEX_CHAT), WINDOW),
          ).resolves.toEqual({ disposition: 'dispatched' });
          expect(pays.asked).toEqual(['native', 'apiKey']);
          const run = await boundTurn(binds, 'm-own');
          expect(run.launch?.routing).toMatchObject({
            route: 'native_subscription',
            userCredential: true,
          });
          staysInApp(
            binds.map(([params]) => params),
            (await stored()).all,
          );
        }, pays);
        await paid();
      });

      it('pays for a scheduled message', async () => {
        prepare();
        await inHarness(async ({ automation, binds, stored }) => {
          await automation(
            request('m-schedule', {
              ...CODEX_CHAT,
              deferredToolsAllowed: false,
            }),
          );
          const run = await boundTurn(binds, 'm-schedule');
          expect(run.launch?.routing).toMatchObject({ userCredential: true });
          staysInApp((await stored()).all);
        });
        await paid();
      });

      it('pays for a message that waited behind a resumed one', async () => {
        prepare();
        await inHarness(
          async ({
            route,
            automation,
            binds,
            stored,
            finish,
            launchQueued,
          }) => {
            await route(
              press('m-first', undefined, {
                ...CODEX_CHAT,
                initiationSource: 'automation',
              }),
              {
                caller: featureCaller('usage-resume'),
                trusted: { feature: 'usage-resume', initiator: 'local' },
              },
            );
            const first = await boundTurn(binds, 'm-first');
            expect(first.launch?.routing).toMatchObject({
              userCredential: true,
            });
            await automation(
              request('m-queued', {
                ...CODEX_CHAT,
                deferredToolsAllowed: false,
              }),
            );
            expect((await stored()).queued).toEqual(['m-queued']);
            finish('m-first');
            await launchQueued('m-queued');
            const run = await boundTurn(binds, 'm-queued');
            expect(run.launch?.routing).toMatchObject({ userCredential: true });
            staysInApp((await stored()).all);
          },
        );
        await paid();
      });

      it.each(['the chat', 'only its project'] as const)(
        'never pays when an organization owns %s',
        async (owned) => {
          prepare();
          owner = { kind: 'organization', organizationId: ORG };
          await inHarness(async ({ route, binds, patchTab, stored }) => {
            await route(press('m-0', SHOWN, CODEX_CHAT), WINDOW).catch(
              () => undefined,
            );
            if (owned === 'the chat')
              await patchTab({ executionContext: `org:${ORG}` });
            await expect(
              route(press('m-org', SHOWN, CODEX_CHAT), WINDOW),
            ).rejects.toMatchObject({
              payload: { message: ORGANIZATION_KEY_REFUSAL },
            });
            expect(binds).toEqual([]);
            expect((await stored()).all).not.toContain(KEY);
          });
          expect(JSON.stringify([answers, printed])).not.toContain(KEY);
          expect(
            answers.some(({ status }) => status === 'turnCredential.attested'),
          ).toBe(false);
          expect(seen).toEqual([]);
        },
      );

      it.each([
        ['removed', undefined],
        ['replaced', OTHER_KEY],
      ])(
        'sends nothing on any payer once the key of a started turn is %s',
        async (_change, next) => {
          prepare();
          await expect(ask('apiKey')).resolves.toMatchObject({
            status: 'turnCredential.attested',
          });
          for (const name of Object.keys(env))
            if (next === undefined) Reflect.deleteProperty(env, name);
            else env[name] = next;
          const answer = await asCodex({ authorization: `Bearer ${SIGN_IN}` });
          expect(answer.status).toBe(401);
          expect(answer.text).toContain('credentials are unavailable');
          expect(answer.text).not.toMatch(/canary/);
          expect(seen).toEqual([]);
        },
      );

      it('hides the key in an error the service sends back', async () => {
        prepare();
        await ask('apiKey');
        reply = {
          status: 401,
          body: JSON.stringify({ error: { message: `Bad key ${KEY}.` } }),
        };
        const answer = await asCodex();
        expect(answer.status).toBe(401);
        expect(answer.text).not.toContain(KEY);
        expect(JSON.stringify(printed)).not.toContain(KEY);
      });
    });

    it('lends nothing after the key is removed between the save and the start', async () => {
      await inHarness(
        async ({ route, automation, binds, stored, finish, launchQueued }) => {
          await route(
            press('m-first', undefined, {
              ...CODEX_CHAT,
              initiationSource: 'automation',
            }),
            {
              caller: featureCaller('usage-resume'),
              trusted: { feature: 'usage-resume', initiator: 'local' },
            },
          );
          await boundTurn(binds, 'm-first');
          await automation(
            request('m-queued', { ...CODEX_CHAT, deferredToolsAllowed: false }),
          );
          expect((await stored()).queued).toEqual(['m-queued']);
          Reflect.deleteProperty(env, 'OPENAI_API_KEY');
          answers.length = 0;
          finish('m-first');
          await launchQueued('m-queued');
          const run = await boundTurn(binds, 'm-queued');
          expect(run.launch?.routing).toBeUndefined();
          expect(JSON.stringify(answers)).not.toContain('canopy_own_key');
        },
      );
      expect(seen).toEqual([]);
    });

    it('says that the Codex settings are unreadable, and never to remove a key', async () => {
      settings = 'unreadable';
      await inHarness(async ({ route, binds }) => {
        await expect(
          route(press('m-unread', SHOWN, CODEX_CHAT), WINDOW),
        ).rejects.toMatchObject({
          payload: {
            message: CODEX_SETTINGS_UNREAD,
            details: { reason: 'native_auth' },
          },
        });
        expect(binds).toEqual([]);
      });
      expect(CODEX_SETTINGS_UNREAD).not.toMatch(/remove/i);
    });

    it('gives an older core-daemon only the reasons it knows', async () => {
      namesRefusals = false;
      settings = 'unreadable';
      await expect(ask('native')).resolves.not.toHaveProperty('reason');
      settings = provider({ env_key: 'OPENAI_API_KEY' });
      owner = { kind: 'organization', organizationId: ORG };
      await expect(ask('native')).resolves.toMatchObject({
        reason: 'app_token',
      });
    });

    it.each([
      ['no provider names it', {}],
      ['the provider in use names no key', { model_provider: 'openai' }],
    ])('leaves the saved sign-in to pay while %s', async (_when, config) => {
      settings = config;
      const answer = await ask('native');
      expect(answer).toMatchObject({ status: 'turnCredential.attested' });
      expect(answer).not.toHaveProperty('attestation.lease');
      await expect(ask('apiKey')).resolves.toMatchObject({ status: 'failure' });
    });

    it("sends Codex's own sign-in next to a header key when the settings ask for both", async () => {
      settings = provider({
        requires_openai_auth: true,
        env_http_headers: {
          'x-key': 'OPENAI_API_KEY',
          Authorization: 'OPENAI_API_KEY',
        },
      });
      await ask('apiKey');
      expect(lent().model_providers.canopy_own_key.requires_openai_auth).toBe(
        true,
      );
      await asCodex({
        authorization: `Bearer ${SIGN_IN}`,
        'chatgpt-account-id': 'account-1',
      });
      expect(seen[0]?.headers).toMatchObject({
        authorization: `Bearer ${SIGN_IN}`,
        'chatgpt-account-id': 'account-1',
        'x-key': KEY,
      });
    });

    it('sends what the settings add to a request, and shows Codex none of it', async () => {
      settings = provider({
        env_key: 'OPENAI_API_KEY',
        query_params: { 'api-version': '2026-01-01', b: 'x y' },
        http_headers: { 'X-Static': 'static-canary', Authorization: 'other' },
        request_max_retries: 2,
      });
      await ask('apiKey');
      expect(lent().model_providers.canopy_own_key).toMatchObject({
        request_max_retries: 2,
      });
      expect(JSON.stringify(answers)).not.toMatch(/canary|api-version/);
      await asCodex({ 'thread-id': 'thread-1', 'x-other': 'dropped' });
      expect(seen[0]?.url).toBe(
        '/own/v1/responses?api-version=2026-01-01&b=x%20y',
      );
      expect(seen[0]?.headers).toMatchObject({
        authorization: `Bearer ${KEY}`,
        'x-static': 'static-canary',
        'thread-id': 'thread-1',
      });
      expect(seen[0]?.headers).not.toHaveProperty('x-other');
    });

    it.each([
      ['removed', undefined],
      ['replaced', OTHER_KEY],
    ])(
      'never goes on with the sign-in alone once the header key of a started turn is %s',
      async (_change, next) => {
        settings = provider({
          requires_openai_auth: true,
          env_http_headers: { 'x-key': 'OPENAI_API_KEY' },
        });
        await ask('apiKey');
        expect(lent().model_providers.canopy_own_key.requires_openai_auth).toBe(
          true,
        );
        if (next === undefined) Reflect.deleteProperty(env, 'OPENAI_API_KEY');
        else env.OPENAI_API_KEY = next;
        const answer = await asCodex({ authorization: `Bearer ${SIGN_IN}` });
        expect(answer.status).toBe(401);
        expect(answer.text).not.toMatch(/canary/);
        expect(seen).toEqual([]);
      },
    );

    it('names every variable of the key for core-daemon to hide, and none of the values', async () => {
      env = { OPENAI_API_KEY: KEY, AZURE_OPENAI_API_KEY: OTHER_KEY };
      settings = provider({
        env_key: 'AZURE_OPENAI_API_KEY',
        env_http_headers: { 'x-key': 'OPENAI_API_KEY', 'x-none': 'MISSING' },
      });
      const answer = await ask('apiKey');
      expect(answer).toMatchObject({
        attestation: {
          lease: {
            hiddenVariables: ['AZURE_OPENAI_API_KEY', 'OPENAI_API_KEY'],
          },
        },
      });
      expect(JSON.stringify(answer)).not.toMatch(/canary/);
      await asCodex();
      expect(seen[0]?.headers).toMatchObject({
        authorization: `Bearer ${OTHER_KEY}`,
        'x-key': KEY,
      });
    });

    it.each(['personal', 'organization'] as const)(
      'lends no key when an enforced gateway pays for work that is %s',
      async (kind) => {
        gateway = true;
        if (kind === 'organization') owner = { kind, organizationId: ORG };
        for (const route of ['native', 'apiKey'] as const)
          await expect(ask(route)).resolves.toMatchObject({
            status: 'failure',
          });
        expect(JSON.stringify(answers)).not.toMatch(/canopy_own_key|canary/);
        expect(issuer.size()).toBe(0);
      },
    );

    const inBothOrders = (
      entries: readonly (readonly [string, string])[],
    ): Settings[] => [
      Object.fromEntries(entries),
      Object.fromEntries([...entries].reverse()),
    ];
    const repeats = (...values: readonly string[]): void => {
      reply = {
        status: 400,
        body: JSON.stringify({ error: { message: values.join(' and ') } }),
      };
    };

    describe('while Codex returns its settings in any order', () => {
      const ORGANIZATION = 'org-header-canary';
      const HEADERS = [
        ['x-api-key', 'OPENAI_API_KEY'],
        ['OpenAI-Organization', 'OPENAI_ORGANIZATION'],
      ] as const;

      it.each([0, 1])(
        'hides every value that a header takes from a variable, order %i',
        async (order) => {
          env = { OPENAI_API_KEY: KEY, OPENAI_ORGANIZATION: ORGANIZATION };
          settings = provider({
            env_http_headers: inBothOrders(HEADERS)[order],
          });
          await ask('apiKey');
          repeats(KEY, ORGANIZATION);
          const answer = await asCodex();
          expect(answer.status).toBe(400);
          expect(answer.text).toContain('[redacted] and [redacted]');
          expect(answer.text).not.toMatch(/canary/);
          expect(seen[0]?.headers).toMatchObject({
            'x-api-key': KEY,
            'openai-organization': ORGANIZATION,
          });
        },
      );

      it('hides the token and another key in a header', async () => {
        env = { OPENAI_API_KEY: KEY, AZURE_OPENAI_API_KEY: OTHER_KEY };
        settings = provider({
          env_key: 'OPENAI_API_KEY',
          env_http_headers: { 'api-key': 'AZURE_OPENAI_API_KEY' },
        });
        await ask('apiKey');
        repeats(KEY, OTHER_KEY);
        expect((await asCodex()).text).toContain('[redacted] and [redacted]');
      });

      it('leaves no part of a value that contains another one', async () => {
        const longer = `${KEY}-and-the-rest`;
        env = { OPENAI_API_KEY: KEY, AZURE_OPENAI_API_KEY: longer };
        settings = provider({
          env_key: 'OPENAI_API_KEY',
          env_http_headers: { 'api-key': 'AZURE_OPENAI_API_KEY' },
        });
        await ask('apiKey');
        repeats(longer, KEY);
        const { text } = await asCodex();
        expect(text).toContain('[redacted] and [redacted]');
        expect(text).not.toMatch(/canary|and-the-rest/);
      });

      it('hides a key that its variable holds behind a scheme', async () => {
        env = { OPENAI_API_KEY: `Bearer ${KEY}` };
        settings = provider({
          env_http_headers: { Authorization: 'OPENAI_API_KEY' },
        });
        await ask('apiKey');
        repeats(KEY);
        const { text } = await asCodex();
        expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
        expect(text).not.toContain(KEY);
      });

      it('withholds an error that repeats a value too short to replace', async () => {
        env = { OPENAI_API_KEY: KEY, OPENAI_PROJECT: 'p-7' };
        settings = provider({
          env_key: 'OPENAI_API_KEY',
          env_http_headers: { 'OpenAI-Project': 'OPENAI_PROJECT' },
        });
        await ask('apiKey');
        repeats('Unknown project p-7');
        const answer = await asCodex();
        expect(answer.status).toBe(400);
        expect(answer.text).not.toContain('p-7');
      });

      it('knows one key by one lease, and still sees a changed one', async () => {
        env = {
          OPENAI_API_KEY: KEY,
          OPENAI_ORGANIZATION: ORGANIZATION,
          OPENAI_PROJECT: 'project-canary',
        };
        const [headers, turnedHeaders] = inBothOrders([
          ['OpenAI-Organization', 'OPENAI_ORGANIZATION'],
          ['OpenAI-Project', 'OPENAI_PROJECT'],
        ]);
        const [fixed, turnedFixed] = inBothOrders([
          ['x-a', '1'],
          ['x-b', '2'],
        ]);
        const [query, turnedQuery] = inBothOrders([
          ['api-version', '1'],
          ['b', '2'],
        ]);
        const read = async (more: Settings): Promise<unknown> => {
          settings = provider({ env_key: 'OPENAI_API_KEY', ...more });
          const answer = await ask('apiKey');
          expect(answer).toMatchObject({ status: 'turnCredential.attested' });
          return Reflect.get(
            Object(
              answer.status === 'turnCredential.attested' &&
                answer.attestation.lease,
            ),
            'leaseId',
          );
        };
        const first = await read({
          env_http_headers: headers,
          http_headers: fixed,
          query_params: query,
        });
        const second = await read({
          env_http_headers: turnedHeaders,
          http_headers: turnedFixed,
          query_params: turnedQuery,
        });
        expect(first).toEqual(expect.any(String));
        expect(second).toBe(first);
        await expect(asCodex()).resolves.toMatchObject({ status: 200 });
        env.OPENAI_PROJECT = 'another-canary';
        await expect(asCodex()).resolves.toMatchObject({ status: 401 });
        expect(seen).toHaveLength(1);
      });

      it('sends the same one of two headers that differ only in case', async () => {
        env = { OPENAI_API_KEY: KEY, AZURE_OPENAI_API_KEY: OTHER_KEY };
        const sent: unknown[] = [];
        for (const headers of inBothOrders([
          ['X-Key', 'OPENAI_API_KEY'],
          ['x-key', 'AZURE_OPENAI_API_KEY'],
        ])) {
          settings = provider({ env_http_headers: headers });
          await ask('apiKey');
          await asCodex();
          sent.push(seen.at(-1)?.headers['x-key']);
        }
        expect(sent).toEqual([OTHER_KEY, OTHER_KEY]);
        repeats(KEY, OTHER_KEY);
        expect((await asCodex()).text).toContain('[redacted] and [redacted]');
      });
    });

    it('uses the public endpoint when the settings name none', () => {
      expect(
        readCodexKey(
          {
            model_provider: 'mine',
            model_providers: { mine: { env_key: 'OPENAI_API_KEY' } },
          },
          env,
        ),
      ).toMatchObject({
        kind: 'key',
        key: { token: KEY, upstreamUrl: 'https://api.openai.com/v1' },
      });
    });

    it.each<[string, Settings]>([
      ['a command that prints the key', { auth: { command: 'print-key' } }],
      ['an address with a password', { base_url: 'https://a:b@c.test/v1' }],
      ['an address that is none', { base_url: 'not an address' }],
      ['another protocol', { wire_api: 'chat' }],
      ['a header of the connection', { http_headers: { Host: 'x.test' } }],
      ['a header no request can carry', { http_headers: { 'x-a': 'a\nb' } }],
    ])(
      'refuses a provider with %s, and names no secret',
      async (_what, more) => {
        settings = provider({ env_key: 'OPENAI_API_KEY', ...more });
        const answer = await ask('apiKey');
        expect(answer).toMatchObject({
          status: 'failure',
          reason: 'app_token',
        });
        expect(JSON.stringify([answer, printed])).not.toContain(KEY);
        expect(issuer.size()).toBe(0);
      },
    );
  });
}
