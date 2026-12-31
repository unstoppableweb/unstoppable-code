import { registerLocalModelGatewayGoldenSuite } from '../local-model-gateway-golden-suite';
import { safeStorage } from 'electron';
import { gatewayAuthorizationSchema } from '@canopy/protocol/model-gateway';
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import type { SettingsBridgeSession } from '../../canopy-cloud/settings-session';
import {
  clearCanopyCloudAccount,
  invalidateCanopyCloudAccountCache,
  saveCanopyCloudAccount,
  type CanopyCloudAccountEntry,
} from '../../lib/canopy-cloud-account-store';
import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  localModelGatewayCredentialFor,
  parseLocalModelGatewayDocument,
} from '@canopy/core-runtime/node/vault';
import { resetLocalModelGatewayStoreForTests } from '../../lib/local-model-gateway-store';
import {
  getLocalModelGatewayStorePath,
  getModelGatewayCredentialStorePath,
} from '../../lib/paths';
import type { InProcessGatewayCustody } from './in-process-gateway-custody';

export type HarnessGatewayCustody = Pick<
  InProcessGatewayCustody,
  | 'custody'
  | 'deviceOrganizationId'
  | 'accountDocument'
  | 'deviceDocument'
  | 'failDeviceReads'
  | 'writes'
>;

export const GATEWAY_URL = 'https://gateway.example.test';
export const IBM_BOB_URL = 'https://api.us-east.bob.ibm.com/inference/v1';
const IBM_BOB_ORIGIN = 'https://api.us-east.bob.ibm.com';
export const SELF_HOSTED_BOB_URL = 'https://bob.example.test/inference';
const SELF_HOSTED_BOB_ORIGIN = 'https://bob.example.test';
export const IBM_BOB_MODEL_INFO_PATH = '/inference/v1/model/info';
export const HOSTED_URL = 'https://cloud.example.test';
export const AUTHORIZE_PATH = '/api/v1/settings/ai-gateway/authorize';
export const HARNESS_ACCOUNT_ID = 'account-harness';
export const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
export const PERSONAL_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
export const REFUSED_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
export const BOB_GATEWAY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const LITELLM_GATEWAY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const LITELLM_2_GATEWAY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export type GatewayAnswer = 'models' | 'offline' | number;
export type IbmBobAnswer = 'models' | 'edge' | number;

function ibmBobModelInfo(): Response {
  const row = (name: string, input: number): unknown => ({
    model_name: name,
    litellm_params: { model: name },
    model_info: {
      id: `fixture-${name}`,
      max_input_tokens: input,
      max_output_tokens: 32000,
      max_tokens: 32000,
      supports_vision: true,
      supports_prompt_caching: true,
    },
  });
  return Response.json({
    data: [
      row('fast', 200000),
      row('premium', 200000),
      row('fast', 200000),
      row('wxO-model', 1000000),
    ],
  });
}

const SEALED = 'sealed:';
function seal(value: string): Buffer {
  return Buffer.from(
    `${SEALED}${Buffer.from(value, 'utf8').toString('base64')}`,
  );
}
function unseal(value: Buffer): string {
  const text = value.toString('utf8');
  if (!text.startsWith(SEALED)) throw new Error('Unable to decrypt');
  return Buffer.from(text.slice(SEALED.length), 'base64').toString('utf8');
}

function secureStorageReadFailure(): Error {
  return Object.assign(new Error('Secure storage is locked'), {
    secureStorageFailure: {
      version: 1,
      code: 'SECURE_STORAGE_READ_UNAVAILABLE',
      operation: 'read',
      state: 'locked',
      backend: null,
      retryable: true,
    },
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL {
  return new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
  );
}

function isRequestTo(
  request: RecordedRequest,
  origin: string,
  pathname: string,
): boolean {
  const url = new URL(request.url);
  return url.origin === origin && url.pathname === pathname;
}

function accountEntry(
  fields: Partial<CanopyCloudAccountEntry>,
  accountId = HARNESS_ACCOUNT_ID,
): CanopyCloudAccountEntry {
  return {
    apiKey: 'csk_harness_account',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    account: {
      id: accountId,
      name: 'Harness account',
      email: 'harness@example.test',
      role: 'DEVELOPER',
    },
    ...fields,
  };
}

export type HarnessOrganizationRole = 'OWNER' | 'ADMIN' | 'MEMBER';

interface HostedMembership {
  readonly role: HarnessOrganizationRole;
  readonly entitled: boolean;
}

const SESSION_ACCOUNT_HEADER = 'x-harness-session-account';

function hostedAuthorization(
  body: string | null,
  membership: (organizationId: string) => HostedMembership | undefined,
): { organizationId: string } | { status: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    return { status: 400 };
  }
  const request = gatewayAuthorizationSchema.safeParse(parsed);
  if (!request.success) return { status: 400 };
  const { scope, intent } = request.data;
  if (scope.kind === 'personal')
    return scope.expectedOrganizationId === PERSONAL_ORGANIZATION_ID
      ? { organizationId: scope.expectedOrganizationId }
      : { status: 409 };
  const held = membership(scope.organizationId);
  if (!held) return { status: 404 };
  if (held.role !== 'OWNER' && held.role !== 'ADMIN') return { status: 403 };
  if (intent === 'connect' && !held.entitled) return { status: 403 };
  return { organizationId: scope.organizationId };
}

export type GatewayTarget = 'organization' | 'personal' | 'device';

export interface ModelGatewayHarness {
  readonly requests: RecordedRequest[];
  useCustody(custody: HarnessGatewayCustody | null): void;
  deviceOrganizationId(): Promise<string>;
  modelRequests(): number;
  authorizeRequests(): number;
  answerIbmBob(next: IbmBobAnswer): void;
  resetRequests(): void;
  answer(next: GatewayAnswer): void;
  answerNext(...next: GatewayAnswer[]): void;
  duringNextModelRequest(hook: () => void | Promise<void>): void;
  answerAuthorize(next: 'allow' | number): void;
  useTarget(
    target: GatewayTarget,
    options?: {
      readonly accountId?: string;
      readonly role?: HarnessOrganizationRole;
      readonly entitled?: boolean;
    },
  ): Promise<string>;
  grantHostedRole(
    organizationId: string,
    options: {
      readonly accountId?: string;
      readonly role: HarnessOrganizationRole;
      readonly entitled?: boolean;
    },
  ): void;
  useGatewayList(order: readonly string[]): Promise<string>;
  enableDeviceGatewaySettings(): Promise<void>;
  hostedSession(options?: {
    readonly accountId?: string;
    readonly onAuthorize?: (call: number) => void | Promise<void>;
    readonly onAuthorized?: (call: number) => void | Promise<void>;
  }): SettingsBridgeSession;
  readStored(
    organizationId: string,
  ): Promise<{ apiKey: string; baseUrlAtSave: string } | null>;
  failSecureStorageReads(): () => void;
  breakDeviceStore(): Promise<() => Promise<void>>;
  storeWrites(): number;
  failSessionInvalidation(): Promise<{
    calls(): number;
    restore(): void;
  }>;
  restore(): Promise<void>;
}

async function removeStoreFiles(path: string): Promise<void> {
  const directory = dirname(path);
  const name = basename(path);
  const siblings = await readdir(directory).catch(() => []);
  await Promise.all(
    siblings
      .filter((sibling) => sibling.startsWith(name))
      .map((sibling) =>
        rm(join(directory, sibling), { recursive: true, force: true }),
      ),
  );
}

export function installModelGatewayHarness(
  options: {
    fallback?: (url: URL, init?: RequestInit) => Promise<Response>;
  } = {},
): ModelGatewayHarness {
  const requests: RecordedRequest[] = [];
  let answer: GatewayAnswer = 'models';
  const queued: GatewayAnswer[] = [];
  const modelRequestHooks: (() => void | Promise<void>)[] = [];
  let authorizeAnswer: 'allow' | number = 'allow';
  let ibmBobAnswer: IbmBobAnswer = 'models';
  const hostedMemberships = new Map<string, Map<string, HostedMembership>>();
  const grantHostedRole = (
    accountId: string,
    organizationId: string,
    membership: HostedMembership,
  ): void => {
    const held =
      hostedMemberships.get(accountId) ?? new Map<string, HostedMembership>();
    held.set(organizationId, membership);
    hostedMemberships.set(accountId, held);
  };
  const encrypt = jest
    .spyOn(safeStorage, 'encryptString')
    .mockImplementation(seal);
  const decrypt = jest
    .spyOn(safeStorage, 'decryptString')
    .mockImplementation(unseal);
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input, init) => {
      const url = requestUrl(input);
      const body = typeof init?.body === 'string' ? init.body : null;
      requests.push({
        url: url.href,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body,
      });
      if (url.origin === HOSTED_URL && url.pathname === AUTHORIZE_PATH) {
        const account = new Headers(init?.headers).get(SESSION_ACCOUNT_HEADER);
        const answer =
          authorizeAnswer === 'allow'
            ? hostedAuthorization(body, (organizationId) =>
                account === null
                  ? undefined
                  : hostedMemberships.get(account)?.get(organizationId),
              )
            : { status: authorizeAnswer };
        return Promise.resolve(
          'organizationId' in answer
            ? Response.json(answer)
            : new Response('Refused', { status: answer.status }),
        );
      }
      if (
        url.origin === IBM_BOB_ORIGIN ||
        url.origin === SELF_HOSTED_BOB_ORIGIN
      ) {
        if (url.pathname !== IBM_BOB_MODEL_INFO_PATH)
          return Promise.resolve(
            Response.json(
              { error: 'forbidden', message: 'Access denied' },
              { status: 403 },
            ),
          );
        return Promise.resolve(
          ibmBobAnswer === 'models'
            ? ibmBobModelInfo()
            : ibmBobAnswer === 'edge'
              ? new Response(
                  '<!DOCTYPE html><title>Attention Required!</title>',
                  {
                    status: 403,
                    headers: { 'content-type': 'text/html; charset=UTF-8' },
                  },
                )
              : Response.json(
                  { error: { message: 'invalid JWT' } },
                  { status: ibmBobAnswer },
                ),
        );
      }
      if (url.origin !== GATEWAY_URL)
        return options.fallback
          ? options.fallback(url, init)
          : Promise.reject(new TypeError('Unexpected origin'));
      if (url.pathname !== '/v1/models')
        return Promise.resolve(new Response('Not found', { status: 404 }));
      const current = queued.shift() ?? answer;
      const hook = modelRequestHooks.shift();
      return Promise.resolve(hook?.()).then(() =>
        current === 'offline'
          ? Promise.reject(new TypeError('fetch failed'))
          : current === 'models'
            ? Response.json({ data: [{ id: 'model-a' }] })
            : new Response('Refused', { status: current }),
      );
    });
  let custody: HarnessGatewayCustody | null = null;
  const attached = (): HarnessGatewayCustody => {
    if (!custody) throw new Error('No gateway custody is attached');
    return custody;
  };
  let writesAtReset = 0;
  const deviceOrganizationId = async (): Promise<string> => {
    const device = await attached().custody.readDevice();
    return device.kind === 'ok'
      ? device.organizationId
      : attached().deviceOrganizationId;
  };
  const harness: ModelGatewayHarness = {
    requests,
    useCustody: (next) => {
      custody = next;
      writesAtReset = next?.writes() ?? 0;
    },
    deviceOrganizationId,
    modelRequests: () =>
      requests.filter((request) =>
        isRequestTo(request, GATEWAY_URL, '/v1/models'),
      ).length,
    authorizeRequests: () =>
      requests.filter((request) =>
        isRequestTo(request, HOSTED_URL, AUTHORIZE_PATH),
      ).length,
    resetRequests: () => {
      requests.length = 0;
      writesAtReset = custody?.writes() ?? 0;
    },
    storeWrites: () => (custody?.writes() ?? 0) - writesAtReset,
    answer: (next) => {
      answer = next;
      queued.length = 0;
      modelRequestHooks.length = 0;
    },
    answerNext: (...next) => {
      queued.push(...next);
    },
    duringNextModelRequest: (hook) => {
      modelRequestHooks.push(hook);
    },
    answerAuthorize: (next) => {
      authorizeAnswer = next;
    },
    answerIbmBob: (next) => {
      ibmBobAnswer = next;
    },
    useTarget: async (
      target,
      { accountId = HARNESS_ACCOUNT_ID, role = 'MEMBER', entitled = true } = {},
    ) => {
      hostedMemberships.delete(accountId);
      if (target === 'device') {
        await clearCanopyCloudAccount();
        return deviceOrganizationId();
      }
      if (target === 'personal') {
        await saveCanopyCloudAccount(
          accountEntry(
            { personalOrganizationId: PERSONAL_ORGANIZATION_ID },
            accountId,
          ),
        );
        return PERSONAL_ORGANIZATION_ID;
      }
      grantHostedRole(accountId, ORGANIZATION_ID, { role, entitled });
      await saveCanopyCloudAccount(
        accountEntry(
          {
            organizations: [
              {
                id: ORGANIZATION_ID,
                name: 'Gateway org',
                role,
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            enforcedSettings: [
              {
                organizationId: ORGANIZATION_ID,
                organizationName: 'Gateway org',
                policies: [
                  {
                    kind: 'model-gateway',
                    baseUrl: GATEWAY_URL,
                    models: [],
                    enforced: true,
                    promptCachePassthrough: true,
                  },
                ],
              },
            ],
          },
          accountId,
        ),
      );
      return ORGANIZATION_ID;
    },
    useGatewayList: async (order) => {
      const gateways: Record<
        string,
        {
          baseUrl: string;
          gatewayKind: 'ibm-bob' | 'litellm';
          name: string;
          model: { id: string; gatewayId: string; harness: 'claude' | 'codex' };
        }
      > = {
        [BOB_GATEWAY_ID]: {
          baseUrl: SELF_HOSTED_BOB_URL,
          gatewayKind: 'ibm-bob',
          name: 'IBM Bob',
          model: { id: 'org-bob-fast', gatewayId: 'fast', harness: 'codex' },
        },
        [LITELLM_GATEWAY_ID]: {
          baseUrl: GATEWAY_URL,
          gatewayKind: 'litellm',
          name: 'LiteLLM',
          model: {
            id: 'org-litellm-opus',
            gatewayId: 'anthropic/claude-opus-5.5',
            harness: 'claude',
          },
        },
        [LITELLM_2_GATEWAY_ID]: {
          baseUrl: GATEWAY_URL,
          gatewayKind: 'litellm',
          name: 'LiteLLM 2',
          model: {
            id: 'org-litellm2-opus',
            gatewayId: 'anthropic/claude-opus-5.5',
            harness: 'claude',
          },
        },
      };
      grantHostedRole(HARNESS_ACCOUNT_ID, ORGANIZATION_ID, {
        role: 'MEMBER',
        entitled: true,
      });
      await saveCanopyCloudAccount(
        accountEntry({
          capabilities: [AI_GATEWAY_LIST_CAPABILITY],
          organizations: [
            {
              id: ORGANIZATION_ID,
              name: 'Gateway org',
              role: 'MEMBER',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          enforcedSettings: [
            {
              organizationId: ORGANIZATION_ID,
              organizationName: 'Gateway org',
              policies: order.map((gatewayId) => {
                const gateway = gateways[gatewayId];
                if (!gateway) throw new Error(`Unknown gateway ${gatewayId}`);
                return {
                  kind: 'model-gateway' as const,
                  gatewayId,
                  displayName: gateway.name,
                  baseUrl: gateway.baseUrl,
                  gatewayKind: gateway.gatewayKind,
                  models: [
                    {
                      ...gateway.model,
                      label: `${gateway.name} model`,
                      contextWindow: 200000,
                      supportedThinkingLevels: ['off' as const],
                      toolSchemaProfile: 'standard' as const,
                    },
                  ],
                  enforced: false,
                  promptCachePassthrough: true,
                };
              }),
            },
          ],
        }),
      );
      return ORGANIZATION_ID;
    },
    grantHostedRole: (
      organizationId,
      { accountId = HARNESS_ACCOUNT_ID, role, entitled = true },
    ) => {
      grantHostedRole(accountId, organizationId, { role, entitled });
    },
    enableDeviceGatewaySettings: async () => {
      const device = await attached().custody.readDevice();
      if (device.kind !== 'ok') throw new Error('No device gateway record');
      if (device.gateway) return;
      const updated = await attached().custody.updateDevice({
        expectedOrganizationId: device.organizationId,
        expectedRevision: device.revision,
        baseUrl: GATEWAY_URL,
      });
      if (updated.kind !== 'ok') throw new Error('No device gateway saved');
    },
    hostedSession: ({
      accountId = HARNESS_ACCOUNT_ID,
      onAuthorize,
      onAuthorized,
    } = {}) => {
      let authorizeCalls = 0;
      const session = {
        accountId,
        state: 'ready',
        fetch: async (path: string, init?: RequestInit): Promise<Response> => {
          if (path !== AUTHORIZE_PATH)
            return fetch(`${HOSTED_URL}${path}`, init);
          authorizeCalls += 1;
          const call = authorizeCalls;
          await onAuthorize?.(call);
          const headers = new Headers(init?.headers);
          headers.set(SESSION_ACCOUNT_HEADER, accountId);
          const response = await fetch(`${HOSTED_URL}${path}`, {
            ...init,
            headers,
          });
          await onAuthorized?.(call);
          return response;
        },
      };
      return session as unknown as SettingsBridgeSession;
    },
    readStored: async (organizationId) => {
      const held = attached();
      if (organizationId === (await deviceOrganizationId())) {
        const raw = await held.deviceDocument();
        const document =
          raw === null
            ? null
            : parseLocalModelGatewayDocument(JSON.stringify(raw));
        const stored = document && localModelGatewayCredentialFor(document);
        return stored
          ? {
              apiKey: stored.record.apiKey,
              baseUrlAtSave: stored.record.baseUrlAtSave,
            }
          : null;
      }
      const newest = Object.values(
        (await held.accountDocument())?.records ?? {},
      )
        .filter((record) => record.organizationId === organizationId)
        .sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        )[0];
      return newest
        ? { apiKey: newest.apiKey, baseUrlAtSave: newest.baseUrlAtSave }
        : null;
    },
    failSecureStorageReads: () => {
      invalidateCanopyCloudAccountCache();
      decrypt.mockImplementation(() => {
        throw secureStorageReadFailure();
      });
      return () => {
        decrypt.mockImplementation(unseal);
        invalidateCanopyCloudAccountCache();
      };
    },
    breakDeviceStore: () => {
      const held = attached();
      held.failDeviceReads(true);
      return Promise.resolve(() => {
        held.failDeviceReads(false);
        return Promise.resolve();
      });
    },
    failSessionInvalidation: async () => {
      const sessions = await import('@canopy/core-runtime/node/agent/session');
      const invalidate = jest
        .spyOn(sessions, 'invalidateModelGatewaySessions')
        .mockRejectedValue(new Error('Session invalidation failed'));
      return {
        calls: () => invalidate.mock.calls.length,
        restore: () => invalidate.mockRestore(),
      };
    },
    restore: async () => {
      fetchSpy.mockRestore();
      encrypt.mockRestore();
      decrypt.mockRestore();
      await removeStoreFiles(getModelGatewayCredentialStorePath());
      await removeStoreFiles(getLocalModelGatewayStorePath());
      resetLocalModelGatewayStoreForTests();
    },
  };
  activeHarness = harness;
  return harness;
}

let activeHarness: ModelGatewayHarness | undefined;
registerLocalModelGatewayGoldenSuite(() => {
  if (!activeHarness) throw new Error('Gateway fixture was not installed');
  return activeHarness;
});
