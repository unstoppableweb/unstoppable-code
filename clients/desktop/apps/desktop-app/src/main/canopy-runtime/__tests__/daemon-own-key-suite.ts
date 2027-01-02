import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexGatewayProxyService } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import {
  isLoopbackClaudeCloudEnv,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import {
  resolveCodexSpawnProfile,
  sanitizeCodexSpawnEnvironment,
} from '@canopy/execution-engine/node/codex-runtime';
import { readCodexKey } from '../codex-own-key';
import {
  claudeSettingsChangeCloud,
  leaseCloudClaude,
  readCloudClaude,
} from '../daemon-cloud-payer';
import {
  leaseClaudeSignInToken,
  leaseOwnClaudeKey,
  readOwnClaudeKey,
} from '../daemon-own-key-lease';
import {
  createDaemonTurnCredentialIssuer,
  turnCredentialRefusalReason,
  type DaemonTurnCredentialIssuer,
} from '../daemon-turn-credentials';
import { endMock } from './end-mock';

const KEY = 'sk-ant-own-key-canary';
const BINDING: WorkerAgentTurnCredentialBinding = {
  attemptRef: 'attempt-1',
  admissionGeneration: 1,
  scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
  provider: 'claude',
  route: 'apiKey',
};

const attested = (
  result: WorkerAgentHostResult,
): WorkerAgentTurnCredentialAttestation => {
  if (result.status !== 'turnCredential.attested')
    throw new Error('Not attested.');
  return result.attestation;
};

export function describeDaemonOwnKey(): void {
  describe("a turn on the person's own Claude key (CAN-9911)", () => {
    let environment: Record<string, string>;
    let seen: IncomingHttpHeaders[];
    let broker: CodexGatewayProxyService;
    let issuer: DaemonTurnCredentialIssuer;
    let quota: 'clear' | 'reached';
    let redirectTo: string | undefined;
    let elsewhere: IncomingHttpHeaders[];
    const other = createServer((request, response) => {
      elsewhere.push(request.headers);
      request.resume();
      response.end('{}');
    });
    const upstream = createServer((request, response) => {
      seen.push(request.headers);
      request.resume();
      if (redirectTo !== undefined) {
        response.writeHead(307, { location: redirectTo });
        response.end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    });

    beforeAll(async () => {
      for (const server of [upstream, other])
        await new Promise<void>((resolve) => {
          server.listen(0, '127.0.0.1', resolve);
        });
    });
    afterAll(async () => {
      for (const server of [upstream, other])
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
    });

    beforeEach(() => {
      const { port } = upstream.address() as AddressInfo;
      environment = {
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}`,
      };
      seen = [];
      elsewhere = [];
      redirectTo = undefined;
      quota = 'clear';
      broker = new CodexGatewayProxyService({ retryDelaysMs: [] });
      issuer = createDaemonTurnCredentialIssuer({
        testProfile: () => Promise.resolve(undefined),
        nativeAuthenticated: () => Promise.resolve(true),
        userSuppliedCredential: () =>
          Promise.resolve(
            Boolean(
              environment.ANTHROPIC_API_KEY || environment.ANTHROPIC_AUTH_TOKEN,
            ),
          ),
        servesBilling: () => true,
        claudeRouting: () =>
          Promise.resolve({
            route: 'native_subscription',
            quota,
            userCredential: Boolean(
              environment.ANTHROPIC_API_KEY || environment.ANTHROPIC_AUTH_TOKEN,
            ),
            nativeAccountChangedAtMs: null,
            modAdmission: false,
            modSurface: false,
          }),
        workOwner: () =>
          Promise.resolve({ owner: { kind: 'personal' }, commit: () => true }),
        routing: () => Promise.resolve(null),
        leaseRoute: () => Promise.reject(new Error('Another payer was asked.')),
        leaseOwnKey: (_binding, signal) =>
          leaseOwnClaudeKey(() => environment, broker, signal),
        signInTokenInApp: () =>
          Promise.resolve(Boolean(environment.CLAUDE_CODE_OAUTH_TOKEN)),
        codexKey: () => {
          const read = {
            kind: environment.OPENAI_API_KEY ? 'unserved' : 'none',
          } as const;
          return Promise.resolve({ read, now: () => read });
        },
        leaseSignInToken: (_binding, signal) =>
          leaseClaudeSignInToken(() => environment, broker, signal),
      });
    });
    afterEach(async () => {
      issuer.releaseAll();
      await broker.shutdown();
    });

    const ask = async (
      binding: Partial<WorkerAgentTurnCredentialBinding> = {},
    ): Promise<WorkerAgentHostResult> =>
      (
        await issuer.answer(
          {
            kind: 'owner.turnCredential.attest',
            binding: { ...BINDING, ...binding },
            model: 'claude-opus-5-5',
          },
          new AbortController().signal,
        )
      ).result;

    const post = (
      env: Readonly<Record<string, string>> | undefined,
    ): Promise<Response> =>
      fetch(`${env?.ANTHROPIC_BASE_URL ?? ''}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env?.ANTHROPIC_AUTH_TOKEN ?? ''}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });

    it.each([
      ['an API key', 'ANTHROPIC_API_KEY', 'x-api-key', KEY],
      ['a token', 'ANTHROPIC_AUTH_TOKEN', 'authorization', `Bearer ${KEY}`],
    ] as const)(
      'pays with %s at its own endpoint, while core-daemon gets only a loopback address',
      async (_kind, name, header, value) => {
        delete environment.ANTHROPIC_API_KEY;
        environment[name] = KEY;
        quota = 'reached';
        const result = await ask();
        expect(JSON.stringify(result)).not.toContain(KEY);
        const { lease, claudeRouting } = attested(result);
        expect(claudeRouting).toMatchObject({
          route: 'native_subscription',
          userCredential: true,
          quota: 'clear',
        });
        expect((await post(lease?.envOverride)).status).toBe(200);
        expect(seen[0]?.[header]).toBe(value);
        expect(
          [seen[0]?.['x-api-key'], seen[0]?.authorization].filter(Boolean),
        ).toHaveLength(1);
      },
    );

    it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const)(
      'never follows its endpoint to another host with the %s',
      async (name) => {
        delete environment.ANTHROPIC_API_KEY;
        environment[name] = KEY;
        const { port } = other.address() as AddressInfo;
        redirectTo = `http://127.0.0.1:${String(port)}/v1/messages`;
        const { lease } = attested(await ask());
        const answer = await post(lease?.envOverride);
        expect(answer.ok).toBe(false);
        expect(await answer.text()).not.toContain(KEY);
        expect(seen.length).toBeGreaterThan(0);
        expect(elsewhere).toEqual([]);
      },
    );

    it.each([
      ['is removed', { ANTHROPIC_API_KEY: '' }],
      ['is replaced', { ANTHROPIC_API_KEY: 'sk-ant-other' }],
      ['gets another endpoint', { ANTHROPIC_BASE_URL: 'https://a.test' }],
      ['gets another header', { ANTHROPIC_CUSTOM_HEADERS: 'x-team: b' }],
    ])(
      'sends nothing upstream once the key %s',
      async (_change, next: Record<string, string>) => {
        const { lease } = attested(await ask());
        Object.assign(environment, next);
        expect((await post(lease?.envOverride)).status).toBe(401);
        expect(seen).toEqual([]);
      },
    );

    it('CAN-9909: adds the headers its endpoint needs in the app, and shows core-daemon none of them', async () => {
      environment.ANTHROPIC_CUSTOM_HEADERS =
        'X-Team: header-canary\r\n\nx-route: a:b ';
      const result = await ask();
      expect(JSON.stringify(result)).not.toMatch(
        /header-canary|x-team|CUSTOM_HEADERS/i,
      );
      const { lease } = attested(result);
      expect((await post(lease?.envOverride)).status).toBe(200);
      expect(seen[0]).toMatchObject({
        'x-api-key': KEY,
        'x-team': 'header-canary',
        'x-route': 'a:b',
      });
    });

    it('shares one address between the turns of a chat, and closes it with the last', async () => {
      const first = attested(await ask());
      const second = attested(await ask({ attemptRef: 'attempt-2' }));
      expect(second.lease).toEqual(first.lease);
      const release = (attestationId: string): Promise<unknown> =>
        issuer.answer(
          { kind: 'owner.turnCredential.release', attestationId },
          new AbortController().signal,
        );
      await release(first.attestationId);
      expect((await post(second.lease?.envOverride)).status).toBe(200);
      await release(second.attestationId);
      expect((await post(second.lease?.envOverride)).status).toBe(404);
      expect(seen).toHaveLength(1);
    });

    it('vouches for no sign-in instead, and for no key of a Codex turn', async () => {
      await expect(ask({ route: 'native' })).rejects.toThrow(
        /different billing route/,
      );
      await expect(ask({ provider: 'codex' })).rejects.toThrow();
      expect(issuer.size()).toBe(0);
    });

    it.each([
      ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1' }],
      ['Vertex', { CLAUDE_CODE_USE_VERTEX: 'true' }],
      ['Foundry', { CLAUDE_CODE_USE_FOUNDRY: '1' }],
      [
        'a header that is a second credential',
        { ANTHROPIC_CUSTOM_HEADERS: 'x-team: a\nAuthorization: Bearer other' },
      ],
      [
        'a header that Claude writes itself',
        { ANTHROPIC_CUSTOM_HEADERS: 'Anthropic-Beta: other' },
      ],
      [
        'a header of the connection itself',
        { ANTHROPIC_CUSTOM_HEADERS: 'Expect: 100-continue' },
      ],
      ['a header it cannot read', { ANTHROPIC_CUSTOM_HEADERS: 'x-team' }],
      ['a socket', { ANTHROPIC_UNIX_SOCKET: '/run/claude.sock' }],
      ['a key and a token', { ANTHROPIC_AUTH_TOKEN: 'other' }],
      ['a sign-in token next to it', { CLAUDE_CODE_OAUTH_TOKEN: 'other' }],
      ['an endpoint with a password', { ANTHROPIC_BASE_URL: 'https://a:b@c' }],
      ['an endpoint it cannot read', { ANTHROPIC_BASE_URL: 'nowhere' }],
    ])(
      'leaves a key with %s to the app',
      async (_what, extra: Record<string, string>) => {
        Object.assign(environment, extra);
        await expect(ask()).rejects.toThrow(/stays in the desktop app/);
        expect(issuer.size()).toBe(0);
      },
    );

    describe('CAN-9909: while a cloud account pays instead', () => {
      const MODEL_PATH = '/model/us.anthropic.claude-sonnet-4-6/invoke';
      const VERTEX_MODELS =
        '/projects/my-project/locations/global/publishers/anthropic/models';
      const lease = async (): Promise<Record<string, string>> => {
        const leased = await leaseCloudClaude(
          () => environment,
          broker,
          new AbortController().signal,
        );
        if (!leased) throw new Error('Not lent.');
        return { ...leased.envOverride };
      };
      const call = (
        env: Record<string, string>,
        path: string,
      ): Promise<Response> =>
        fetch(
          `${env.ANTHROPIC_BEDROCK_BASE_URL ?? env.ANTHROPIC_VERTEX_BASE_URL ?? ''}${path}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          },
        );
      const onBedrock = (extra: Record<string, string>): void => {
        environment = {
          CLAUDE_CODE_USE_BEDROCK: '1',
          AWS_REGION: 'us-east-1',
          ANTHROPIC_BEDROCK_BASE_URL: environment.ANTHROPIC_BASE_URL ?? '',
          ...extra,
        };
      };
      const KEYS = {
        AWS_ACCESS_KEY_ID: 'AKIACANARY',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-canary',
      };

      it.each<[string, Record<string, string>, RegExp]>([
        [
          'AWS keys, which sign each request',
          KEYS,
          /^AWS4-HMAC-SHA256 Credential=AKIACANARY\/\d{8}\/us-east-1\/bedrock\/aws4_request, .*Signature=[0-9a-f]{64}$/,
        ],
        [
          'a Bedrock token',
          { AWS_BEARER_TOKEN_BEDROCK: 'token-canary' },
          /^Bearer token-canary$/,
        ],
      ])(
        'pays on Bedrock with %s, while core-daemon gets only a loopback address',
        async (_what, credential, authorization) => {
          onBedrock(credential);
          const env = await lease();
          expect(isLoopbackClaudeCloudEnv(env)).toBe(true);
          expect(JSON.stringify(env)).not.toMatch(/canary/i);
          expect((await call(env, MODEL_PATH)).status).toBe(200);
          expect(seen).toHaveLength(1);
          expect(seen[0]?.authorization).toMatch(authorization);
        },
      );

      it('CAN-9909: signs for no other host that the service sends a request on to', async () => {
        const { port } = other.address() as AddressInfo;
        redirectTo = `http://127.0.0.1:${String(port)}${MODEL_PATH}`;
        for (const credential of [
          KEYS,
          { AWS_BEARER_TOKEN_BEDROCK: 'token-canary' },
        ]) {
          onBedrock(credential);
          const answer = await call(await lease(), MODEL_PATH);
          expect(answer.ok).toBe(false);
          expect(await answer.text()).not.toMatch(/canary/i);
        }
        expect(seen.length).toBeGreaterThan(0);
        expect(elsewhere).toEqual([]);
      });

      it('serves only the model calls of the service', async () => {
        onBedrock(KEYS);
        const env = await lease();
        for (const path of [
          '/v1/messages',
          '/model/a/b/invoke',
          '/model/a/converse',
          '/guardrails',
        ])
          expect((await call(env, path)).status).toBe(404);
        expect(seen).toEqual([]);
      });

      it('sends nothing once the set-up changes', async () => {
        onBedrock(KEYS);
        const env = await lease();
        environment.AWS_ACCESS_KEY_ID = 'AKIAOTHER';
        expect((await call(env, MODEL_PATH)).status).toBe(401);
        expect(seen).toEqual([]);
      });

      it.each([
        ['signed in', true, 200],
        ['signed out', false, 401],
      ])(
        'pays on Vertex with the Google account of the computer: %s',
        async (_how, signedIn, status) => {
          const upstreamUrl = environment.ANTHROPIC_BASE_URL ?? '';
          environment = {
            CLAUDE_CODE_USE_VERTEX: '1',
            CLOUD_ML_REGION: 'global',
            ANTHROPIC_VERTEX_PROJECT_ID: 'my-project',
            ANTHROPIC_VERTEX_BASE_URL: upstreamUrl,
            GOOGLE_APPLICATION_CREDENTIALS: '/keys/canary.json',
          };
          jest.doMock('google-auth-library', () => ({
            GoogleAuth: class {
              getClient(): Promise<object> {
                return signedIn
                  ? Promise.resolve({
                      getRequestHeaders: () =>
                        Promise.resolve({
                          Authorization: 'Bearer google-canary',
                          'x-goog-user-project': 'billed-project',
                        }),
                    })
                  : Promise.reject(new Error('No canary.json.'));
              }
            },
          }));
          jest.resetModules();
          try {
            const env = await lease();
            expect(isLoopbackClaudeCloudEnv(env)).toBe(true);
            expect(JSON.stringify(env)).not.toContain('canary');
            const answer = await call(
              env,
              `${VERTEX_MODELS}/claude-sonnet-4-6:rawPredict`,
            );
            expect(answer.status).toBe(status);
            const text = await answer.text();
            expect(text).not.toContain('canary');
            if (!signedIn) expect(text).toContain('sign in to Google Cloud');
            expect(seen.map((headers) => headers.authorization)).toEqual(
              signedIn ? ['Bearer google-canary'] : [],
            );
            const elsewhereInProject = `${VERTEX_MODELS.replace('my-project', 'other')}/claude:rawPredict`;
            expect((await call(env, elsewhereInProject)).status).toBe(404);
          } finally {
            endMock('google-auth-library');
            jest.resetModules();
          }
        },
      );

      it.each<[string, Record<string, string>]>([
        ['no region', { AWS_REGION: '' }],
        ['a second service', { CLAUDE_CODE_USE_VERTEX: '1' }],
        ['Foundry too', { CLAUDE_CODE_USE_FOUNDRY: '1' }],
        ['a key of Claude', { ANTHROPIC_API_KEY: KEY }],
        ['a Claude that signs nothing', { CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1' }],
        [
          'another region for the small model',
          { ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'eu-west-1' },
        ],
        ['an address of the AWS tools', { AWS_ENDPOINT_URL: 'https://a.test' }],
        [
          'a role that only Settings name',
          { AWS_ACCESS_KEY_ID: '', AWS_ROLE_ARN: 'arn:aws:iam::1:role/a' },
        ],
      ])('stays in the app with %s', (_what, extra) => {
        onBedrock({ ...KEYS, ...extra });
        expect(readCloudClaude(environment, {})).toBeNull();
      });

      it('CAN-9909: leaves a sign-in below a moved home folder to the app, because the app would sign with its own', () => {
        const moved = { HOME: '/work/home' };
        onBedrock({ AWS_PROFILE: 'work', ...moved });
        expect(readCloudClaude(environment, moved)).not.toBeNull();
        expect(readCloudClaude(environment, { HOME: '/me' })).toBeNull();
        onBedrock({ ...KEYS, ...moved });
        expect(readCloudClaude(environment, { HOME: '/me' })).not.toBeNull();
      });

      it('reads a named AWS profile, and takes keys only without one', () => {
        onBedrock({ ...KEYS, AWS_PROFILE: 'work' });
        expect(readCloudClaude(environment, KEYS)?.credential).toEqual({
          kind: 'aws_chain',
          access: { profile: 'work' },
        });
        delete environment.AWS_PROFILE;
        expect(readCloudClaude(environment, {})?.credential).toMatchObject({
          kind: 'aws_keys',
        });
      });

      it.each([
        ['.claude.json', false],
        ['.claude/.config.json', false],
        ['custom/.claude.json', true],
        ['custom/.config.json', true],
        ['.claude/settings.json', false],
        ['main/.claude/settings.local.json', false],
        ['main/.claude/settings.json', false],
        ['worktree/.claude/settings.local.json', false],
      ] as const)(
        'checks Claude cloud settings in %s for the turn',
        async (file, custom) => {
          const root = await mkdtemp(join(tmpdir(), 'cloud-settings-'));
          const cwd = join(root, 'worktree', 'sub');
          const gitDir = join(root, 'main', '.git', 'worktrees', 'branch');
          const settings = join(root, file);
          const env = {
            HOME: root,
            ...(custom && { CLAUDE_CONFIG_DIR: join(root, 'custom') }),
          };
          const check = (): Promise<boolean> =>
            claudeSettingsChangeCloud(env, cwd, {
              files: [],
              folder: join(root, 'managed'),
            });
          try {
            await mkdir(cwd, { recursive: true });
            await mkdir(gitDir, { recursive: true });
            await mkdir(dirname(settings), { recursive: true });
            await writeFile(
              join(root, 'worktree', '.git'),
              'gitdir: ../main/.git/worktrees/branch',
            );
            await writeFile(join(gitDir, 'commondir'), '../..');
            await expect(check()).resolves.toBe(false);
            await writeFile(
              settings,
              JSON.stringify({ env: { AWS_PROFILE: 'other' } }),
            );
            await expect(check()).resolves.toBe(true);
            await writeFile(settings, '{');
            await expect(check()).resolves.toBe(true);
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
      );

      it.each([
        ['a command that signs in to AWS', { awsAuthRefresh: 'aws sso login' }],
        ['a command that gives AWS keys', { awsCredentialExport: './keys' }],
        ['a command that signs in to Google', { gcpAuthRefresh: 'gcloud' }],
        ['an AWS profile of its own', { env: { AWS_PROFILE: 'other' } }],
        ['nothing it can read', 'not json'],
      ])(
        "stays in the app when Claude's own settings hold %s",
        async (_what, settings) => {
          const root = await mkdtemp(join(tmpdir(), 'cloud-settings-'));
          const text =
            typeof settings === 'string' ? settings : JSON.stringify(settings);
          const [folder, project] = [
            join(root, 'claude'),
            join(root, 'project'),
          ];
          const env = { HOME: root, CLAUDE_CONFIG_DIR: folder };
          try {
            await mkdir(join(project, '.claude'), { recursive: true });
            await mkdir(folder);
            await expect(claudeSettingsChangeCloud(env, project)).resolves.toBe(
              false,
            );
            await writeFile(join(project, '.claude', 'settings.json'), text);
            await expect(claudeSettingsChangeCloud(env, project)).resolves.toBe(
              true,
            );
            await expect(
              claudeSettingsChangeCloud(env, undefined),
            ).resolves.toBe(false);
            await writeFile(join(folder, 'settings.json'), text);
            await expect(
              claudeSettingsChangeCloud(env, undefined),
            ).resolves.toBe(true);
            const nowhere = join(root, 'nowhere');
            const changes = (managed: object): Promise<boolean> =>
              claudeSettingsChangeCloud(
                { HOME: root, CLAUDE_CONFIG_DIR: nowhere },
                undefined,
                {
                  files: [],
                  folder: nowhere,
                  ...managed,
                },
              );
            await expect(changes({})).resolves.toBe(false);
            await expect(changes({ folder })).resolves.toBe(true);
            await expect(
              changes({ files: [join(folder, 'settings.json')] }),
            ).resolves.toBe(true);
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
      );
    });

    describe('while a sign-in token pays instead', () => {
      const TOKEN = 'sk-ant-oat-canary';
      const PLACEHOLDER = 'canopy-loopback-broker';
      beforeEach(() => {
        delete environment.ANTHROPIC_API_KEY;
        environment.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
      });
      const send = (
        env: Readonly<Record<string, string>> | undefined,
      ): Promise<Response> =>
        fetch(`${env?.ANTHROPIC_BASE_URL ?? ''}/v1/messages?beta=true`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env?.CLAUDE_CODE_OAUTH_TOKEN ?? ''}`,
            'anthropic-beta': 'oauth-2025-04-20',
            'content-type': 'application/json',
            'x-app': 'cli',
          },
          body: '{}',
        });

      it('sends the token only from the app, with the headers Claude wrote', async () => {
        quota = 'reached';
        const result = await ask();
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        const { lease, claudeRouting } = attested(result);
        expect(lease?.envOverride).toMatchObject({
          CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER,
          ANTHROPIC_AUTH_TOKEN: '',
          ANTHROPIC_API_KEY: '',
        });
        expect(claudeRouting).toMatchObject({
          route: 'native_subscription',
          userCredential: true,
          quota: 'clear',
        });
        expect((await send(lease?.envOverride)).status).toBe(200);
        expect(seen[0]).toMatchObject({
          authorization: `Bearer ${TOKEN}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'x-app': 'cli',
        });
        expect(seen[0]).not.toHaveProperty('x-api-key');
      });

      it('names the token when asked for the stored sign-in, and vouches for nothing', async () => {
        const refused: unknown = await ask({ route: 'native' }).catch(
          (error: unknown) => error,
        );
        expect(turnCredentialRefusalReason(refused)).toBe('app_token');
        expect(issuer.size()).toBe(0);
      });

      it('never follows its endpoint to another host with the token', async () => {
        const { port } = other.address() as AddressInfo;
        redirectTo = `http://127.0.0.1:${String(port)}/v1/messages`;
        const { lease } = attested(await ask());
        const answer = await send(lease?.envOverride);
        expect(answer.ok).toBe(false);
        expect(await answer.text()).not.toContain(TOKEN);
        expect(seen.length).toBeGreaterThan(0);
        expect(elsewhere).toEqual([]);
      });

      it.each([
        ['is removed', { CLAUDE_CODE_OAUTH_TOKEN: '' }],
        ['is replaced', { CLAUDE_CODE_OAUTH_TOKEN: 'other' }],
        ['meets a key', { ANTHROPIC_API_KEY: KEY }],
        ['gets another endpoint', { ANTHROPIC_BASE_URL: 'https://a.test' }],
      ])(
        'sends nothing upstream once the token %s',
        async (_change, next: Record<string, string>) => {
          const { lease } = attested(await ask());
          Object.assign(environment, next);
          expect((await send(lease?.envOverride)).status).toBe(401);
          expect(seen).toEqual([]);
        },
      );

      it.each([
        ['Bedrock', { CLAUDE_CODE_USE_BEDROCK: '1' }],
        [
          'a header that is a second credential',
          { ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: other' },
        ],
      ])(
        'vouches for nothing next to %s',
        async (_what, extra: Record<string, string>) => {
          Object.assign(environment, extra);
          await expect(ask()).rejects.toThrow(/stays in the desktop app/);
          expect(issuer.size()).toBe(0);
        },
      );
    });

    it('CAN-9909: the app hands Codex an OpenAI key, which a provider in its settings can name', () => {
      const environment = { OPENAI_API_KEY: KEY };
      expect(sanitizeCodexSpawnEnvironment(environment)).toEqual(environment);
      expect(resolveCodexSpawnProfile({ environment })).toMatchObject({
        environment,
      });
    });

    it.each<[string, unknown, boolean]>([
      ['no provider of their own', {}, false],
      ['the built-in provider', { model_provider: 'openai' }, false],
      [
        'a provider that reads the OpenAI key',
        {
          model_provider: 'mine',
          model_providers: { mine: { env_key: 'OPENAI_API_KEY' } },
        },
        true,
      ],
      [
        'a provider that sends it in a header',
        {
          model_provider: 'mine',
          model_providers: {
            mine: { env_http_headers: { 'x-key': 'OPENAI_API_KEY' } },
          },
        },
        true,
      ],
      [
        'a provider with a key core-daemon passes on',
        {
          model_provider: 'mine',
          model_providers: { mine: { env_key: 'MY_GATEWAY_KEY' } },
        },
        false,
      ],
      [
        'the OpenAI key only for a provider that is not in use',
        {
          model_provider: 'openai',
          model_providers: { mine: { env_key: 'OPENAI_API_KEY' } },
        },
        false,
      ],
    ])(
      'CAN-9909: with %s in the Codex settings, needs the app: %#',
      (_what, config, needsApp) => {
        const { kind } = readCodexKey(config, {
          OPENAI_API_KEY: KEY,
          MY_GATEWAY_KEY: 'other',
        });
        expect(kind).toBe(needsApp ? 'key' : 'none');
      },
    );

    it('CAN-9909: calls Codex settings it cannot read unreadable', () => {
      for (const config of [undefined, 'x', { model_provider: 3 }])
        expect(() => readCodexKey(config, {})).toThrow('unreadable');
    });

    it('CAN-9909: vouches for no Codex turn whose settings name a key core-daemon withholds', async () => {
      environment.OPENAI_API_KEY = KEY;
      const refused: unknown = await ask({
        provider: 'codex',
        route: 'native',
      }).catch((error: unknown) => error);
      expect(turnCredentialRefusalReason(refused)).toBe('app_token');
      expect(issuer.size()).toBe(0);
    });

    it('uses the public endpoint when none is set', () => {
      expect(readOwnClaudeKey({ ANTHROPIC_API_KEY: KEY })).toMatchObject({
        upstreamUrl: 'https://api.anthropic.com',
        apiKeyHeader: true,
      });
    });
  });
}
