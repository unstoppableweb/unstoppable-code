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
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  getLocalModelGatewayOrganizationId,
  readLocalModelGateway,
  resetLocalModelGatewayStoreForTests,
  updateLocalModelGateway,
} from '../../lib/local-model-gateway-store';
import { loadModelGatewayCredential } from '../../lib/model-gateway-credential-store';
import * as atomicFile from '../../lib/atomic-file';
import {
  getLocalModelGatewayStorePath,
  getModelGatewayCredentialStorePath,
} from '../../lib/paths';

/*
 * The shared AI gateway credential harness (CAN-8608, extended by CAN-8794).
 * It drives the real Settings owners and the real gateway and account stores;
 * only the OS cipher and HTTP are replaced. A recording fetch answers
 * `/v1/models` and the hosted gateway authorize route, and keeps every request
 * with its full URL, headers and body for the redaction checks. Accounts
 * change only through the account store's own write path, so its read cache
 * never serves a replaced account.
 */

export const GATEWAY_URL = 'https://gateway.example.test';
/** IBM Bob's preset URL; its fake answers `/inference/v1/model/info`. */
export const IBM_BOB_URL = 'https://api.us-east.bob.ibm.com/inference/v1';
const IBM_BOB_ORIGIN = 'https://api.us-east.bob.ibm.com';
/** A self-hosted Bob, which only a saved gateway kind marks as Bob. */
export const SELF_HOSTED_BOB_URL = 'https://bob.example.test/inference';
const SELF_HOSTED_BOB_ORIGIN = 'https://bob.example.test';
export const IBM_BOB_MODEL_INFO_PATH = '/inference/v1/model/info';
/** The hosted settings origin a fake settings session sends to. */
export const HOSTED_URL = 'https://cloud.example.test';
export const AUTHORIZE_PATH = '/api/v1/settings/ai-gateway/authorize';
export const HARNESS_ACCOUNT_ID = 'account-harness';
export const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
export const PERSONAL_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
/** An organization the signed-in account has no gateway policy for. */
export const REFUSED_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
/**
 * One organization's three gateways (CAN-10012): a self-hosted IBM Bob, a
 * LiteLLM at `GATEWAY_URL`, and a second LiteLLM at the same URL.
 */
export const BOB_GATEWAY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const LITELLM_GATEWAY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const LITELLM_2_GATEWAY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export interface RecordedRequest {
  /** The full URL, query and fragment included. */
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

/** How the fake gateway answers `/v1/models`. */
export type GatewayAnswer = 'models' | 'offline' | number;
/**
 * How the fake IBM Bob answers: its model list, its network edge's HTML
 * refusal, or a JSON error status.
 */
export type IbmBobAnswer = 'models' | 'edge' | number;

/** Bob's `/v1/model/info`, as live qualification read it (sanitized). */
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

// A recognisable stand-in for the OS cipher: sealed bytes never carry the
// plaintext, and anything not sealed by it fails to decrypt.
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

/** What a locked OS keychain reports on a read. */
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

/** What an unavailable OS keychain reports on an encryption. */
function secureStorageWriteFailure(): Error {
  return Object.assign(new Error('Secure storage is unavailable'), {
    secureStorageFailure: {
      version: 1,
      code: 'SECURE_STORAGE_WRITE_UNAVAILABLE',
      operation: 'write',
      state: 'unavailable',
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

// Matches on origin and path, so a query or fragment still counts.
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

/** An organization role, as the account entry and hosted settings name it. */
export type HarnessOrganizationRole = 'OWNER' | 'ADMIN' | 'MEMBER';

/** What hosted settings hold for an account: its organization standing. */
interface HostedMembership {
  readonly role: HarnessOrganizationRole;
  /** Whether the organization's plan includes `custom_model_gateway`. */
  readonly entitled: boolean;
}

/** Names the session's account to the fake hosted route, as its token would. */
const SESSION_ACCOUNT_HEADER = 'x-harness-session-account';

// What the hosted authorize route answers: 400 for a body its schema
// refuses, then as `authorizeGatewayConnection` does: for a personal scope,
// only the account's own Personal organization (409 otherwise); for an
// organization scope, 404 without a membership in it, and otherwise only an
// owner or admin, whose plan must include the gateway to connect. Hosted
// settings know nothing of the device's gateway policy.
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

/** The gateway targets an account can hold; `device` signs out. */
export type GatewayTarget = 'organization' | 'personal' | 'device';

export interface ModelGatewayHarness {
  readonly requests: RecordedRequest[];
  /** `/v1/models` requests since the last `resetRequests`. */
  modelRequests(): number;
  /** Hosted authorize requests since the last `resetRequests`. */
  authorizeRequests(): number;
  /** Sets how the fake IBM Bob answers later requests. */
  answerIbmBob(next: IbmBobAnswer): void;
  resetRequests(): void;
  /** Sets every later answer, and drops any queued by `answerNext`. */
  answer(next: GatewayAnswer): void;
  /** Answers the next `/v1/models` requests in order, then as `answer`. */
  answerNext(...next: GatewayAnswer[]): void;
  /** Runs `hook` before the next `/v1/models` request is answered. */
  duringNextModelRequest(hook: () => void | Promise<void>): void;
  /**
   * How the hosted authorize route answers: as hosted settings would for the
   * session's account (`allow`), or always with a status.
   */
  answerAuthorize(next: 'allow' | number): void;
  /**
   * Signs the account in (or out, for `device`) through the account store's
   * write path, and resolves the target's organization id. `accountId`
   * signs another account in with the same gateway policy. For
   * `organization`, `role` (default `MEMBER`, who may save a key but not
   * connect) and `entitled` (default true) are also what hosted settings
   * hold for that account, in that organization alone; any other target
   * leaves the account no hosted organization.
   */
  useTarget(
    target: GatewayTarget,
    options?: {
      readonly accountId?: string;
      readonly role?: HarnessOrganizationRole;
      readonly entitled?: boolean;
    },
  ): Promise<string>;
  /**
   * Gives the account a role in `organizationId` in hosted settings alone,
   * as one granted after the device's account entry last synced: the device
   * holds neither the role nor a gateway policy for it. The next `useTarget`
   * for the account drops it.
   */
  grantHostedRole(
    organizationId: string,
    options: {
      readonly accountId?: string;
      readonly role: HarnessOrganizationRole;
      readonly entitled?: boolean;
    },
  ): void;
  /**
   * Signs a member in whose organization lists three gateways from a server
   * that keeps lists (CAN-10012), in `order` (the default first): IBM Bob at
   * `SELF_HOSTED_BOB_URL` and two LiteLLMs at `GATEWAY_URL`.
   */
  useGatewayList(order: readonly string[]): Promise<string>;
  /** Saves a device gateway at `GATEWAY_URL`, which offers its settings. */
  enableDeviceGatewaySettings(): Promise<void>;
  /**
   * A hosted settings session for `accountId` that sends through the
   * recording fetch. `onAuthorize` runs before each authorize request is
   * sent, with its 1-based count; `onAuthorized` runs once its response
   * arrives, and a throw discards that response, as a disposed session does.
   */
  hostedSession(options?: {
    readonly accountId?: string;
    readonly onAuthorize?: (call: number) => void | Promise<void>;
    readonly onAuthorized?: (call: number) => void | Promise<void>;
  }): SettingsBridgeSession;
  /** The stored key and its URL, read through the store. */
  readStored(
    organizationId: string,
  ): Promise<{ apiKey: string; baseUrlAtSave: string } | null>;
  /** Fails every secure-storage read until the returned restore runs. */
  failSecureStorageReads(): () => void;
  /** Fails every secure-storage encryption until the returned restore runs. */
  failSecureStorageWrites(): () => void;
  /**
   * Makes the device gateway store unreadable, without a secure-storage
   * failure record, until the returned restore runs.
   */
  breakDeviceStore(): Promise<() => Promise<void>>;
  /**
   * Runs `hook` before each atomic write under the gateway store's path
   * (the store and its backups), until the returned restore runs. A hook
   * that throws fails that write.
   */
  interceptStoreWrites(
    hook: (path: string) => void | Promise<void>,
  ): () => void;
  /**
   * Writes of the gateway store and the device gateway store (backups
   * excluded) since the last `resetRequests`, failed ones included.
   */
  storeWrites(): number;
  /** Rejects every `invalidateModelGatewaySessions` call until restore. */
  failSessionInvalidation(): Promise<{
    calls(): number;
    restore(): void;
  }>;
  /**
   * Restores the stand-ins and deletes the gateway stores (and their backups)
   * this file wrote: the data root is the Jest worker's, so a later test file
   * in the same worker would otherwise read this file's records.
   */
  restore(): Promise<void>;
}

/** Deletes `path` and every sibling named after it (its backups). */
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

/**
 * Installs the cipher stand-in and the recording fetch. Requests to neither
 * the gateway nor the hosted authorize route go to `fallback`, or are refused.
 */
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
  // Hosted settings' memberships, by account and then organization.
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
  let storeWrites = 0;
  let writeHook: ((path: string) => void | Promise<void>) | null = null;
  const realWrite = atomicFile.writeFileAtomically;
  const writeSpy = jest
    .spyOn(atomicFile, 'writeFileAtomically')
    .mockImplementation(async (path, ...rest) => {
      const storePath = getModelGatewayCredentialStorePath();
      if (path === storePath || path === getLocalModelGatewayStorePath())
        storeWrites += 1;
      if (writeHook && path.startsWith(storePath)) await writeHook(path);
      return realWrite(path, ...rest);
    });
  const harness: ModelGatewayHarness = {
    requests,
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
      storeWrites = 0;
    },
    storeWrites: () => storeWrites,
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
        return getLocalModelGatewayOrganizationId();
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
      // A member (by default) whose organization enforces this gateway.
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
        // The same upstream model at the same URL, under its own id.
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
      if (await readLocalModelGateway()) return;
      await updateLocalModelGateway({
        expectedOrganizationId: await getLocalModelGatewayOrganizationId(),
        expectedRevision: 'absent',
        baseUrl: GATEWAY_URL,
      });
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
      // Only the members gateway connect reads; the real session mints tokens.
      return session as unknown as SettingsBridgeSession;
    },
    readStored: async (organizationId) => {
      const record = await loadModelGatewayCredential(organizationId);
      return record
        ? { apiKey: record.apiKey, baseUrlAtSave: record.baseUrlAtSave }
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
    failSecureStorageWrites: () => {
      encrypt.mockImplementation(() => {
        throw secureStorageWriteFailure();
      });
      return () => {
        encrypt.mockImplementation(seal);
      };
    },
    breakDeviceStore: async () => {
      const path = getLocalModelGatewayStorePath();
      const aside = `${path}.harness-aside`;
      await mkdir(dirname(path), { recursive: true });
      const existed = await rename(path, aside).then(
        () => true,
        () => false,
      );
      // A directory in its place fails the read without a failure record.
      await mkdir(path);
      resetLocalModelGatewayStoreForTests();
      return async () => {
        await rm(path, { recursive: true, force: true });
        if (existed) await rename(aside, path);
        resetLocalModelGatewayStoreForTests();
      };
    },
    interceptStoreWrites: (hook) => {
      writeHook = hook;
      return () => {
        writeHook = null;
      };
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
      writeSpy.mockRestore();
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

// The registered gateway golden owns this fixture and the settings IPC runtime.
// Keep the device cases in their own suite while sharing that one installation.
let activeHarness: ModelGatewayHarness | undefined;
registerLocalModelGatewayGoldenSuite(() => {
  if (!activeHarness) throw new Error('Gateway fixture was not installed');
  return activeHarness;
});
