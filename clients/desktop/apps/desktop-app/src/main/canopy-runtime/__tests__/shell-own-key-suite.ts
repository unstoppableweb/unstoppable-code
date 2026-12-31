import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import { CodexGatewayProxyService } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import { holdsClaudeSignInToken } from '../../agents/user-supplied-credential';
import {
  leaseClaudeSignInToken,
  leaseOwnClaudeKey,
} from '../daemon-own-key-lease';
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

const MODEL = 'claude-native';
const SUBSCRIPTION_SHOWN = {
  from: 'composer' as const,
  displayed: 'subscription' as const,
  choice: { kind: 'default' as const },
};
const WINDOW = { caller: WINDOW_CALLER };

export function registerShellOwnKeySuite(): void {
  describe('CAN-9911: a message while a Claude key or token is set only in the shell', () => {
    let shell: Record<string, string>;
    let seen: IncomingHttpHeaders[];
    let answers: WorkerAgentHostResult[];
    let broker: CodexGatewayProxyService;
    let issuer: DaemonTurnCredentialIssuer;
    const provider = createServer((incoming, response) => {
      seen.push(incoming.headers);
      incoming.resume();
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    });

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        provider.listen(0, '127.0.0.1', resolve);
      });
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => {
        provider.close(() => resolve());
      });
    });

    beforeEach(() => {
      const { port } = provider.address() as AddressInfo;
      shell = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}` };
      seen = [];
      answers = [];
      broker = new CodexGatewayProxyService({ retryDelaysMs: [] });
      issuer = createDaemonTurnCredentialIssuer({
        testProfile: () => Promise.resolve(undefined),
        nativeAuthenticated: () => Promise.resolve(true),
        userSuppliedCredential: (agent) =>
          Promise.resolve(
            agent === 'claude' && hasUserSuppliedClaudeCredentialInEnv(shell),
          ),
        servesBilling: () => true,
        claudeRouting: () =>
          Promise.resolve({
            route: 'native_subscription',
            quota: 'clear',
            userCredential: hasUserSuppliedClaudeCredentialInEnv(shell),
            nativeAccountChangedAtMs: null,
            modAdmission: false,
            modSurface: false,
          }),
        workOwner: () =>
          Promise.resolve({ owner: { kind: 'personal' }, commit: () => true }),
        routing: () => Promise.resolve(null),
        leaseRoute: () => Promise.reject(new Error('Another payer was asked.')),
        leaseOwnKey: (_binding, signal) =>
          leaseOwnClaudeKey(() => shell, broker, signal),
        signInTokenInApp: () => Promise.resolve(holdsClaudeSignInToken(shell)),
        leaseSignInToken: (_binding, signal) =>
          leaseClaudeSignInToken(() => shell, broker, signal),
      });
    });
    afterEach(async () => {
      issuer.releaseAll();
      await broker.shutdown();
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
    const payer = (): NonNullable<
      NonNullable<Parameters<typeof withHostSendHarness>[1]>['payer']
    > => ({
      preferences: { aiCreditsRoutingMode: 'off' },
      now: () => Date.now(),
      asked: [],
      vouch,
    });
    const vouchedFor = (): string[] =>
      answers.flatMap((answer) =>
        answer.status === 'turnCredential.attested'
          ? [answer.attestation.binding.route]
          : [],
      );
    const payOnLease = async (): Promise<number> => {
      const last = answers.at(-1);
      const env =
        last?.status === 'turnCredential.attested'
          ? last.attestation.lease?.envOverride
          : undefined;
      if (!env) throw new Error('Expected a lease');
      const response = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || ''}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      await response.text();
      return response.status;
    };

    it.each([
      [
        'ANTHROPIC_API_KEY',
        'sk-ant-shell-canary',
        'x-api-key',
        'sk-ant-shell-canary',
      ],
      [
        'ANTHROPIC_AUTH_TOKEN',
        'shell-token-canary',
        'authorization',
        'Bearer shell-token-canary',
      ],
      [
        'CLAUDE_CODE_OAUTH_TOKEN',
        'sk-ant-oat-shell-canary',
        'authorization',
        'Bearer sk-ant-oat-shell-canary',
      ],
    ] as const)(
      'runs in core-daemon, %s pays and the Claude sign-in does not, and core-daemon never gets the value',
      async (name, value, header, sent) => {
        shell[name] = value;
        const pay = payer();
        await withHostSendHarness(
          async ({ route, binds, stored, hosted }) => {
            await expect(
              route(press('m-own', SUBSCRIPTION_SHOWN), WINDOW),
            ).resolves.toEqual({ disposition: 'dispatched' });
            expect(pay.asked).toEqual(['native', 'apiKey']);
            expect(vouchedFor()).toEqual(['apiKey']);
            const run = await boundTurn(binds, 'm-own');
            expect(run.launch?.routing).toMatchObject({
              route: 'native_subscription',
              userCredential: true,
            });
            await expect(hosted(run)).resolves.toMatchObject({
              nativeBilling: true,
            });
            const reachedCoreDaemon = JSON.stringify([
              answers,
              binds.map(([params]) => params),
              (await stored()).all,
            ]);
            expect(reachedCoreDaemon).toContain('Prompt m-own');
            expect(reachedCoreDaemon).not.toContain(value);
          },
          { payer: pay },
        );
        await expect(payOnLease()).resolves.toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.[header]).toBe(sent);
      },
    );

    it('pays for a message that waited in the queue too', async () => {
      shell.ANTHROPIC_API_KEY = 'sk-ant-shell-canary';
      await withHostSendHarness(
        async ({ route, automation, binds, stored, finish, launchQueued }) => {
          await route(
            press('m-first', undefined, { initiationSource: 'automation' }),
            {
              caller: featureCaller('usage-resume'),
              trusted: { feature: 'usage-resume', initiator: 'local' },
            },
          );
          await boundTurn(binds, 'm-first');
          await automation(
            request('m-queued', {
              providerType: 'claude',
              model: MODEL,
              deferredToolsAllowed: false,
            }),
          );
          expect((await stored()).queued).toEqual(['m-queued']);
          finish('m-first');
          await launchQueued('m-queued');
          const run = await boundTurn(binds, 'm-queued');
          expect(run.launch?.routing).toMatchObject({ userCredential: true });
          expect(new Set(vouchedFor())).toEqual(new Set(['apiKey']));
          expect((await stored()).all).not.toContain('canary');
        },
        { payer: payer() },
      );
    });

    it('starts nothing, on the Claude sign-in or anything else, when the key cannot be lent', async () => {
      Object.assign(shell, {
        ANTHROPIC_API_KEY: 'sk-ant-shell-canary',
        CLAUDE_CODE_USE_BEDROCK: '1',
      });
      const pay = payer();
      await withHostSendHarness(
        async ({ route, binds }) => {
          await expect(
            route(press('m-kept', SUBSCRIPTION_SHOWN), WINDOW),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'native_auth' } },
          });
          expect(pay.asked).toEqual(['native', 'apiKey']);
          expect(vouchedFor()).toEqual([]);
          expect(binds).toEqual([]);
        },
        { payer: pay },
      );
    });
  });
}
