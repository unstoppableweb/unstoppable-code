import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  AgentHostHooksNotConfiguredError,
  agentHostHooks,
  configureAgentHostHooks,
  resetAgentHostHooksForTests,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CanopyErrorPayloadSchema,
} from '@canopy/protocol/canopy-core';
import {
  MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES,
  ModelGatewayCredentialSaveResultSchema,
} from '@canopy/protocol/canopy-core/core';
import { SettingsOperationError } from '@canopy/protocol/settings';
import type * as Instrumentation from '@canopy/desktop-instrumentation/node';
import type { saveModelGatewayCredentialInOrder } from '../ipc/settings';
import type { ModelGatewayCredentialSaveRun } from '../lib/model-gateway-credential-save-outcome';
import { getLocalModelGatewayStorePath } from '../lib/paths';
import {
  DESKTOP_IPC_CALLER,
  openDesktopCredentialRuntime,
  type DesktopCredentialRuntime,
} from './helpers/credential-validate-harness';
import {
  AUTHORIZE_PATH,
  GATEWAY_URL,
  HARNESS_ACCOUNT_ID,
  HOSTED_URL,
  IBM_BOB_MODEL_INFO_PATH,
  IBM_BOB_URL,
  SELF_HOSTED_BOB_URL,
  ORGANIZATION_ID,
  REFUSED_ORGANIZATION_ID,
  BOB_GATEWAY_ID,
  LITELLM_GATEWAY_ID,
  LITELLM_2_GATEWAY_ID,
  installModelGatewayHarness,
  type GatewayTarget,
  type ModelGatewayHarness,
  type RecordedRequest,
} from './helpers/model-gateway-credential-harness';
import { secretPaths } from './helpers/secret-evidence';
import * as gatewayCredentialStore from '../lib/model-gateway-credential-store';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/daemon';
import type {
  ModelGatewayDocument,
  ModelGatewayRecord,
} from '@canopy/core-runtime/node/vault';
import * as localModelGatewayStore from '../lib/local-model-gateway-store';
import { createSettingsWriteFollowUps } from '../services/account-organization-settings-orchestration';
import { registerModelGatewayCustodyAccessSuite } from './model-gateway-custody-access-suite';
import { registerModelGatewayCustodyCallersSuite } from './model-gateway-custody-callers-suite';
import type { GatewayModelEntry } from '@canopy/protocol/llm-gateway';

import { CanopyClientError } from '@canopy/core-client';
import { createCredentialValidateHandler } from '@canopy/core-runtime/node/github';
import { GATEWAY_VALIDATE_REVISION } from '@canopy/protocol/model-gateway/discovery';
import {
  createDaemonGatewayValidationPort,
  type GatewayValidationCustody,
} from '../../../../core-daemon/src/gateway-credential-validation';
import {
  installInProcessGatewayCustody,
  type InProcessGatewayCustody,
} from './helpers/in-process-gateway-custody';
import * as accountStore from '../lib/canopy-cloud-account-store';
import * as gitHubPatEnv from '../lib/github-pat-env';
import * as gitHubPatSave from '../lib/github-pat-save';
import * as linearTokenRoute from '../canopy-runtime/daemon-linear-token-route';
import { getFeatureFlagService } from '../feature-flags';
import { SecureStorageOperationError } from '../lib/secure-storage-policy';
import * as gatewayRoute from '../canopy-runtime/daemon-gateway-validation-route';

let validateCustody: GatewayValidationCustody | null = null;
let accountPolicyUnavailable = false;
let validateEgressBlocked:
  | ((url: string, configured: boolean) => Promise<boolean>)
  | null = null;

const connectGateway = jest.fn<
  ReturnType<
    NonNullable<Parameters<typeof gatewayRoute.validateGatewayOnDaemon>[2]>
  >,
  []
>();
const forwardGateway = gatewayRoute.validateGatewayOnDaemon;

function installGatewaySession(): void {
  connectGateway.mockResolvedValue({
    revision: GATEWAY_VALIDATE_REVISION,
    validate: async (params, signal): Promise<unknown> => {
      const custody = validateCustody;
      const port = createDaemonGatewayValidationPort(
        {
          readAccount: async () => {
            const read = await accountStore.readCanopyCloudAccountWithStatus();
            if (read.status !== 'ok') throw new Error('Locked');
            return {
              kind: 'ok',
              record: readCloudAccountRecord(read.entry),
              credentialGeneration: 1,
              sessionExpired: false,
              ...(accountPolicyUnavailable && {
                policyUnavailable: true as const,
              }),
            };
          },
          readDeviceFile: async () =>
            custody
              ? null
              : {
                  version: 1,
                  organizationId: await harness.deviceOrganizationId(),
                },
          isBlocked: (url, configured) =>
            validateEgressBlocked
              ? validateEgressBlocked(url, configured)
              : Promise.resolve(false),
          send: globalThis.fetch,
          ...(custody && { custody }),
        },
        params.provisionalDeviceOrganizationId,
      );
      try {
        return await createCredentialValidateHandler({
          modelGateway: port,
        })(params, {
          caller: DESKTOP_IPC_CALLER,
          signal,
          requestId: 'gateway',
          metadata: {},
        });
      } catch (error) {
        if (error instanceof CanopyOperationError)
          throw new CanopyClientError(error.payload);
        throw error;
      }
    },
  });
  jest
    .spyOn(gatewayRoute, 'validateGatewayOnDaemon')
    .mockImplementation((input, signal) =>
      forwardGateway(input, signal, connectGateway),
    );
}

jest.setTimeout(30_000);

let gatewayCustody: InProcessGatewayCustody | null = null;
function custodyDescribe(name: string, cases: () => void): void {
  describe(name, () => {
    beforeEach(async () => {
      const held = await installInProcessGatewayCustody();
      gatewayCustody = held;
      harness.useCustody(held);
      const custody: GatewayValidationCustody = {
        served: true,
        authorize: (input) => held.custody.authorize(input),
        readDevice: () => held.custody.readDevice(),
        probe: (params, signal) => held.probe(params, signal),
      };
      validateCustody = custody;
    });
    afterEach(() => {
      validateCustody = null;
      harness.useCustody(null);
      gatewayCustody?.dispose();
      gatewayCustody = null;
    });
    cases();
  });
}

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const event = {
  sender: { isDestroyed: (): boolean => false, send: (): void => undefined },
} as unknown as IpcMainInvokeEvent;
jest.mock('../lib/github-pat-env', () => ({
  initializeGitHubPatEnvRuntime: jest.fn(),
  invalidateGitHubPatEnvCache: jest.fn(),
}));
const mockReports: unknown[] = [];
jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<typeof Instrumentation>(
    '@canopy/desktop-instrumentation/node',
  ),
  reportMainAppError: (...args: unknown[]): void => {
    mockReports.push(args);
  },
}));

const SECRET = 'gw_live_secret_0123456789';

let harness: ModelGatewayHarness;
let runtime: DesktopCredentialRuntime;
const ipcRejections: unknown[] = [];

function rejectionText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed: unknown = JSON.parse(message);
    const legacy: unknown =
      typeof parsed === 'object' && parsed !== null
        ? Reflect.get(parsed, 'legacy')
        : undefined;
    return typeof legacy === 'string' ? legacy : message;
  } catch {
    return message;
  }
}

async function validate(input: unknown): Promise<unknown> {
  const handler = handlers.get(IPC_CHANNELS.modelGatewayValidateCredential);
  if (!handler) throw new Error('Missing gateway validate handler');
  try {
    return { resolved: await handler(event, input) };
  } catch (error) {
    ipcRejections.push(error);
    return { rejected: rejectionText(error) };
  }
}

async function ipcSave(input: unknown): Promise<unknown> {
  const handler = handlers.get(IPC_CHANNELS.modelGatewaySaveCredential);
  if (!handler) throw new Error('Missing gateway save handler');
  try {
    return { resolved: await handler(event, input) };
  } catch (error) {
    return { rejected: rejectionText(error) };
  }
}

function describeCause(cause: unknown): string {
  return cause instanceof Error || cause instanceof DOMException
    ? `${cause.name}: ${cause.message}`
    : 'none';
}

function saveErrorPayload(error: unknown): unknown {
  const payload = CanopyErrorPayloadSchema.parse(error);
  if (
    payload.code !== undefined &&
    !MODEL_GATEWAY_CREDENTIAL_SAVE_ERROR_CODES.some(
      (code) => code === payload.code,
    )
  )
    throw new Error(`Not a gateway save code: ${payload.code}`);
  return payload;
}

function describeRun(run: ModelGatewayCredentialSaveRun): unknown {
  const outcome =
    run.outcome === null
      ? null
      : run.outcome.ok
        ? {
            result: ModelGatewayCredentialSaveResultSchema.parse(
              run.outcome.result,
            ),
          }
        : {
            error: saveErrorPayload(run.outcome.error),
            runtimeCause: describeCause(run.outcome.runtimeCause),
          };
  const legacy =
    'error' in run.legacy
      ? { rejected: describeCause(run.legacy.error) }
      : { resolved: run.legacy.value };
  return { outcome, legacy };
}

async function typedSave(
  input: { organizationId: unknown; baseUrl: unknown; apiKey: unknown },
  options: Parameters<typeof saveModelGatewayCredentialInOrder>[1] = {},
): Promise<{ run: unknown; modelRequests: number }> {
  const settings = await import('../ipc/settings');
  harness.resetRequests();
  const run = await settings.saveModelGatewayCredentialInOrder(
    input as Parameters<typeof saveModelGatewayCredentialInOrder>[0],
    options,
  );
  return { run: describeRun(run), modelRequests: harness.modelRequests() };
}

function savePayload(
  code: string,
  kind: string,
  message: string,
  retry: unknown = { kind: 'never' },
): unknown {
  return {
    kind,
    code: `core.integration.modelGatewayCredential.${code}`,
    message,
    retry,
  };
}

const OUTSIDE_POLICY = savePayload(
  'outsideAccountPolicy',
  'permission_denied',
  "The account's policy does not cover this credential.",
);
const ACCOUNT_CHANGED = savePayload(
  'accountChanged',
  'conflict',
  'The account or its gateway authorization changed during the save.',
  { kind: 'after_refresh', resource: 'core.integration.cloudAccount' },
);
const STORAGE_UNAVAILABLE = savePayload(
  'storageUnavailable',
  'unavailable',
  'Secure storage is unavailable for this credential.',
);
const CANCELLED = savePayload(
  'cancelled',
  'cancelled',
  'The gateway key save was cancelled.',
);
const STORAGE_REJECTION =
  'GatewayCredentialStorageUnavailableError: Secure storage unavailable';

beforeAll(async () => {
  harness = installModelGatewayHarness();
  installGatewaySession();
  jest.spyOn(ipcMain, 'removeHandler').mockImplementation(() => undefined);
  jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
    handlers.set(channel, handler as Handler);
  });
  const { registerSettingsHandlers } = await import('../ipc/settings');
  runtime = await openDesktopCredentialRuntime();
  registerSettingsHandlers(runtime.settings);
  const { registerLocalModelGatewayHandlers } =
    await import('../ipc/local-model-gateway');
  registerLocalModelGatewayHandlers();
});

afterAll(async () => {
  await runtime.close();
  await harness.restore();
});

beforeEach(() => {
  harness.answer('models');
  harness.answerAuthorize('allow');
  harness.resetRequests();
  runtime.validations.length = 0;
  runtime.rejections.length = 0;
  ipcRejections.length = 0;
  mockReports.length = 0;
});

custodyDescribe('gateway key validation', () => {
  it.each<GatewayTarget>(['organization', 'personal', 'device'])(
    'probes a %s gateway once per validate, and the verdict matches the legacy value',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      const before = await harness.readStored(organizationId);
      const rows: unknown[] = [];
      for (const answer of ['models', 401, 403, 429, 500, 'offline'] as const) {
        harness.answer(answer);
        harness.resetRequests();
        runtime.validations.length = 0;
        const legacy = await validate({
          organizationId,
          baseUrl: GATEWAY_URL,
          apiKey: SECRET,
        });
        rows.push({
          answer,
          legacy,
          typed: runtime.validations.map((record) => record.settled),
          modelRequests: harness.modelRequests(),
        });
      }
      const unreachable = {
        legacy: {
          resolved: { valid: false, error: 'Unable to reach the AI gateway.' },
        },
        typed: [{ result: { valid: false, errorKind: 'unreachable' } }],
        modelRequests: 1,
      };
      const unauthorized = {
        legacy: {
          resolved: {
            valid: false,
            error: 'The gateway rejected this API key.',
          },
        },
        typed: [{ result: { valid: false, errorKind: 'unauthorized' } }],
        modelRequests: 1,
      };
      expect(rows).toEqual([
        {
          answer: 'models',
          legacy: { resolved: { valid: true, error: null } },
          typed: [{ result: { valid: true } }],
          modelRequests: 1,
        },
        { answer: 401, ...unauthorized },
        { answer: 403, ...unauthorized },
        { answer: 429, ...unreachable },
        { answer: 500, ...unreachable },
        { answer: 'offline', ...unreachable },
      ]);
      expect(await harness.readStored(organizationId)).toEqual(before);
    },
  );

  it('probes a device gateway at a repeated-/v1 URL once, at the endpoint it resolves to, its device file gone (CAN-10708)', async () => {
    const organizationId = await harness.useTarget('device');
    harness.answer('models');
    harness.resetRequests();
    runtime.validations.length = 0;
    const legacy = await validate({
      organizationId,
      baseUrl: `${GATEWAY_URL}/v1/v1`,
      apiKey: SECRET,
    });
    expect({
      legacy,
      typed: runtime.validations.map((record) => record.settled),
      requests: harness.requests.map((request) => request.url),
    }).toEqual({
      legacy: { resolved: { valid: true, error: null } },
      typed: [{ result: { valid: true } }],
      requests: [`${GATEWAY_URL}/v1/models`],
    });
  });

  it('answers an invalid URL or a blank key as invalid without a request', async () => {
    const organizationId = await harness.useTarget('personal');
    const rows: unknown[] = [];
    for (const [baseUrl, apiKey] of [
      ['not a url', SECRET],
      ['http://gateway.example.test', SECRET],
      [`${GATEWAY_URL}?query=1`, SECRET],
      [GATEWAY_URL, ''],
      [GATEWAY_URL, '   '],
    ]) {
      runtime.validations.length = 0;
      rows.push({
        legacy: await validate({ organizationId, baseUrl, apiKey }),
        typed: runtime.validations.map((record) => record.settled),
      });
    }
    const invalidUrl = {
      legacy: {
        resolved: { valid: false, error: 'The gateway URL is invalid.' },
      },
      typed: [{ result: { valid: false, errorKind: 'invalid' } }],
    };
    const keyRequired = {
      legacy: { resolved: { valid: false, error: 'Enter a gateway API key.' } },
      typed: [{ result: { valid: false, errorKind: 'invalid' } }],
    };
    expect(rows).toEqual([
      invalidUrl,
      invalidUrl,
      invalidUrl,
      keyRequired,
      keyRequired,
    ]);
    expect(harness.modelRequests()).toBe(0);
  });
});

custodyDescribe('IBM Bob key validation', () => {
  it.each<GatewayTarget>(['personal', 'device'])(
    'lists a %s Bob gateway at /v1/model/info with only x-api-key, and never reads an edge refusal as a bad key',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      const rows: unknown[] = [];
      for (const answer of ['models', 401, 'edge'] as const) {
        harness.answerIbmBob(answer);
        harness.resetRequests();
        runtime.validations.length = 0;
        const legacy = await validate({
          organizationId,
          baseUrl: IBM_BOB_URL,
          apiKey: SECRET,
        });
        const sent = harness.requests.filter((request) =>
          request.url.startsWith('https://api.us-east.bob.ibm.com/'),
        );
        rows.push({
          answer,
          legacy,
          typed: runtime.validations.map((record) => record.settled),
          sent: sent.map((request) => ({
            url: request.url,
            method: request.method,
            authorization: request.headers.authorization ?? null,
            apiKey: request.headers['x-api-key'] ?? null,
            anthropicVersion: request.headers['anthropic-version'] ?? null,
          })),
        });
      }
      const request = {
        url: `https://api.us-east.bob.ibm.com${IBM_BOB_MODEL_INFO_PATH}`,
        method: 'GET',
        authorization: null,
        apiKey: SECRET,
        anthropicVersion: null,
      };
      expect(rows).toEqual([
        {
          answer: 'models',
          legacy: { resolved: { valid: true, error: null } },
          typed: [{ result: { valid: true } }],
          sent: [request],
        },
        {
          answer: 401,
          legacy: {
            resolved: {
              valid: false,
              error: 'The gateway rejected this API key.',
            },
          },
          typed: [{ result: { valid: false, errorKind: 'unauthorized' } }],
          sent: [request],
        },
        {
          answer: 'edge',
          legacy: {
            resolved: {
              valid: false,
              error: 'Unable to reach the AI gateway.',
            },
          },
          typed: [{ result: { valid: false, errorKind: 'unreachable' } }],
          sent: [request],
        },
      ]);
      harness.answerIbmBob('models');
    },
  );
});

custodyDescribe('self-hosted IBM Bob key save', () => {
  it.each<GatewayTarget>(['personal', 'device'])(
    'checks a %s key for a Bob gateway at its own URL at /v1/model/info with only x-api-key',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      harness.answerIbmBob('models');
      harness.resetRequests();
      const saved = await ipcSave({
        organizationId,
        baseUrl: SELF_HOSTED_BOB_URL,
        apiKey: SECRET,
        kind: 'ibm-bob',
      });
      const sent = harness.requests.filter((request) =>
        request.url.startsWith('https://bob.example.test/'),
      );
      expect({
        saved,
        sent: sent.map((request) => ({
          url: request.url,
          authorization: request.headers.authorization ?? null,
          apiKey: request.headers['x-api-key'] ?? null,
        })),
      }).toEqual({
        saved: { resolved: { valid: true, error: null } },
        sent: [
          {
            url: `${SELF_HOSTED_BOB_URL}/v1/model/info`,
            authorization: null,
            apiKey: SECRET,
          },
        ],
      });
    },
  );
});

custodyDescribe('self-hosted IBM Bob device gateway', () => {
  it('keeps the Bob kind beside the device config and connects the Bob way', async () => {
    await harness.useTarget('device');
    await harness.enableDeviceGatewaySettings();
    const invoke = (channel: string, ...args: unknown[]): unknown => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing ${channel} handler`);
      return handler(event, ...args);
    };
    const before = z
      .object({
        organizationId: z.string(),
        gateway: z.object({ revision: z.string() }),
      })
      .parse(await invoke(IPC_CHANNELS.localModelGatewayRead));
    const updated = await invoke(IPC_CHANNELS.localModelGatewayUpdate, {
      expectedOrganizationId: before.organizationId,
      expectedRevision: before.gateway.revision,
      baseUrl: SELF_HOSTED_BOB_URL,
      kind: 'ibm-bob',
    });
    const after = z
      .object({
        gateway: z.record(z.string(), z.unknown()),
        gatewayKind: z.unknown(),
      })
      .parse(await invoke(IPC_CHANNELS.localModelGatewayRead));
    harness.answerIbmBob('models');
    harness.resetRequests();
    const connected = z
      .object({ ok: z.literal(true), value: z.object({ status: z.string() }) })
      .parse(
        await invoke(IPC_CHANNELS.localModelGatewayConnect, {
          expectedOrganizationId: before.organizationId,
          baseUrl: SELF_HOSTED_BOB_URL,
          kind: 'ibm-bob',
          apiKey: SECRET,
        }),
      );
    expect({
      updated: z.object({ ok: z.boolean() }).parse(updated).ok,
      kind: after.gatewayKind,
      configHasKind: 'kind' in after.gateway,
      baseUrl: after.gateway.baseUrl,
      connected: connected.value.status,
      sent: harness.requests
        .filter((request) =>
          request.url.startsWith('https://bob.example.test/'),
        )
        .map((request) => request.url),
    }).toEqual({
      updated: true,
      kind: 'ibm-bob',
      configHasKind: false,
      baseUrl: SELF_HOSTED_BOB_URL,
      connected: 'connected',
      sent: [
        `${SELF_HOSTED_BOB_URL}/v1/model/info`,
        `${SELF_HOSTED_BOB_URL}/v1/model/info`,
      ],
    });
    const current = z
      .object({ gateway: z.object({ revision: z.string() }) })
      .parse(await invoke(IPC_CHANNELS.localModelGatewayRead));
    await invoke(IPC_CHANNELS.localModelGatewayUpdate, {
      expectedOrganizationId: before.organizationId,
      expectedRevision: current.gateway.revision,
      baseUrl: GATEWAY_URL,
    });
    const cleared = await gatewayCustody?.custody.readDevice();
    expect(cleared?.kind === 'ok' ? cleared.gatewayKind : 'unread').toBeNull();
  });
});

custodyDescribe('gateway authorization', () => {
  it('refuses a target outside the account policy before any request, with the legacy rejection', async () => {
    await harness.useTarget('organization');
    const rows: unknown[] = [];
    for (const [baseUrl, apiKey] of [
      [GATEWAY_URL, SECRET],
      ['not a url', ''],
    ]) {
      runtime.validations.length = 0;
      rows.push({
        legacy: await validate({
          organizationId: REFUSED_ORGANIZATION_ID,
          baseUrl,
          apiKey,
        }),
        typed: runtime.validations.map((record) => record.settled),
      });
    }
    const refused = {
      legacy: { rejected: 'Error: AI gateway authorization is unavailable' },
      typed: [
        {
          error: {
            kind: 'permission_denied',
            code: 'core.integration.credential.outsideAccountPolicy',
            message: "The account's policy does not cover this credential.",
            retry: { kind: 'never' },
          },
          runtimeCause: 'Error: AI gateway authorization is unavailable',
        },
      ],
    };
    expect(rows).toEqual([refused, refused]);
    expect(harness.modelRequests()).toBe(0);
  });

  it('refuses another organization gateway URL than the policy names', async () => {
    const organizationId = await harness.useTarget('organization');
    const legacy = await validate({
      organizationId,
      baseUrl: 'https://other-gateway.example.test',
      apiKey: SECRET,
    });
    expect(legacy).toEqual({
      rejected: 'Error: AI gateway authorization is unavailable',
    });
    expect(runtime.validations.map((record) => record.settled)).toEqual([
      {
        error: {
          kind: 'permission_denied',
          code: 'core.integration.credential.outsideAccountPolicy',
          message: "The account's policy does not cover this credential.",
          retry: { kind: 'never' },
        },
        runtimeCause: 'Error: AI gateway authorization is unavailable',
      },
    ]);
    expect(harness.requests).toEqual([]);
  });

  it('reports a secure-storage failure on the owner read as storageUnavailable', async () => {
    const organizationId = await harness.useTarget('personal');
    const restore = harness.failSecureStorageReads();
    let legacy: unknown;
    try {
      legacy = await validate({
        organizationId,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
      });
    } finally {
      restore();
    }
    expect(legacy).toEqual({
      rejected:
        'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
    });
    expect(runtime.validations.map((record) => record.settled)).toEqual([
      {
        error: {
          kind: 'unavailable',
          code: 'core.integration.credential.storageUnavailable',
          message: 'Secure storage is unavailable for this credential.',
          retry: { kind: 'never' },
        },
        runtimeCause:
          'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
      },
    ]);
    expect(harness.modelRequests()).toBe(0);
  });

  it('reports a device gateway read failure as storage unavailable', async () => {
    const organizationId = await harness.useTarget('device');
    const repair = await harness.breakDeviceStore();
    let legacy: unknown;
    try {
      legacy = await validate({
        organizationId,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
      });
    } finally {
      await repair();
    }
    expect(legacy).toEqual({
      rejected:
        'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
    });
    expect(runtime.validations.map((record) => record.settled)).toEqual([
      {
        error: {
          kind: 'unavailable',
          code: 'core.integration.credential.storageUnavailable',
          message: 'Secure storage is unavailable for this credential.',
          retry: { kind: 'never' },
        },
        runtimeCause:
          'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
      },
    ]);
    expect(harness.modelRequests()).toBe(0);
    expect(mockReports).toHaveLength(1);
    expect(
      secretPaths(
        [
          legacy,
          runtime.validations,
          runtime.rejections,
          ipcRejections,
          mockReports,
        ],
        SECRET,
      ),
    ).toEqual([]);
  });

  it('denies a caller without core.integration.write before the handler runs', async () => {
    const organizationId = await harness.useTarget('personal');
    const definition =
      CANOPY_INSTRUCTION_DEFINITIONS['core.integration.credential.validate'];
    expect(definition.requiredGrants).toEqual(['core.integration.write']);
    const denied = await runtime.dispatcher
      .instruction(
        'core.integration.credential.validate',
        {
          credentialKind: 'modelGateway.apiKey',
          organizationId,
          baseUrl: GATEWAY_URL,
          secret: SECRET,
        },
        {
          caller: { ...DESKTOP_IPC_CALLER, grants: ['core.integration.read'] },
        },
      )
      .then(
        () => null,
        (error: unknown) =>
          error instanceof CanopyOperationError ? error.payload.kind : error,
      );
    expect(denied).toBe('permission_denied');
    expect(harness.requests).toEqual([]);
  });
});

custodyDescribe('gateway cancellation', () => {
  it.each([
    ['its authorization', 0],
    ['the models request', 1],
  ] as const)(
    'abandons the probe when the call is cancelled during %s',
    async (stage, modelRequests) => {
      const organizationId = await harness.useTarget('personal');
      const { desktopCoreIntegrationHost } =
        await import('../canopy-runtime/core-integration-adapter');
      const port = desktopCoreIntegrationHost.modelGateway;
      if (!port) throw new Error('Missing gateway port');
      const controller = new AbortController();
      const probeGateway = port.validate.bind(port);
      const probing: ReturnType<typeof port.validate>[] = [];
      const probe = jest
        .spyOn(port, 'validate')
        .mockImplementation((input, options) => {
          const started = probeGateway(input, options);
          probing.push(started);
          return started;
        });
      const readAccount = accountStore.readCanopyCloudAccountWithStatus;
      const authorize = jest
        .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
        .mockImplementation((...args) => {
          const pending = readAccount(...args);
          if (modelRequests === 0) controller.abort();
          return pending;
        });
      let requestSignal: AbortSignal | null | undefined;
      if (modelRequests === 1) {
        const answer = jest.mocked(fetch).getMockImplementation();
        if (!answer) throw new Error('Missing gateway fetch');
        jest.mocked(fetch).mockImplementationOnce((input, init) => {
          void answer(input, init);
          requestSignal = init?.signal;
          const pending = new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
          controller.abort();
          return pending;
        });
      }
      try {
        const kind = await runtime.dispatcher
          .instruction(
            'core.integration.credential.validate',
            {
              credentialKind: 'modelGateway.apiKey',
              organizationId,
              baseUrl: GATEWAY_URL,
              secret: SECRET,
            },
            {
              caller: {
                ...DESKTOP_IPC_CALLER,
                grants: ['core.integration.write'],
              },
              signal: controller.signal,
            },
          )
          .then(
            () => null,
            (error: unknown) =>
              error instanceof CanopyOperationError
                ? error.payload.kind
                : error,
          );
        const requestAborted = requestSignal?.aborted;
        const probed = await probing[0]?.then(
          () => 'answered',
          () => 'abandoned',
        );
        expect({
          kind,
          authorizations: authorize.mock.calls.length,
          probed,
          modelRequests: harness.modelRequests(),
          requestAborted,
        }).toEqual({
          kind: 'cancelled',
          authorizations: 1,
          probed: 'abandoned',
          modelRequests,
          requestAborted: modelRequests === 1 ? true : undefined,
        });
      } finally {
        authorize.mockRestore();
        probe.mockRestore();
      }
    },
  );
});

custodyDescribe('a host without the gateway port', () => {
  it('answers capability_unavailable without probing', async () => {
    const { desktopCoreIntegrationHost } =
      await import('../canopy-runtime/core-integration-adapter');
    const { createCoreIntegrationInstructionHandlers } =
      await import('@canopy/core-runtime/node/github');
    const withoutGateway = {
      ...desktopCoreIntegrationHost,
      modelGateway: undefined,
    };
    const validate =
      createCoreIntegrationInstructionHandlers(withoutGateway)[
        'core.integration.credential.validate'
      ];
    const organizationId = await harness.useTarget('personal');
    const refused = await Promise.resolve()
      .then(() =>
        validate(
          {
            credentialKind: 'modelGateway.apiKey',
            organizationId,
            baseUrl: GATEWAY_URL,
            secret: SECRET,
          },
          {
            requestId: 'request-1',
            caller: {
              ...DESKTOP_IPC_CALLER,
              grants: ['core.integration.write'],
            },
            metadata: {},
            signal: new AbortController().signal,
          },
        ),
      )
      .then(
        () => null,
        (error: unknown) =>
          error instanceof CanopyOperationError ? error.payload : error,
      );
    expect(refused).toEqual({
      kind: 'capability_unavailable',
      message: 'This host validates no AI gateway credential.',
      retry: { kind: 'never' },
    });
    expect(harness.requests).toEqual([]);
  });
});

custodyDescribe('gateway input outside the params', () => {
  it('fails closed without dispatching or probing malformed and oversized candidates', async () => {
    const organizationId = await harness.useTarget('personal');
    const candidate = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
    for (const input of [
      undefined,
      { ...candidate, organizationId: '' },
      { ...candidate, organizationId: 'x'.repeat(513) },
      { ...candidate, baseUrl: GATEWAY_URL + '/'.repeat(2048) },
      { ...candidate, apiKey: 7 },
      { ...candidate, apiKey: 'k'.repeat(16385) },
    ]) {
      expect(await validate(input)).toEqual({
        resolved: { valid: false, error: 'Unable to reach the AI gateway.' },
      });
    }
    expect(harness.modelRequests()).toBe(0);
    expect(runtime.validations).toEqual([]);
  });

  it('does not retry in main or expose transport text on a lost or malformed gateway reply', async () => {
    const organizationId = await harness.useTarget('personal');
    const send = jest.fn().mockRejectedValue(new Error(SECRET));
    connectGateway
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ revision: 2, validate: send })
      .mockResolvedValueOnce({
        revision: GATEWAY_VALIDATE_REVISION,
        validate: send,
      })
      .mockResolvedValueOnce({
        revision: GATEWAY_VALIDATE_REVISION,
        validate: () => Promise.resolve({ valid: true, displayName: SECRET }),
      });
    for (let index = 0; index < 4; index++) {
      expect(
        await validate({
          organizationId,
          baseUrl: GATEWAY_URL,
          apiKey: SECRET,
        }),
      ).toEqual({
        resolved: { valid: false, error: 'Unable to reach the AI gateway.' },
      });
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(harness.modelRequests()).toBe(0);
    expect(
      secretPaths(
        [runtime.validations, runtime.rejections, ipcRejections, mockReports],
        SECRET,
      ),
    ).toEqual([]);
  });
});

custodyDescribe('gateway secret redaction', () => {
  it('sends the key only to the gateway, and never returns, records or reports it', async () => {
    const outputs: unknown[] = [];
    for (const target of ['organization', 'personal', 'device'] as const) {
      const organizationId = await harness.useTarget(target);
      for (const answer of ['models', 401, 500] as const) {
        harness.answer(answer);
        outputs.push(
          await validate({
            organizationId,
            baseUrl: GATEWAY_URL,
            apiKey: SECRET,
          }),
        );
      }
    }
    outputs.push(
      await validate({
        organizationId: REFUSED_ORGANIZATION_ID,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
      }),
    );
    const personal = await harness.useTarget('personal');
    const restore = harness.failSecureStorageReads();
    try {
      outputs.push(
        await validate({
          organizationId: personal,
          baseUrl: GATEWAY_URL,
          apiKey: SECRET,
        }),
      );
    } finally {
      restore();
    }
    expect(runtime.validations).toHaveLength(11);
    expect(runtime.rejections).toHaveLength(2);
    expect(ipcRejections).toHaveLength(2);
    expect(mockReports.length).toBeGreaterThan(0);
    for (const evidence of [
      outputs,
      runtime.validations,
      runtime.rejections,
      ipcRejections,
      mockReports,
    ])
      expect(secretPaths(evidence, SECRET)).toEqual([]);
    const carriers = harness.requests.filter(
      (request) => secretPaths(request, SECRET).length > 0,
    );
    expect(carriers).toHaveLength(9);
    for (const request of carriers) {
      expect(request.url).toBe(`${GATEWAY_URL}/v1/models`);
      expect(request.body).toBeNull();
      expect(
        Object.entries(request.headers)
          .filter(([, value]) => value.includes(SECRET))
          .map(([name]) => name)
          .sort(),
      ).toEqual(['authorization', 'x-api-key']);
    }
  });
});

const AUTHORIZATION_REJECTION =
  'Error: AI gateway authorization is unavailable';
const SAVED = { resolved: { valid: true, error: null } };

function savedRun(organizationId: string): unknown {
  return {
    outcome: {
      result: { organizationId, action: 'saved', validation: { valid: true } },
    },
    legacy: SAVED,
  };
}

function notSavedRun(
  organizationId: string,
  errorKind: string,
  error: string,
): unknown {
  return {
    outcome: {
      result: {
        organizationId,
        action: 'notSaved',
        validation: { valid: false, errorKind },
      },
    },
    legacy: { resolved: { valid: false, error } },
  };
}

function failedRun(error: unknown, cause: string): unknown {
  return {
    outcome: { error, runtimeCause: cause },
    legacy: { rejected: cause },
  };
}

type StoredKey = { apiKey: string; baseUrlAtSave: string } | null;

const STORED_KEY = { apiKey: SECRET, baseUrlAtSave: GATEWAY_URL };
const OLD_KEY = { apiKey: 'gw_old_key', baseUrlAtSave: GATEWAY_URL };

function outsidePolicy(key: StoredKey): unknown {
  return {
    typed: failedRun(OUTSIDE_POLICY, AUTHORIZATION_REJECTION),
    typedRequests: 0,
    typedWrites: 0,
    typedKey: key,
    ipc: { rejected: AUTHORIZATION_REJECTION },
    ipcRequests: 0,
    ipcWrites: 0,
    ipcKey: key,
  };
}

async function setStored(
  organizationId: string,
  record: StoredKey,
): Promise<void> {
  const custody = gatewayCustody?.custody;
  if (!custody) throw new Error('No gateway custody is attached');
  expect(['cleared', 'nothing-to-clear']).toContain(
    (await custody.clear({ organizationId })).kind,
  );
  if (record)
    expect(await custody.save({ organizationId, ...record })).toEqual({
      kind: 'saved',
    });
  expect(await harness.readStored(organizationId)).toEqual(record);
}

interface SaveSetup {
  readonly start: StoredKey;
  readonly arrange?: () => void | Promise<void>;
  readonly settle?: () => void | Promise<void>;
}

async function saveHalf(
  organizationId: string,
  { start, arrange, settle }: SaveSetup,
  save: () => Promise<unknown>,
): Promise<{
  settled: unknown;
  requests: number;
  writes: number;
  key: unknown;
}> {
  await setStored(organizationId, start);
  await arrange?.();
  harness.resetRequests();
  const ran = await save()
    .then((settled) => ({
      settled,
      requests: harness.modelRequests(),
      writes: harness.storeWrites(),
    }))
    .finally(() => settle?.());
  return { ...ran, key: await harness.readStored(organizationId) };
}

async function saveBothWays(
  organizationId: string,
  input: { organizationId: unknown; baseUrl: unknown; apiKey: unknown },
  setup: SaveSetup,
): Promise<unknown> {
  const typed = await saveHalf(organizationId, setup, async () => {
    const { run } = await typedSave(input);
    return run;
  });
  const ipc = await saveHalf(organizationId, setup, () => ipcSave(input));
  return {
    typed: typed.settled,
    typedRequests: typed.requests,
    typedWrites: typed.writes,
    typedKey: typed.key,
    ipc: ipc.settled,
    ipcRequests: ipc.requests,
    ipcWrites: ipc.writes,
    ipcKey: ipc.key,
  };
}

custodyDescribe('gateway key save', () => {
  it.each<GatewayTarget>(['organization', 'personal', 'device'])(
    'saves, leaves or clears a %s key with one probe at most, each typed outcome beside its legacy value',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      if (target === 'device') await harness.enableDeviceGatewaySettings();
      const input = (
        apiKey: string,
        baseUrl = GATEWAY_URL,
      ): { organizationId: string; baseUrl: string; apiKey: string } => ({
        organizationId,
        baseUrl,
        apiKey,
      });
      const rows: Record<string, unknown> = {};
      const empty = { start: null };
      const old = { start: OLD_KEY };
      harness.answer('models');
      rows.valid = await saveBothWays(organizationId, input(SECRET), empty);
      rows.replaced = await saveBothWays(organizationId, input(SECRET), old);
      harness.answer(401);
      rows.rejected = await saveBothWays(
        organizationId,
        input('gw_rejected'),
        old,
      );
      harness.answer(500);
      rows.unreachable = await saveBothWays(
        organizationId,
        input('gw_unreachable'),
        old,
      );
      harness.answer('models');
      rows.invalidUrl = await saveBothWays(
        organizationId,
        input('gw_any', 'http://gateway.example.test'),
        old,
      );
      rows.emptyUrl = await saveBothWays(
        organizationId,
        input('gw_any', ''),
        old,
      );
      rows.blank = await saveBothWays(organizationId, input('   '), old);

      const saved = (): unknown => ({
        typed: savedRun(organizationId),
        typedRequests: 1,
        typedWrites: 1,
        typedKey: STORED_KEY,
        ipc: SAVED,
        ipcRequests: 1,
        ipcWrites: 1,
        ipcKey: STORED_KEY,
      });
      const notSaved = (
        errorKind: string,
        error: string,
        requests: number,
      ): unknown => ({
        typed: notSavedRun(organizationId, errorKind, error),
        typedRequests: requests,
        typedWrites: 0,
        typedKey: OLD_KEY,
        ipc: { resolved: { valid: false, error } },
        ipcRequests: requests,
        ipcWrites: 0,
        ipcKey: OLD_KEY,
      });
      expect(rows).toEqual({
        valid: saved(),
        replaced: saved(),
        rejected: notSaved(
          'unauthorized',
          'The gateway rejected this API key.',
          1,
        ),
        unreachable: notSaved(
          'unreachable',
          'Unable to reach the AI gateway.',
          1,
        ),
        invalidUrl:
          target === 'organization'
            ? outsidePolicy(OLD_KEY)
            : notSaved('invalid', 'The gateway URL is invalid.', 0),
        emptyUrl:
          target === 'organization'
            ? outsidePolicy(OLD_KEY)
            : notSaved('invalid', 'The gateway URL is invalid.', 0),
        blank: {
          typed: {
            outcome: { result: { organizationId, action: 'cleared' } },
            legacy: { resolved: { valid: false, error: null } },
          },
          typedRequests: 0,
          typedWrites: 1,
          typedKey: null,
          ipc: { resolved: { valid: false, error: null } },
          ipcRequests: 0,
          ipcWrites: 1,
          ipcKey: null,
        },
      });
    },
  );

  it('checks the account policy before any probe, for any key or URL', async () => {
    const organizationId = await harness.useTarget('organization');
    const rows: unknown[] = [];
    for (const input of [
      {
        organizationId: REFUSED_ORGANIZATION_ID,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
      },
      {
        organizationId: REFUSED_ORGANIZATION_ID,
        baseUrl: 'not a url',
        apiKey: '',
      },
      {
        organizationId,
        baseUrl: 'https://other-gateway.example.test',
        apiKey: SECRET,
      },
    ])
      rows.push(await saveBothWays(organizationId, input, { start: OLD_KEY }));
    const refused = outsidePolicy(OLD_KEY);
    expect(rows).toEqual([refused, refused, refused]);
    expect(harness.requests).toEqual([]);
  });

  it('refuses a save the policy stops covering during its probe, leaving the key', async () => {
    const rows: Record<string, unknown> = {};
    const personal = await harness.useTarget('personal');
    rows.personal = await saveBothWays(
      personal,
      {
        organizationId: personal,
        baseUrl: GATEWAY_URL,
        apiKey: 'gw_replacement',
      },
      {
        start: OLD_KEY,
        arrange: () => {
          harness.duringNextModelRequest(async () => {
            await harness.useTarget('organization');
          });
        },
        settle: async () => {
          await harness.useTarget('personal');
        },
      },
    );
    const device = await harness.useTarget('device');
    await harness.enableDeviceGatewaySettings();
    rows.device = await saveBothWays(
      device,
      {
        organizationId: device,
        baseUrl: GATEWAY_URL,
        apiKey: 'gw_replacement',
      },
      {
        start: OLD_KEY,
        arrange: () => {
          harness.duringNextModelRequest(async () => {
            await harness.useTarget('personal');
          });
        },
        settle: async () => {
          await harness.useTarget('device');
        },
      },
    );
    const refused = (payload: unknown, rejection: string): unknown => ({
      typed: failedRun(payload, rejection),
      typedRequests: 1,
      typedWrites: 0,
      typedKey: OLD_KEY,
      ipc: { rejected: rejection },
      ipcRequests: 1,
      ipcWrites: 0,
      ipcKey: OLD_KEY,
    });
    expect(rows).toEqual({
      personal: refused(OUTSIDE_POLICY, AUTHORIZATION_REJECTION),
      device: refused(ACCOUNT_CHANGED, 'Error: Gateway account changed'),
    });
  });
});

custodyDescribe('gateway key save account fences', () => {
  it('refuses a save for another account than the caller expected, before any probe', async () => {
    const organizationId = await harness.useTarget('personal');
    const typed = await typedSave(
      { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET },
      { expectedAccountId: 'account-expected' },
    );
    expect(typed).toEqual({
      run: failedRun(ACCOUNT_CHANGED, 'Error: Gateway account changed'),
      modelRequests: 0,
    });
  });
});

custodyDescribe('gateway key save cancellation', () => {
  it('reports a save cancelled before it starts as cancelled, leaving the key, and stores a save aborted after it was sent', async () => {
    const organizationId = await harness.useTarget('personal');
    const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: 'gw_next' };
    const before = new AbortController();
    before.abort();
    await setStored(organizationId, OLD_KEY);
    const rows: Record<string, unknown> = {
      before: await typedSave(input, { signal: before.signal }),
      beforeWrites: harness.storeWrites(),
      beforeKey: await harness.readStored(organizationId),
    };
    const during = new AbortController();
    harness.duringNextModelRequest(() => {
      during.abort();
    });
    await setStored(organizationId, OLD_KEY);
    rows.during = await typedSave(input, { signal: during.signal });
    rows.duringWrites = harness.storeWrites();
    rows.duringKey = await harness.readStored(organizationId);
    const aborted = 'AbortError: This operation was aborted';
    expect(rows).toEqual({
      before: { run: failedRun(CANCELLED, aborted), modelRequests: 0 },
      beforeWrites: 0,
      beforeKey: OLD_KEY,
      during: { run: savedRun(organizationId), modelRequests: 1 },
      duringWrites: 1,
      duringKey: { apiKey: 'gw_next', baseUrlAtSave: GATEWAY_URL },
    });
  });
});

custodyDescribe('gateway key save storage', () => {
  it('reports storageUnavailable on the owner read, with the legacy value carrying its failure record', async () => {
    const organizationId = await harness.useTarget('personal');
    const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: 'gw_next' };
    let restore = (): void => undefined;
    const row = await saveBothWays(organizationId, input, {
      start: OLD_KEY,
      arrange: () => {
        restore = harness.failSecureStorageReads();
      },
      settle: () => {
        restore();
      },
    });
    expect(row).toEqual({
      typed: failedRun(STORAGE_UNAVAILABLE, STORAGE_REJECTION),
      typedRequests: 0,
      typedWrites: 0,
      typedKey: OLD_KEY,
      ipcRequests: 0,
      ipcWrites: 0,
      ipcKey: OLD_KEY,
      ipc: {
        resolved: {
          valid: false,
          error: 'Secure storage unavailable',
          secureStorageFailure: {
            version: 1,
            code: 'SECURE_STORAGE_READ_UNAVAILABLE',
            operation: 'read',
            state: 'locked',
            backend: null,
            retryable: true,
          },
        },
      },
    });
  });

  it('still reports saved or cleared when restarting gateway sessions fails after the write', async () => {
    const organizationId = await harness.useTarget('personal');
    const invalidation = await harness.failSessionInvalidation();
    const rows: Record<string, unknown> = {};
    try {
      rows.saved = await saveBothWays(
        organizationId,
        { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET },
        { start: OLD_KEY },
      );
      rows.cleared = await saveBothWays(
        organizationId,
        { organizationId, baseUrl: GATEWAY_URL, apiKey: '' },
        { start: OLD_KEY },
      );
      rows.invalidations = invalidation.calls();
    } finally {
      invalidation.restore();
    }
    expect(rows).toEqual({
      saved: {
        typed: savedRun(organizationId),
        typedRequests: 1,
        typedWrites: 1,
        typedKey: STORED_KEY,
        ipc: SAVED,
        ipcRequests: 1,
        ipcWrites: 1,
        ipcKey: STORED_KEY,
      },
      cleared: {
        typed: {
          outcome: { result: { organizationId, action: 'cleared' } },
          legacy: { resolved: { valid: false, error: null } },
        },
        typedRequests: 0,
        typedWrites: 1,
        typedKey: null,
        ipc: { resolved: { valid: false, error: null } },
        ipcRequests: 0,
        ipcWrites: 1,
        ipcKey: null,
      },
      invalidations: 4,
    });
  });
});

custodyDescribe('gateway key save input outside the params', () => {
  it('keeps the legacy path untyped, with its probe and its raw errors', async () => {
    const OVER_CAP_KEY = 'k'.repeat(16385);
    const organizationId = await harness.useTarget('personal');
    const rows: unknown[] = [];
    for (const input of [
      { organizationId: '', baseUrl: GATEWAY_URL, apiKey: SECRET },
      { organizationId: 'x'.repeat(513), baseUrl: GATEWAY_URL, apiKey: SECRET },
      {
        organizationId,
        baseUrl: `${GATEWAY_URL}/${'p'.repeat(2048)}`,
        apiKey: SECRET,
      },
      { organizationId, baseUrl: GATEWAY_URL, apiKey: 7 },
      { organizationId, baseUrl: GATEWAY_URL, apiKey: OVER_CAP_KEY },
      { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET, extra: true },
    ])
      rows.push(await saveBothWays(organizationId, input, { start: OLD_KEY }));
    const untyped = (
      legacy: unknown,
      requests: number,
      writes = 0,
      key: StoredKey = OLD_KEY,
    ): unknown => ({
      typed: { outcome: null, legacy },
      typedRequests: requests,
      typedWrites: writes,
      typedKey: key,
      ipc: legacy,
      ipcRequests: requests,
      ipcWrites: writes,
      ipcKey: key,
    });
    expect(rows).toEqual([
      untyped({ rejected: AUTHORIZATION_REJECTION }, 0),
      untyped({ rejected: AUTHORIZATION_REJECTION }, 0),
      untyped(
        { resolved: { valid: false, error: 'The gateway URL is invalid.' } },
        0,
      ),
      untyped(
        { rejected: 'TypeError: input.apiKey.trim is not a function' },
        0,
      ),
      untyped(SAVED, 1, 1, {
        apiKey: OVER_CAP_KEY,
        baseUrlAtSave: GATEWAY_URL,
      }),
      untyped(SAVED, 1, 1, { apiKey: SECRET, baseUrlAtSave: GATEWAY_URL }),
    ]);
  });
});

type ConnectOutcome =
  | { value: unknown }
  | { error: { code: string; status?: number; serverCode?: string } | string };

async function settleConnect(
  run: () => Promise<unknown>,
): Promise<ConnectOutcome> {
  return run().then(
    (value) => ({ value }),
    (error: unknown) => ({
      error:
        error instanceof SettingsOperationError
          ? error.toPayload()
          : describeCause(error),
    }),
  );
}

const CONNECTED = {
  value: {
    status: 'connected',
    baseUrl: GATEWAY_URL,
    models: [{ id: 'model-a', label: 'model-a', anthropic: false }],
  },
};

custodyDescribe('gateway connect saves', () => {
  async function hostedConnect(
    organizationId: string,
    apiKey: string | undefined,
    session = harness.hostedSession(),
  ): Promise<ConnectOutcome> {
    const { connectDesktopGateway } =
      await import('../services/ai-gateway-settings');
    return settleConnect(() =>
      connectDesktopGateway(
        session,
        'organization.settings.ai-gateway.connect',
        {
          organizationId,
          baseUrl: GATEWAY_URL,
          ...(apiKey === undefined ? {} : { apiKey }),
        },
      ),
    );
  }

  async function deviceConnect(
    organizationId: string,
    apiKey: string | undefined,
    signal?: AbortSignal,
  ): Promise<ConnectOutcome> {
    const { connectDeviceGateway } =
      await import('../services/ai-gateway-settings');
    return settleConnect(() =>
      connectDeviceGateway(
        {
          expectedOrganizationId: organizationId,
          baseUrl: GATEWAY_URL,
          ...(apiKey === undefined ? {} : { apiKey }),
        },
        signal,
      ),
    );
  }

  let connectSaves: jest.SpyInstance<boolean, [ModelGatewayCredentialSaveRun]>;
  beforeAll(async () => {
    const outcomes =
      await import('../lib/model-gateway-credential-save-outcome');
    connectSaves = jest.spyOn(outcomes, 'modelGatewayCredentialConnectSaved');
  });
  afterAll(() => {
    connectSaves.mockRestore();
  });

  async function counted(
    organizationId: string,
    connect: () => Promise<ConnectOutcome>,
  ): Promise<unknown> {
    harness.resetRequests();
    connectSaves.mockClear();
    const result = await connect();
    return {
      result,
      saves: connectSaves.mock.calls.map(([run]) => describeRun(run)),
      modelRequests: harness.modelRequests(),
      authorizeRequests: harness.authorizeRequests(),
      writes: harness.storeWrites(),
      key: await harness.readStored(organizationId),
    };
  }

  it("maps the typed save failures main still sees: the policy, an account switch, and a caller's own refusal", async () => {
    const rows: Record<string, unknown> = {};
    const admin = { role: 'ADMIN' } as const;
    const organizationId = await harness.useTarget('organization', admin);
    await typedSave({ organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET });
    harness.grantHostedRole(REFUSED_ORGANIZATION_ID, { role: 'ADMIN' });
    rows.policy = await counted(organizationId, () =>
      hostedConnect(REFUSED_ORGANIZATION_ID, 'gw_next'),
    );
    rows.cancelled = await counted(organizationId, () =>
      hostedConnect(
        organizationId,
        'gw_next',
        harness.hostedSession({
          onAuthorize: async (call) => {
            if (call === 2)
              await harness.useTarget('organization', {
                accountId: 'account-other',
              });
          },
        }),
      ),
    );
    await harness.useTarget('organization', admin);
    rows.switchedOnSave = await counted(organizationId, () =>
      hostedConnect(
        organizationId,
        'gw_next',
        harness.hostedSession({
          onAuthorized: async (call) => {
            if (call !== 3) return;
            await harness.useTarget('organization', {
              accountId: 'account-other',
            });
            throw new SettingsOperationError({ code: 'uncertain' });
          },
        }),
      ),
    );
    await harness.useTarget('organization', admin);
    rows.beforeSave = await counted(organizationId, () =>
      hostedConnect(
        organizationId,
        'gw_next',
        harness.hostedSession({
          onAuthorize: (call) => {
            if (call === 3) harness.answerAuthorize(403);
          },
        }),
      ),
    );
    harness.answerAuthorize('allow');
    const key = { apiKey: SECRET, baseUrlAtSave: GATEWAY_URL };
    const failed = {
      error: { code: 'failed', serverCode: 'secure_storage_failed' },
    };
    expect(rows).toEqual({
      policy: {
        result: failed,
        saves: [failedRun(OUTSIDE_POLICY, AUTHORIZATION_REJECTION)],
        modelRequests: 1,
        authorizeRequests: 2,
        writes: 0,
        key,
      },
      cancelled: {
        result: failed,
        saves: [failedRun(CANCELLED, 'AbortError: This operation was aborted')],
        modelRequests: 1,
        authorizeRequests: 2,
        writes: 0,
        key,
      },
      switchedOnSave: {
        result: { error: { code: 'uncertain' } },
        saves: [failedRun(CANCELLED, 'SettingsOperationError: uncertain')],
        modelRequests: 1,
        authorizeRequests: 3,
        writes: 0,
        key,
      },
      beforeSave: {
        result: { error: { code: 'forbidden', status: 403 } },
        saves: [
          failedRun(
            {
              kind: 'internal',
              message: 'The gateway key save failed.',
              retry: { kind: 'never' },
            },
            'SettingsOperationError: forbidden',
          ),
        ],
        modelRequests: 1,
        authorizeRequests: 3,
        writes: 0,
        key,
      },
    });
  });

  it("keeps today's probe counts, and a key the save refuses connects as unreachable", async () => {
    const rows: Record<string, unknown> = {};
    const organizationId = await harness.useTarget('organization', {
      role: 'ADMIN',
    });
    await typedSave({ organizationId, baseUrl: GATEWAY_URL, apiKey: '' });
    rows.hostedNew = await counted(organizationId, () =>
      hostedConnect(organizationId, SECRET),
    );
    rows.hostedOrder = harness.requests.map((request) => request.url);
    harness.answer(401);
    rows.hostedInvalid = await counted(organizationId, () =>
      hostedConnect(organizationId, 'gw_rejected'),
    );
    harness.answer('models');
    harness.answerNext('models', 401);
    rows.hostedNotSaved = await counted(organizationId, () =>
      hostedConnect(organizationId, 'gw_rejected_on_save'),
    );
    rows.hostedReconnect = await counted(organizationId, () =>
      hostedConnect(organizationId, undefined),
    );
    harness.answerAuthorize(403);
    rows.hostedRefused = await counted(organizationId, () =>
      hostedConnect(organizationId, SECRET),
    );
    harness.answerAuthorize('allow');
    await harness.useTarget('organization');
    rows.hostedMember = await counted(organizationId, () =>
      hostedConnect(organizationId, SECRET),
    );
    await harness.useTarget('organization', {
      role: 'OWNER',
      entitled: false,
    });
    rows.hostedUnentitled = await counted(organizationId, () =>
      hostedConnect(organizationId, SECRET),
    );

    const device = await harness.useTarget('device');
    await harness.enableDeviceGatewaySettings();
    await typedSave({
      organizationId: device,
      baseUrl: GATEWAY_URL,
      apiKey: '',
    });
    rows.deviceNew = await counted(device, () => deviceConnect(device, SECRET));
    harness.answer(401);
    rows.deviceInvalid = await counted(device, () =>
      deviceConnect(device, 'gw_rejected'),
    );
    harness.answer('models');
    harness.answerNext('models', 401);
    rows.deviceNotSaved = await counted(device, () =>
      deviceConnect(device, 'gw_rejected_on_save'),
    );
    rows.deviceReconnect = await counted(device, () =>
      deviceConnect(device, undefined),
    );
    await harness.useTarget('personal');
    rows.deviceRefused = await counted(device, () =>
      deviceConnect(device, SECRET),
    );

    const key = { apiKey: SECRET, baseUrlAtSave: GATEWAY_URL };
    const rejectedOnSave = (target: string): unknown =>
      notSavedRun(target, 'unauthorized', 'The gateway rejected this API key.');
    expect(rows).toEqual({
      hostedNew: {
        result: CONNECTED,
        saves: [savedRun(organizationId)],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 1,
        key,
      },
      hostedOrder: [
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
        `${GATEWAY_URL}/v1/models`,
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
        `${GATEWAY_URL}/v1/models`,
      ],
      hostedInvalid: {
        result: { value: { status: 'unauthorized' } },
        saves: [],
        modelRequests: 1,
        authorizeRequests: 1,
        writes: 0,
        key,
      },
      hostedNotSaved: {
        result: { value: { status: 'unreachable' } },
        saves: [rejectedOnSave(organizationId)],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key,
      },
      hostedReconnect: {
        result: CONNECTED,
        saves: [],
        modelRequests: 1,
        authorizeRequests: 2,
        writes: 0,
        key,
      },
      hostedRefused: {
        result: { error: { code: 'forbidden', status: 403 } },
        saves: [],
        modelRequests: 0,
        authorizeRequests: 1,
        writes: 0,
        key,
      },
      hostedMember: {
        result: { error: { code: 'forbidden', status: 403 } },
        saves: [],
        modelRequests: 0,
        authorizeRequests: 1,
        writes: 0,
        key,
      },
      hostedUnentitled: {
        result: { error: { code: 'forbidden', status: 403 } },
        saves: [],
        modelRequests: 0,
        authorizeRequests: 1,
        writes: 0,
        key,
      },
      deviceNew: {
        result: CONNECTED,
        saves: [savedRun(device)],
        modelRequests: 2,
        authorizeRequests: 0,
        writes: 1,
        key,
      },
      deviceInvalid: {
        result: { value: { status: 'unauthorized' } },
        saves: [],
        modelRequests: 1,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
      deviceNotSaved: {
        result: { value: { status: 'unreachable' } },
        saves: [rejectedOnSave(device)],
        modelRequests: 2,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
      deviceReconnect: {
        result: CONNECTED,
        saves: [],
        modelRequests: 1,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
      deviceRefused: {
        result: {
          error: { code: 'failed', status: 409, serverCode: 'stale_scope' },
        },
        saves: [],
        modelRequests: 0,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
    });
  });
});

custodyDescribe('gateway key save secret redaction', () => {
  it('never returns, records or reports the key from a save or a connect', async () => {
    const outputs: unknown[] = [];
    const sent: RecordedRequest[] = [];
    const settings = await import('../ipc/settings');
    const handler = handlers.get(IPC_CHANNELS.modelGatewaySaveCredential);
    if (!handler) throw new Error('Missing gateway save handler');
    const saveRecorded = async (organizationId: string): Promise<unknown> => {
      const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
      harness.resetRequests();
      const run = await settings.saveModelGatewayCredentialInOrder(input);
      const typed = describeRun(run);
      outputs.push(run, typed);
      const typedRequests = harness.requests.length;
      sent.push(...harness.requests);
      harness.resetRequests();
      const ipc = await Promise.resolve(handler(event, input)).then(
        (resolved) => ({ resolved }),
        (rejected: unknown) => ({ rejected }),
      );
      outputs.push(ipc);
      const ipcRequests = harness.requests.length;
      sent.push(...harness.requests);
      harness.resetRequests();
      return {
        typed,
        typedRequests,
        ipc:
          'rejected' in ipc ? { rejected: rejectionText(ipc.rejected) } : ipc,
        ipcRequests,
      };
    };
    for (const target of ['organization', 'personal', 'device'] as const) {
      const organizationId = await harness.useTarget(target);
      for (const answer of ['models', 401, 500] as const) {
        harness.answer(answer);
        await saveRecorded(organizationId);
      }
    }
    harness.answer('models');
    await saveRecorded(REFUSED_ORGANIZATION_ID);
    const personal = await harness.useTarget('personal');
    const custody = gatewayCustody;
    if (!custody) throw new Error('No in-process custody');
    custody.failVaultWrites(true);
    let failed: unknown;
    try {
      failed = await saveRecorded(personal);
    } finally {
      custody.failVaultWrites(false);
    }
    const custodyRejection =
      'CanopyOperationError: The gateway key could not be saved.';
    expect(failed).toEqual({
      typed: {
        outcome: {
          error: savePayload(
            'writeFailed',
            'unavailable',
            "The gateway key couldn't be saved.",
          ),
          runtimeCause: custodyRejection,
        },
        legacy: { rejected: custodyRejection },
      },
      typedRequests: 1,
      ipc: { rejected: custodyRejection },
      ipcRequests: 1,
    });
    const organizationId = await harness.useTarget('organization');
    const { connectDesktopGateway, connectDeviceGateway } =
      await import('../services/ai-gateway-settings');
    const outcomes =
      await import('../lib/model-gateway-credential-save-outcome');
    const connectSaves = jest.spyOn(
      outcomes,
      'modelGatewayCredentialConnectSaved',
    );
    try {
      for (const answers of [['models'], ['models', 401]] as const) {
        await harness.useTarget('organization', { role: 'ADMIN' });
        harness.answerNext(...answers);
        outputs.push(
          await settleConnect(() =>
            connectDesktopGateway(
              harness.hostedSession({ accountId: HARNESS_ACCOUNT_ID }),
              'organization.settings.ai-gateway.connect',
              {
                organizationId: ORGANIZATION_ID,
                baseUrl: GATEWAY_URL,
                apiKey: SECRET,
              },
            ),
          ),
        );
        const device = await harness.useTarget('device');
        await harness.enableDeviceGatewaySettings();
        harness.answerNext(...answers);
        outputs.push(
          await settleConnect(() =>
            connectDeviceGateway({
              expectedOrganizationId: device,
              baseUrl: GATEWAY_URL,
              apiKey: SECRET,
            }),
          ),
        );
      }
      expect(connectSaves).toHaveBeenCalledTimes(4);
      outputs.push(
        connectSaves.mock.calls,
        connectSaves.mock.calls.map(([run]) => describeRun(run)),
      );
    } finally {
      connectSaves.mockRestore();
    }
    expect(organizationId).toBe(ORGANIZATION_ID);
    expect(mockReports.length).toBeGreaterThan(0);
    for (const evidence of [outputs, mockReports])
      expect(secretPaths(evidence, SECRET)).toEqual([]);
    sent.push(...harness.requests);
    const carriers = sent.filter(
      (request) => secretPaths(request, SECRET).length > 0,
    );
    expect(carriers).toHaveLength(9 * 2 + 2 + 4 * 2);
    for (const request of carriers) {
      expect(request.url).toBe(`${GATEWAY_URL}/v1/models`);
      expect(request.body).toBeNull();
      expect(
        Object.entries(request.headers)
          .filter(([, value]) => value.includes(SECRET))
          .map(([name]) => name)
          .sort(),
      ).toEqual(['authorization', 'x-api-key']);
    }
  });
});

async function heldAccountDocument(): Promise<ModelGatewayDocument> {
  const document = await gatewayCustody?.accountDocument();
  if (!document) throw new Error('The custody holds no account document');
  return document;
}

async function heldRecord(
  organizationId: string,
  gatewayId?: string,
): Promise<ModelGatewayRecord | null> {
  const { records } = await heldAccountDocument();
  const { loadCanopyCloudAccount } =
    await import('../lib/canopy-cloud-account-store');
  const named =
    gatewayId ??
    gatewayCredentialStore.defaultModelGatewayId(
      await loadCanopyCloudAccount(),
      organizationId,
    );
  const own =
    named === undefined
      ? records[JSON.stringify([HARNESS_ACCOUNT_ID, organizationId])]
      : Object.values(records).find(
          (record) =>
            record.organizationId === organizationId &&
            record.gatewayId === named,
        );
  return own ?? null;
}

custodyDescribe(
  'gateway keys under one owner with several gateways (CAN-10012)',
  () => {
    const BOB_KEY = 'gw_bob_key_0123456789';
    const LITELLM_KEY = 'gw_litellm_key_0123456789';
    const LITELLM_2_KEY = 'gw_litellm2_key_0123456789';

    async function saveFor(
      organizationId: string,
      gatewayId: string,
      baseUrl: string,
      apiKey: string,
      kind: 'ibm-bob' | 'litellm',
    ): Promise<unknown> {
      return ipcSave({ organizationId, baseUrl, apiKey, kind, gatewayId });
    }

    async function keys(organizationId: string): Promise<unknown> {
      const load = async (gatewayId?: string): Promise<unknown> => {
        const record = await heldRecord(organizationId, gatewayId);
        return record
          ? { key: record.apiKey, rejected: record.lastError !== undefined }
          : null;
      };
      return {
        default: await load(),
        bob: await load(BOB_GATEWAY_ID),
        litellm: await load(LITELLM_GATEWAY_ID),
        litellm2: await load(LITELLM_2_GATEWAY_ID),
      };
    }

    type Slot = [unknown, string | undefined];
    const sortedSlots = (entries: Slot[]): Slot[] =>
      entries.sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );

    async function slots(): Promise<Slot[]> {
      const document = await heldAccountDocument();
      return sortedSlots(
        Object.entries(document.records).map(([slot, record]): Slot => [
          z.array(z.string()).parse(JSON.parse(slot)),
          record.gatewayId,
        ]),
      );
    }

    it('keeps IBM Bob and two LiteLLMs at one URL apart: their keys, rejections, default changes and removals', async () => {
      const organizationId = await harness.useGatewayList([
        BOB_GATEWAY_ID,
        LITELLM_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      harness.answer('models');
      harness.answerIbmBob('models');
      expect(
        await saveFor(
          organizationId,
          BOB_GATEWAY_ID,
          SELF_HOSTED_BOB_URL,
          BOB_KEY,
          'ibm-bob',
        ),
      ).toEqual(SAVED);
      expect(
        await saveFor(
          organizationId,
          LITELLM_GATEWAY_ID,
          GATEWAY_URL,
          LITELLM_KEY,
          'litellm',
        ),
      ).toEqual(SAVED);
      expect(
        await saveFor(
          organizationId,
          LITELLM_2_GATEWAY_ID,
          GATEWAY_URL,
          LITELLM_2_KEY,
          'litellm',
        ),
      ).toEqual(SAVED);
      const fresh = (key: string): unknown => ({ key, rejected: false });
      expect(await keys(organizationId)).toEqual({
        default: fresh(BOB_KEY),
        bob: fresh(BOB_KEY),
        litellm: fresh(LITELLM_KEY),
        litellm2: fresh(LITELLM_2_KEY),
      });
      expect(await slots()).toEqual(
        sortedSlots([
          [[HARNESS_ACCOUNT_ID, organizationId], BOB_GATEWAY_ID],
          [
            [HARNESS_ACCOUNT_ID, organizationId, 'gateway', LITELLM_GATEWAY_ID],
            LITELLM_GATEWAY_ID,
          ],
          [
            [
              HARNESS_ACCOUNT_ID,
              organizationId,
              'gateway',
              LITELLM_2_GATEWAY_ID,
            ],
            LITELLM_2_GATEWAY_ID,
          ],
        ]),
      );
      expect(
        await saveFor(
          organizationId,
          LITELLM_2_GATEWAY_ID,
          SELF_HOSTED_BOB_URL,
          'gw_wrong_gateway_0123',
          'ibm-bob',
        ),
      ).toEqual({ rejected: 'Error: AI gateway authorization is unavailable' });
      const custody = gatewayCustody?.custody;
      if (!custody) throw new Error('No gateway custody is attached');
      const leased = await custody.lease({
        organizationId,
        baseUrl: GATEWAY_URL,
        gatewayId: LITELLM_2_GATEWAY_ID,
      });
      if (leased.kind !== 'available') throw new Error('No leased key');
      expect(
        await custody.reject({ rejection: leased.rejection, status: 401 }),
      ).toEqual({ kind: 'recorded' });
      expect(await keys(organizationId)).toEqual({
        default: fresh(BOB_KEY),
        bob: fresh(BOB_KEY),
        litellm: fresh(LITELLM_KEY),
        litellm2: { key: LITELLM_2_KEY, rejected: true },
      });
      await harness.useGatewayList([
        LITELLM_GATEWAY_ID,
        BOB_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      expect(await keys(organizationId)).toEqual({
        default: fresh(LITELLM_KEY),
        bob: fresh(BOB_KEY),
        litellm: fresh(LITELLM_KEY),
        litellm2: { key: LITELLM_2_KEY, rejected: true },
      });
      const replaced = 'gw_litellm_key_replaced_01';
      expect(
        await saveFor(
          organizationId,
          LITELLM_GATEWAY_ID,
          GATEWAY_URL,
          replaced,
          'litellm',
        ),
      ).toEqual(SAVED);
      expect(await keys(organizationId)).toEqual({
        default: fresh(replaced),
        bob: fresh(BOB_KEY),
        litellm: fresh(replaced),
        litellm2: { key: LITELLM_2_KEY, rejected: true },
      });
      const followUp = createSettingsWriteFollowUps({
        refreshWithRetry: () => Promise.resolve(),
      })(
        'organization.settings.ai-gateways.remove',
        {
          organizationId,
          gatewayId: LITELLM_2_GATEWAY_ID,
          expectedRevision: 'r1',
        },
        HARNESS_ACCOUNT_ID,
      );
      expect(followUp).not.toBeNull();
      await followUp?.();
      expect(await keys(organizationId)).toEqual({
        default: fresh(replaced),
        bob: fresh(BOB_KEY),
        litellm: fresh(replaced),
        litellm2: null,
      });
    });
    it("moves a new default's key into the legacy slot after moving the old default's key to its own slot", async () => {
      const organizationId = await harness.useGatewayList([
        LITELLM_GATEWAY_ID,
        BOB_GATEWAY_ID,
      ]);
      harness.answer('models');
      harness.answerIbmBob('models');
      expect(
        await saveFor(
          organizationId,
          LITELLM_GATEWAY_ID,
          GATEWAY_URL,
          LITELLM_KEY,
          'litellm',
        ),
      ).toEqual(SAVED);
      expect(
        await saveFor(
          organizationId,
          BOB_GATEWAY_ID,
          SELF_HOSTED_BOB_URL,
          BOB_KEY,
          'ibm-bob',
        ),
      ).toEqual(SAVED);
      expect(await slots()).toEqual(
        sortedSlots([
          [[HARNESS_ACCOUNT_ID, organizationId], LITELLM_GATEWAY_ID],
          [
            [HARNESS_ACCOUNT_ID, organizationId, 'gateway', BOB_GATEWAY_ID],
            BOB_GATEWAY_ID,
          ],
        ]),
      );

      await harness.useGatewayList([BOB_GATEWAY_ID, LITELLM_GATEWAY_ID]);
      const { loadCanopyCloudAccount } =
        await import('../lib/canopy-cloud-account-store');
      const { claimLegacyModelGatewayCredentialsInDaemon } =
        await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
      await claimLegacyModelGatewayCredentialsInDaemon({
        expectedAccountId: HARNESS_ACCOUNT_ID,
        defaults: gatewayCredentialStore.legacyClaimDefaults(
          await loadCanopyCloudAccount(),
        ),
      });
      expect(await slots()).toEqual(
        sortedSlots([
          [[HARNESS_ACCOUNT_ID, organizationId], BOB_GATEWAY_ID],
          [
            [HARNESS_ACCOUNT_ID, organizationId, 'gateway', LITELLM_GATEWAY_ID],
            LITELLM_GATEWAY_ID,
          ],
        ]),
      );
      const fresh = (key: string): unknown => ({ key, rejected: false });
      expect(await keys(organizationId)).toEqual({
        default: fresh(BOB_KEY),
        bob: fresh(BOB_KEY),
        litellm: fresh(LITELLM_KEY),
        litellm2: null,
      });
    });
  },
);

custodyDescribe("routing one owner's several gateways (CAN-10012)", () => {
  it("sends each gateway's model to its own gateway with its own key and protocol, default first", async () => {
    const organizationId = await harness.useGatewayList([
      LITELLM_GATEWAY_ID,
      BOB_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
    ]);
    harness.answer('models');
    harness.answerIbmBob('models');
    for (const [gatewayId, baseUrl, apiKey, kind] of [
      [BOB_GATEWAY_ID, SELF_HOSTED_BOB_URL, 'gw_route_bob_0123', 'ibm-bob'],
      [LITELLM_GATEWAY_ID, GATEWAY_URL, 'gw_route_litellm_0123', 'litellm'],
      [LITELLM_2_GATEWAY_ID, GATEWAY_URL, 'gw_route_litellm2_0123', 'litellm'],
    ] as const)
      expect(
        await ipcSave({ organizationId, baseUrl, apiKey, kind, gatewayId }),
      ).toEqual(SAVED);
    const { setCurrentModelGatewayAccount, getCurrentModelGatewayIndex } =
      await import('../lib/model-gateway-state');
    const { loadCanopyCloudAccount } =
      await import('../lib/canopy-cloud-account-store');
    const { resolveGatewayModelEntry, orgGatewayModelId } =
      await import('@canopy/execution-engine/lib/gateway-model-availability');
    const { resolveOrgGatewayCredential, orgGatewayInferenceAdapterOption } =
      await import('../agents/ai-credits-routing');
    const { listOrgGatewayModelsForOrganization } =
      await import('@canopy/desktop-shared/lib/org-model-gateway');
    const { AI_GATEWAY_MODELS } = await import('@canopy/desktop-shared/types');
    setCurrentModelGatewayAccount(await loadCanopyCloudAccount());
    const owner = { kind: 'organization', organizationId } as const;
    const route = async (modelId: string): Promise<unknown> => {
      const entry = resolveGatewayModelEntry(
        orgGatewayModelId(modelId, organizationId),
      );
      if (!entry) return null;
      const credential = await resolveOrgGatewayCredential(entry, owner);
      return {
        gatewayId: entry.aiGatewayId ?? null,
        default: entry.defaultAiGateway !== false,
        baseUrl: credential.baseUrl,
        key: credential.apiKey,
        adapter:
          orgGatewayInferenceAdapterOption(entry).inferenceAdapter?.kind ??
          null,
      };
    };
    expect({
      bob: await route('org-bob-fast'),
      litellm: await route('org-litellm-opus'),
      litellm2: await route('org-litellm2-opus'),
    }).toEqual({
      bob: {
        gatewayId: BOB_GATEWAY_ID,
        default: false,
        baseUrl: SELF_HOSTED_BOB_URL,
        key: 'gw_route_bob_0123',
        adapter: 'ibm-bob',
      },
      litellm: {
        gatewayId: LITELLM_GATEWAY_ID,
        default: true,
        baseUrl: GATEWAY_URL,
        key: 'gw_route_litellm_0123',
        adapter: null,
      },
      litellm2: {
        gatewayId: LITELLM_2_GATEWAY_ID,
        default: false,
        baseUrl: GATEWAY_URL,
        key: 'gw_route_litellm2_0123',
        adapter: null,
      },
    });
    expect(
      listOrgGatewayModelsForOrganization(AI_GATEWAY_MODELS, organizationId),
    ).toEqual([
      orgGatewayModelId('org-litellm-opus', organizationId),
      orgGatewayModelId('org-bob-fast', organizationId),
      orgGatewayModelId('org-litellm2-opus', organizationId),
    ]);
    expect(
      getCurrentModelGatewayIndex()
        .byOrganization.get(organizationId)
        ?.gateways.map((gateway) => gateway.gatewayId),
    ).toEqual([LITELLM_GATEWAY_ID, BOB_GATEWAY_ID, LITELLM_2_GATEWAY_ID]);
    setCurrentModelGatewayAccount(null);
  });
});

custodyDescribe('gateway key rejection from a turn', () => {
  const REJECTED = {
    validated: false,
    lastError: 'Gateway returned HTTP 401.',
  };

  let composed: AgentHostHooks | undefined;
  beforeEach(() => {
    try {
      composed = agentHostHooks();
    } catch {
      composed = undefined;
    }
    resetAgentHostHooksForTests();
  });
  afterEach(() => {
    resetAgentHostHooksForTests();
    if (composed) configureAgentHostHooks(composed);
  });

  function hostHooks(
    publish: (organizationId: string) => void,
  ): AgentHostHooks {
    return {
      wakeLock: { acquire: () => undefined, release: () => undefined },
      publishClaudeModSurfacePush: () => undefined,
      publishModelGatewayCredentialChanged: publish,
      tellOfLostDelegateResults: () => Promise.resolve(),
    };
  }

  async function savedKey(): Promise<{
    organizationId: string;
    version: string;
  }> {
    const organizationId = await harness.useTarget('organization');
    harness.answer('models');
    expect(
      await ipcSave({ organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET }),
    ).toEqual(SAVED);
    const { resolveOrgGatewayCredential } =
      await import('../agents/ai-credits-routing');
    const entry = {
      origin: 'org-gateway',
      organizationId,
      baseUrl: GATEWAY_URL,
    } as unknown as GatewayModelEntry;
    const leased = await resolveOrgGatewayCredential(entry, {
      kind: 'organization',
      organizationId,
    });
    if (leased.apiKey !== SECRET || !leased.credentialVersion)
      throw new Error('The saved gateway key did not lease');
    return { organizationId, version: leased.credentialVersion };
  }

  async function keyState(organizationId: string): Promise<unknown> {
    const record = await heldRecord(organizationId);
    return record
      ? {
          validated: record.validated ?? null,
          lastError: record.lastError ?? null,
        }
      : null;
  }

  it('marks a 401 once and pushes the change; a 403 or an older key changes and pushes nothing', async () => {
    const { markOrgGatewayCredentialRejected } =
      await import('../agents/ai-credits-routing');
    const { organizationId, version } = await savedKey();
    const accepted = await keyState(organizationId);
    const published: string[] = [];
    const forbidden = await markOrgGatewayCredentialRejected(
      organizationId,
      403,
      version,
    );
    const stale = await markOrgGatewayCredentialRejected(
      organizationId,
      401,
      '2000-01-01T00:00:00.000Z',
    );
    const unchanged = await keyState(organizationId);
    configureAgentHostHooks(hostHooks((id) => published.push(id)));
    const rejected = await markOrgGatewayCredentialRejected(
      organizationId,
      401,
      version,
      HARNESS_ACCOUNT_ID,
    );
    expect({
      accepted,
      forbidden,
      stale,
      unchanged,
      rejected,
      after: await keyState(organizationId),
      published,
    }).toEqual({
      accepted: { validated: true, lastError: null },
      forbidden: undefined,
      stale: undefined,
      unchanged: { validated: true, lastError: null },
      rejected: undefined,
      after: REJECTED,
      published: [organizationId],
    });
  });

  it('keeps the HTTP error when the push fails, and throws when no host was composed', async () => {
    const { markOrgGatewayCredentialRejected } =
      await import('../agents/ai-credits-routing');
    const pushFails = await savedKey();
    configureAgentHostHooks(
      hostHooks(() => {
        throw new Error('window destroyed');
      }),
    );
    await expect(
      markOrgGatewayCredentialRejected(
        pushFails.organizationId,
        401,
        pushFails.version,
      ),
    ).resolves.toBeUndefined();
    expect(await keyState(pushFails.organizationId)).toEqual(REJECTED);

    resetAgentHostHooksForTests();
    const noHost = await savedKey();
    await expect(
      markOrgGatewayCredentialRejected(
        noHost.organizationId,
        401,
        noHost.version,
      ),
    ).rejects.toBeInstanceOf(AgentHostHooksNotConfiguredError);
    expect(await keyState(noHost.organizationId)).toEqual(REJECTED);
  });
});

custodyDescribe('gateway key read (CAN-10596)', () => {
  it.each<GatewayTarget>(['personal', 'organization', 'device'])(
    'answers a saved %s key as status and a mask, never the key',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      const handler = handlers.get(IPC_CHANNELS.modelGatewayLoadCredential);
      if (!handler) throw new Error('Missing gateway load handler');
      expect(
        await ipcSave({ organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET }),
      ).toEqual({ resolved: { valid: true, error: null } });
      const saved = await handler(event, organizationId, GATEWAY_URL);
      const otherUrl = await handler(
        event,
        organizationId,
        'https://other-gateway.example.test',
      );
      expect(JSON.stringify([saved, otherUrl])).not.toContain(SECRET);
      expect(saved).toMatchObject({
        hasKey: true,
        apiKey: 'present',
        maskedSuffix: '…6789',
        baseUrlAtSave: GATEWAY_URL,
      });
      expect(otherUrl).toMatchObject({ hasKey: false, apiKey: '' });
      expect(otherUrl).not.toHaveProperty('maskedSuffix');
    },
  );

  it.each([
    ['sk-12345', 'sk-…'],
    ['k123456', '…'],
  ])('masks the short key %j as %j', async (apiKey, maskedSuffix) => {
    const organizationId = await harness.useTarget('personal');
    const handler = handlers.get(IPC_CHANNELS.modelGatewayLoadCredential);
    if (!handler) throw new Error('Missing gateway load handler');
    expect(
      await ipcSave({ organizationId, baseUrl: GATEWAY_URL, apiKey }),
    ).toEqual({ resolved: { valid: true, error: null } });
    const saved = await handler(event, organizationId, GATEWAY_URL);
    expect(saved).toMatchObject({ hasKey: true, maskedSuffix });
    expect(JSON.stringify(saved)).not.toContain(apiKey);
  });
});

describe('GitHub and Linear key saves', () => {
  const NOT_SAVED = { success: false, error: "Couldn't save credentials." };
  const LOCKED = new SecureStorageOperationError({
    version: 1,
    code: 'SECURE_STORAGE_WRITE_REFUSED',
    operation: 'write',
    state: 'unknown',
    backend: null,
    retryable: true,
  });
  const LOCKED_ANSWER = {
    success: false,
    error: 'Secure storage unavailable',
    secureStorageFailure: LOCKED.secureStorageFailure,
  };
  const steps: string[] = [];
  let saveError: Error | null = null;
  let resetError: Error | null = null;
  let spies: jest.SpyInstance[] = [];

  async function call(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing ${channel} handler`);
    try {
      return { resolved: await handler(event, ...args) };
    } catch (error) {
      return { rejected: rejectionText(error) };
    }
  }

  async function linearRevision(): Promise<number> {
    return z
      .object({ resolved: z.object({ revision: z.number() }) })
      .parse(await call(IPC_CHANNELS.settingsLoadLinearToken)).resolved
      .revision;
  }

  beforeEach(() => {
    steps.length = 0;
    saveError = null;
    resetError = null;
    const save = (): Promise<void> => {
      steps.push('save');
      return saveError ? Promise.reject(saveError) : Promise.resolve();
    };
    spies = [
      jest.spyOn(gitHubPatSave, 'saveGitHubPat').mockImplementation(save),
      jest
        .spyOn(linearTokenRoute, 'saveLinearTokenOnDaemon')
        .mockImplementation(save),
      jest
        .spyOn(linearTokenRoute, 'readLinearCredentialPresenceOnDaemon')
        .mockResolvedValue('stored'),
      jest
        .spyOn(gitHubPatEnv, 'invalidateGitHubPatEnvCache')
        .mockImplementation((): void => {
          steps.push('reset');
          if (resetError) throw resetError;
        }),
      jest
        .spyOn(getFeatureFlagService(), 'refreshContext')
        .mockImplementation(() => {
          steps.push('flags');
          return Promise.reject(new Error('Flags are offline.'));
        }),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  it('answers a GitHub save, and forgets the old token also when the save fails', async () => {
    const channel = IPC_CHANNELS.settingsSaveGitHubPat;
    expect(await call(channel, SECRET)).toEqual({
      resolved: { success: true },
    });
    expect(steps.splice(0)).toEqual(['save', 'reset', 'flags']);
    expect(mockReports).toEqual([]);

    saveError = new Error(`Refused ${SECRET}`);
    const refused = await call(channel, SECRET);
    expect(refused).toEqual({ resolved: NOT_SAVED });
    expect(steps.splice(0)).toEqual(['save', 'reset']);
    expect(mockReports.splice(0)).toEqual([
      [expect.anything(), { source: 'settings.github-pat.save' }],
    ]);

    saveError = LOCKED;
    resetError = new Error('Reset failed.');
    expect(await call(channel, SECRET)).toEqual({ resolved: LOCKED_ANSWER });
    expect(steps.splice(0)).toEqual(['save', 'reset']);
    expect(mockReports.splice(0)).toHaveLength(1);

    saveError = null;
    expect(await call(channel, SECRET)).toEqual({
      rejected: 'Error: Reset failed.',
    });
    expect(steps).toEqual(['save', 'reset']);
    expect(mockReports).toEqual([
      [
        expect.objectContaining({ source: 'ipc:settings:save-github-pat' }),
        expect.anything(),
      ],
    ]);
  });

  it('answers a Linear save, raises the revision for each one sent, and sends only text', async () => {
    const channel = IPC_CHANNELS.settingsSaveLinearToken;
    const before = await linearRevision();
    expect(await call(channel, SECRET)).toEqual({
      resolved: { success: true },
    });
    expect(await linearRevision()).toBe(before + 1);
    expect(mockReports).toEqual([]);

    saveError = new Error('Refused.');
    expect(await call(channel, SECRET)).toEqual({ resolved: NOT_SAVED });
    saveError = LOCKED;
    expect(await call(channel, '')).toEqual({ resolved: LOCKED_ANSWER });
    expect(await linearRevision()).toBe(before + 3);
    expect(steps.splice(0)).toEqual(['save', 'save', 'save']);
    expect(mockReports.splice(0)).toHaveLength(2);

    saveError = null;
    expect(await call(channel, 42)).toEqual({ resolved: NOT_SAVED });
    expect(steps).toEqual([]);
    expect(await linearRevision()).toBe(before + 3);
    expect(mockReports).toEqual([
      [expect.anything(), { source: 'settings.linear-token.save' }],
    ]);
  });
});

registerModelGatewayCustodyAccessSuite();

registerModelGatewayCustodyCallersSuite({
  harness: () => harness,
  setValidateCustody: (custody) => {
    validateCustody = custody;
  },
  setAccountPolicyUnavailable: (unavailable) => {
    accountPolicyUnavailable = unavailable;
  },
  setValidateEgress: (blocked) => {
    validateEgressBlocked = blocked;
  },
  validate,
  invoke: async (channel, ...args) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing ${channel} handler`);
    return await handler(event, ...args);
  },
  resetDeviceStore: async () => {
    const path = getLocalModelGatewayStorePath();
    const directory = dirname(path);
    const siblings = await readdir(directory).catch(() => []);
    await Promise.all(
      siblings
        .filter((sibling) => sibling.startsWith(basename(path)))
        .map((sibling) => rm(join(directory, sibling), { force: true })),
    );
    localModelGatewayStore.resetLocalModelGatewayStoreForTests();
  },
  loadCredential: async (organizationId, baseUrl, gatewayId) => {
    const handler = handlers.get(IPC_CHANNELS.modelGatewayLoadCredential);
    if (!handler) throw new Error('Missing gateway load handler');
    return await handler(event, organizationId, baseUrl, gatewayId);
  },
  takeValidations: () =>
    runtime.validations.splice(0).map((record) => record.settled),
  gatewayUrl: GATEWAY_URL,
  refusedOrganizationId: REFUSED_ORGANIZATION_ID,
  secret: SECRET,
});
