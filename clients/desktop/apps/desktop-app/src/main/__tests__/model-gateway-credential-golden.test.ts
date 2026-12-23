// CAN-8608 golden: AI gateway key validation as desktop serves it. It drives
// the real `model-gateway:validate-credential` handler through the real IPC
// wrapper, the desktop runtime's `core.integration.credential.validate`
// registration and host, and the real gateway and account stores on the
// isolated test data root. The route runs against the daemon port with the test account and
// device stores. The harness replaces the socket, OS cipher and HTTP. Probe counts are today's: a change is a behavior change.
//
// CAN-8794 adds the gateway key save: the typed internal outcome of
// `core.integration.modelGatewayCredential.save` beside the legacy value or
// rejection of the same run, the real `model-gateway:save-credential`
// handler, and hosted and device connect, which save through it.
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { getModelGatewayCredentialStorePath } from '../lib/paths';
import { getLocalModelGatewayStorePath } from '../lib/paths';
import { getSafeStorageStatus } from '../lib/safe-storage';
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
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  applyLocalModelGatewaySave,
  applyLocalModelGatewayUpdate,
  emptyLocalModelGatewayDocument,
  encodeLocalModelGatewayDocument,
  localModelGatewayCredentialFor,
  localModelGatewayRevision,
  parseLocalModelGatewayDocument,
  projectLocalModelGatewayConfig,
  applyModelGatewayClaimLegacy,
  applyModelGatewayClear,
  applyModelGatewayClearForRemovedGateway,
  applyModelGatewayRejection,
  applyModelGatewaySave,
  configuredModelGatewayBaseUrl,
  emptyModelGatewayDocument,
  listModelGatewayIds,
  modelGatewayOwnerFields,
  modelGatewayRecordGatewayId,
  pickModelGatewayRecord,
  resolveModelGatewayCredentialOwner,
  type ModelGatewayDocument,
  type ModelGatewayOwnerFields,
  type ModelGatewayRecord,
} from '@canopy/core-runtime/node/vault';
import * as localModelGatewayStore from '../lib/local-model-gateway-store';
import { createSettingsWriteFollowUps } from '../services/account-organization-settings-orchestration';
import { registerModelGatewayCustodyAccessSuite } from './model-gateway-custody-access-suite';
import { registerModelGatewayCustodyCallersSuite } from './model-gateway-custody-callers-suite';
import type { ModelGatewayCredentialPort } from '@canopy/core-runtime/node/github';

import { CanopyClientError } from '@canopy/core-client';
import { createCredentialValidateHandler } from '@canopy/core-runtime/node/github';
import { GATEWAY_VALIDATE_REVISION } from '@canopy/protocol/model-gateway/discovery';
import {
  createGatewayValidationPort,
  type GatewayValidationPort,
} from '../../../../core-daemon/src/gateway-credential-validation';
import * as accountStore from '../lib/canopy-cloud-account-store';
import * as gatewayRoute from '../canopy-runtime/daemon-gateway-validation-route';
import * as ownedCustody from '../lib/model-gateway-owned-custody';

// CAN-10598 (G-2c): the daemon-mode scenarios wrap the daemon's validate port.
let wrapGatewayPort:
  | ((legacy: GatewayValidationPort) => ModelGatewayCredentialPort)
  | null = null;
// The account authority kept its record but couldn't persist a newer policy.
let accountPolicyUnavailable = false;
// The daemon's validate egress refusal; null allows every target.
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
      const port = createGatewayValidationPort(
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
          readDevice: async () => ({
            version: 1,
            organizationId:
              await localModelGatewayStore.getLocalModelGatewayOrganizationId(),
          }),
          isBlocked: (url, configured) =>
            validateEgressBlocked
              ? validateEgressBlocked(url, configured)
              : Promise.resolve(false),
          send: globalThis.fetch,
        },
        params.provisionalDeviceOrganizationId,
      );
      try {
        return await createCredentialValidateHandler({
          modelGateway: wrapGatewayPort ? wrapGatewayPort(port) : port,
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

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const event = {
  sender: { isDestroyed: (): boolean => false, send: (): void => undefined },
} as unknown as IpcMainInvokeEvent;
jest.mock('../lib/github-pat-env', () => ({
  initializeGitHubPatEnvRuntime: jest.fn(),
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
// Each IPC rejection whole: its serialized `appError` and `legacy`, stack and cause.
const ipcRejections: unknown[] = [];

// The IPC wrapper's rejection: the text a renderer reads.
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

// The renderer's save: the legacy value or rejection text.
async function ipcSave(input: unknown): Promise<unknown> {
  const handler = handlers.get(IPC_CHANNELS.modelGatewaySaveCredential);
  if (!handler) throw new Error('Missing gateway save handler');
  try {
    return { resolved: await handler(event, input) };
  } catch (error) {
    return { rejected: rejectionText(error) };
  }
}

// As `String(error)` reads it; an abort reason is a DOMException.
function describeCause(cause: unknown): string {
  return cause instanceof Error || cause instanceof DOMException
    ? `${cause.name}: ${cause.message}`
    : 'none';
}

// A save error's own code, or none.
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

// One run's typed outcome beside its legacy settlement, as the IPC wrapper
// would surface it. The strict protocol schemas parse every outcome, so no
// field beyond them, such as the key, can ride along.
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

// The typed save, called as the connects call it, with its requests.
async function typedSave(
  input: { organizationId: unknown; baseUrl: unknown; apiKey: unknown },
  options: Parameters<typeof saveModelGatewayCredentialInOrder>[1] = {},
): Promise<{ run: unknown; modelRequests: number }> {
  const settings = await import('../ipc/settings');
  harness.resetRequests();
  // The IPC payload is unvalidated, as the renderer sends it.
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
const WRITE_FAILED = savePayload(
  'writeFailed',
  'unavailable',
  "The gateway key couldn't be saved.",
);
const CANCELLED = savePayload(
  'cancelled',
  'cancelled',
  'The gateway key save was cancelled.',
);
const POLICY_REJECTION =
  'Error: Cannot save a model gateway credential outside the current account policy.';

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

describe('gateway key validation', () => {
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
      // Validation stores nothing.
      expect(await harness.readStored(organizationId)).toEqual(before);
    },
  );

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

describe('IBM Bob key validation', () => {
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

describe('self-hosted IBM Bob key save', () => {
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

describe('self-hosted IBM Bob device gateway', () => {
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
      // The strict shared config never carries the kind.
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
      // The connect's probe, then the key save's own, both the Bob way.
      sent: [
        `${SELF_HOSTED_BOB_URL}/v1/model/info`,
        `${SELF_HOSTED_BOB_URL}/v1/model/info`,
      ],
    });
    // Back to the shared device gateway; the new URL clears the kind.
    const current = z
      .object({ gateway: z.object({ revision: z.string() }) })
      .parse(await invoke(IPC_CHANNELS.localModelGatewayRead));
    await invoke(IPC_CHANNELS.localModelGatewayUpdate, {
      expectedOrganizationId: before.organizationId,
      expectedRevision: current.gateway.revision,
      baseUrl: GATEWAY_URL,
    });
    expect(await localModelGatewayStore.readLocalModelGatewayKind()).toBeNull();
  });
});

describe('gateway authorization', () => {
  it('refuses a target outside the account policy before any request, with the legacy rejection', async () => {
    await harness.useTarget('organization');
    const rows: unknown[] = [];
    // Authorization runs first, so a blank key or a bad URL is refused too.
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

  it('reports a device gateway file-read failure as storage unavailable', async () => {
    const organizationId = await harness.useTarget('device');
    const deviceRead = jest
      .spyOn(localModelGatewayStore, 'getLocalModelGatewayOrganizationId')
      .mockRejectedValue(
        Object.assign(
          new Error("EACCES: permission denied, open 'model-gateway.json'"),
          { code: 'EACCES' },
        ),
      );
    let legacy: unknown;
    try {
      legacy = await validate({
        organizationId,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
      });
    } finally {
      deviceRead.mockRestore();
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
    // The legacy channel's one report, as for a secure-storage failure.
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

describe('gateway cancellation', () => {
  // A cancelled probe answers no verdict: the gateway probe reads its own
  // abort as unreachable, which the legacy channel would otherwise return.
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
          // As fetch does when its signal aborts.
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

describe('a host without the gateway port', () => {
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

describe('gateway input outside the params', () => {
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

describe('gateway secret redaction', () => {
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
    // The refused target and the storage failure, as thrown and as sent.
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
/** A key already saved, which a save replaces and a refusal leaves. */
const OLD_KEY = { apiKey: 'gw_old_key', baseUrlAtSave: GATEWAY_URL };

// A save both ways that the account policy refuses before any probe or
// write, leaving `key`.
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

// Puts exactly `record` in the store for the current account, through the
// store's own writers alone (no probe, no session restart).
async function setStored(
  organizationId: string,
  record: StoredKey,
): Promise<void> {
  await gatewayCredentialStore.clearModelGatewayCredential(organizationId);
  if (record)
    await gatewayCredentialStore.saveModelGatewayCredential({
      organizationId,
      ...record,
    });
  expect(await harness.readStored(organizationId)).toEqual(record);
}

interface SaveSetup {
  /** The record each half starts from. */
  readonly start: StoredKey;
  /** Runs after the start record is in place, before each half. */
  readonly arrange?: () => void | Promise<void>;
  /** Runs after each half, before its record is read. */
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

// Each case through the typed save and then the IPC save, each from the same
// start record, with the exact record each left. Store writes count attempts,
// so a typed outcome that added a save would show here.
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

describe('gateway key save', () => {
  it.each<GatewayTarget>(['organization', 'personal', 'device'])(
    'saves, leaves or clears a %s key with one probe at most, each typed outcome beside its legacy value',
    async (target) => {
      const organizationId = await harness.useTarget(target);
      // The device store reads back the key of its saved gateway's URL.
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
      // Typed too: no URL minimum, so the policy check still runs first.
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
        // The organization policy names an https URL, so another URL is
        // refused before the probe; elsewhere the probe refuses it.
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
    // The account leaves its Personal organization while the key is probed;
    // each half's key is read once it is back.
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
    // A sign-in ends the device gateway while its key is probed.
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
    const refused = {
      typed: failedRun(OUTSIDE_POLICY, POLICY_REJECTION),
      typedRequests: 1,
      typedWrites: 0,
      typedKey: OLD_KEY,
      ipc: { rejected: POLICY_REJECTION },
      ipcRequests: 1,
      ipcWrites: 0,
      ipcKey: OLD_KEY,
    };
    expect(rows).toEqual({ personal: refused, device: refused });
  });
});

describe('gateway key save account fences', () => {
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

  it('refuses a save whose account changed while it waited for the store, leaving the store', async () => {
    const organizationId = await harness.useTarget('personal');
    const storePath = getModelGatewayCredentialStorePath();
    const ownerless = JSON.stringify({ version: 1, records: {} });
    let switchOnBackup = false;
    // Saving over an ownerless store backs it up first, inside the store's
    // queue: the account changes there, after the save's policy check.
    const stopIntercepting = harness.interceptStoreWrites(async (path) => {
      if (!switchOnBackup || !path.includes('.v1-backup-')) return;
      switchOnBackup = false;
      await harness.useTarget('personal', { accountId: 'account-other' });
    });
    const original = await readFile(storePath).catch(() => null);
    const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
    const arrange = async (): Promise<void> => {
      await harness.useTarget('personal');
      await writeFile(storePath, ownerless, { mode: 0o600 });
      switchOnBackup = true;
    };
    const rows: Record<string, unknown> = {};
    try {
      await arrange();
      rows.typed = await typedSave(input);
      rows.typedStore = await readFile(storePath, 'utf8');
      await arrange();
      harness.resetRequests();
      rows.ipc = await ipcSave(input);
      rows.ipcRequests = harness.modelRequests();
      rows.ipcStore = await readFile(storePath, 'utf8');
    } finally {
      stopIntercepting();
      const directory = dirname(storePath);
      for (const name of await readdir(directory))
        if (name.startsWith(`${basename(storePath)}.v1-backup-`))
          await rm(join(directory, name));
      if (original) await writeFile(storePath, original, { mode: 0o600 });
      else await rm(storePath, { force: true });
      await harness.useTarget('personal');
    }
    const fenced = 'Error: Gateway account or authorization changed';
    expect(rows).toEqual({
      typed: { run: failedRun(ACCOUNT_CHANGED, fenced), modelRequests: 1 },
      // The fence ran before the mutation: the store is still ownerless.
      typedStore: ownerless,
      ipc: { rejected: fenced },
      ipcRequests: 1,
      ipcStore: ownerless,
    });
  });
});

describe('gateway key save cancellation', () => {
  it('reports a save cancelled before it starts or during its probe as cancelled, leaving the key', async () => {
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
    // As a connect's account watch aborts its signal on an account switch.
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
      during: { run: failedRun(CANCELLED, aborted), modelRequests: 1 },
      duringWrites: 0,
      duringKey: OLD_KEY,
    });
  });
});

describe('gateway key save storage', () => {
  const STORAGE_REJECTION =
    'GatewayCredentialStorageUnavailableError: Secure storage unavailable';

  it('reports storageUnavailable, with the legacy value carrying its failure record', async () => {
    const organizationId = await harness.useTarget('personal');
    const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: 'gw_next' };
    // Each failure from `fail` until the half settles.
    const failing = (fail: () => () => void): SaveSetup => {
      let restore = (): void => undefined;
      return {
        start: OLD_KEY,
        arrange: () => {
          restore = fail();
        },
        settle: () => {
          restore();
        },
      };
    };
    const rows: Record<string, unknown> = {
      // A locked keychain on the owner read, before any probe.
      read: await saveBothWays(
        organizationId,
        input,
        failing(() => harness.failSecureStorageReads()),
      ),
      // An unavailable keychain on the write, after the probe.
      write: await saveBothWays(
        organizationId,
        input,
        failing(() => harness.failSecureStorageWrites()),
      ),
    };
    expect(rows).toEqual({
      read: {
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
      },
      write: {
        typed: failedRun(STORAGE_UNAVAILABLE, STORAGE_REJECTION),
        typedRequests: 1,
        // The keychain refuses before the store's write starts.
        typedWrites: 0,
        typedKey: OLD_KEY,
        ipcRequests: 1,
        ipcWrites: 0,
        ipcKey: OLD_KEY,
        ipc: {
          resolved: {
            valid: false,
            error: 'Secure storage unavailable',
            secureStorageFailure: {
              version: 1,
              code: 'SECURE_STORAGE_ENCRYPT_FAILED',
              operation: 'write',
              state: 'secure',
              // The store records the platform's backend: none on macOS
              // and Windows, the selected one on Linux.
              backend: getSafeStorageStatus().backend,
              retryable: true,
            },
          },
        },
      },
    });
  });

  // As validate classifies it: the device store wraps a plain file-read
  // error too, which secure storage didn't cause.
  it('reports a device gateway file-read failure without secure-storage metadata as internal', async () => {
    const device = await harness.useTarget('device');
    await harness.enableDeviceGatewaySettings();
    const input = {
      organizationId: device,
      baseUrl: GATEWAY_URL,
      apiKey: 'gw_next',
    };
    const rows: Record<string, unknown> = {};
    // A directory in the device store's place.
    let repair = (): Promise<void> => Promise.resolve();
    rows.unreadable = await saveBothWays(device, input, {
      start: OLD_KEY,
      arrange: async () => {
        repair = await harness.breakDeviceStore();
      },
      settle: () => repair(),
    });
    const denied = Object.assign(
      new Error("EACCES: permission denied, open 'model-gateway.json'"),
      { code: 'EACCES' },
    );
    const readDevice = localModelGatewayStore.isLocalModelGatewayOrganizationId;
    const deviceRead = jest.spyOn(
      localModelGatewayStore,
      'isLocalModelGatewayOrganizationId',
    );
    const readable = (): void => {
      deviceRead.mockImplementation(readDevice);
    };
    try {
      const deny: SaveSetup = {
        start: OLD_KEY,
        arrange: () => {
          deviceRead.mockRejectedValue(denied);
        },
        settle: readable,
      };
      rows.denied = await saveBothWays(device, input, deny);
      // A blank key fails the same way: its authorization reads first.
      rows.clear = await saveBothWays(device, { ...input, apiKey: '' }, deny);
      // The same failure on the write's own owner read, after the probe.
      rows.write = await saveBothWays(device, input, {
        start: OLD_KEY,
        arrange: () => {
          harness.duringNextModelRequest(() => {
            deviceRead.mockRejectedValueOnce(denied);
          });
        },
        settle: readable,
      });
    } finally {
      deviceRead.mockRestore();
    }
    expect(secretPaths(rows, input.apiKey)).toEqual([]);
    const internal = {
      typed: failedRun(
        {
          kind: 'internal',
          message: 'The gateway key save failed.',
          retry: { kind: 'never' },
        },
        STORAGE_REJECTION,
      ),
      typedRequests: 0,
      typedWrites: 0,
      typedKey: OLD_KEY,
      ipc: { rejected: STORAGE_REJECTION },
      ipcRequests: 0,
      ipcWrites: 0,
      ipcKey: OLD_KEY,
    };
    expect(rows).toEqual({
      unreadable: internal,
      denied: internal,
      clear: internal,
      write: {
        typed: failedRun(WRITE_FAILED, STORAGE_REJECTION),
        typedRequests: 1,
        typedWrites: 0,
        typedKey: OLD_KEY,
        ipc: { rejected: STORAGE_REJECTION },
        ipcRequests: 1,
        ipcWrites: 0,
        ipcKey: OLD_KEY,
      },
    });
  });

  it('reports any other write failure as writeFailed, with the raw legacy rejection', async () => {
    const organizationId = await harness.useTarget('personal');
    const storePath = getModelGatewayCredentialStorePath();
    let stop = (): void => undefined;
    const row = await saveBothWays(
      organizationId,
      { organizationId, baseUrl: GATEWAY_URL, apiKey: 'gw_next' },
      {
        start: OLD_KEY,
        arrange: () => {
          stop = harness.interceptStoreWrites((path) => {
            if (path === storePath)
              throw Object.assign(new Error('EIO: i/o error, write'), {
                code: 'EIO',
              });
          });
        },
        settle: () => {
          stop();
        },
      },
    );
    expect(row).toEqual({
      typed: failedRun(WRITE_FAILED, 'Error: EIO: i/o error, write'),
      typedRequests: 1,
      // The one write it attempted, which failed.
      typedWrites: 1,
      typedKey: OLD_KEY,
      ipc: { rejected: 'Error: EIO: i/o error, write' },
      ipcRequests: 1,
      ipcWrites: 1,
      ipcKey: OLD_KEY,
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

describe('gateway key save input outside the params', () => {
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
      // A key over the cap still reaches the gateway and is stored, as before.
      untyped(SAVED, 1, 1, {
        apiKey: OVER_CAP_KEY,
        baseUrlAtSave: GATEWAY_URL,
      }),
      // An unknown field is outside the params; the legacy save ignores it.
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

describe('gateway connect saves', () => {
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

  // Each save a connect ran, read where the connect reads it.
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

  it("keeps today's probe counts, and a key the save refuses connects as unreachable", async () => {
    const rows: Record<string, unknown> = {};
    // Hosted settings let only an owner or admin connect.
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
    // A member, or a plan without the gateway, is refused the same way.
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
    // A signed-in account ends the device gateway before any probe.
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
      // Authorization comes before the first probe.
      hostedOrder: [
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
        `${GATEWAY_URL}/v1/models`,
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
        `${GATEWAY_URL}/v1/models`,
        `${HOSTED_URL}${AUTHORIZE_PATH}`,
      ],
      hostedInvalid: {
        result: { value: { status: 'unauthorized' } },
        saves: [],
        modelRequests: 1,
        authorizeRequests: 1,
        writes: 0,
        key,
      },
      // The save's own probe refuses it before its re-authorization.
      hostedNotSaved: {
        result: { value: { status: 'unreachable' } },
        saves: [rejectedOnSave(organizationId)],
        modelRequests: 2,
        authorizeRequests: 2,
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
        key: null,
      },
    });
  });

  it('maps each typed save failure as before: storage by class, everything else as a storage failure', async () => {
    const rows: Record<string, unknown> = {};
    const admin = { role: 'ADMIN' } as const;
    const organizationId = await harness.useTarget('organization', admin);
    await typedSave({ organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET });

    let restore = harness.failSecureStorageWrites();
    try {
      rows.storage = await counted(organizationId, () =>
        hostedConnect(organizationId, 'gw_next'),
      );
    } finally {
      restore();
    }
    // Hosted settings made the account an admin of another organization after
    // its device entry last synced: hosted allows the connect, and the device,
    // holding neither that role nor a gateway policy there, refuses the save.
    harness.grantHostedRole(REFUSED_ORGANIZATION_ID, { role: 'ADMIN' });
    rows.policy = await counted(organizationId, () =>
      hostedConnect(REFUSED_ORGANIZATION_ID, 'gw_next'),
    );
    const storePath = getModelGatewayCredentialStorePath();
    const stop = harness.interceptStoreWrites((path) => {
      if (path === storePath) throw new Error('EIO: i/o error, write');
    });
    try {
      rows.write = await counted(organizationId, () =>
        hostedConnect(organizationId, 'gw_next'),
      );
    } finally {
      stop();
    }
    // An account switch aborts the connect after its re-authorization.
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
    rows.cancelledKey = await harness.readStored(organizationId);
    // An account switch while the save's own re-authorization is in flight:
    // the disposed session discards its response with its own error.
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
    rows.switchedOnSaveKey = await harness.readStored(organizationId);
    // An account switch while the save's write waits in the store's queue:
    // saving over an ownerless store backs it up there first, after the
    // save's own policy check, and the store's account fence then fails.
    const original = await readFile(storePath);
    await writeFile(storePath, JSON.stringify({ version: 1, records: {} }), {
      mode: 0o600,
    });
    const stopSwitching = harness.interceptStoreWrites(async (path) => {
      if (path.includes('.v1-backup-'))
        await harness.useTarget('organization', {
          accountId: 'account-other',
        });
    });
    try {
      rows.switchedInQueue = await counted(organizationId, () =>
        hostedConnect(organizationId, 'gw_next'),
      );
    } finally {
      stopSwitching();
      const directory = dirname(storePath);
      for (const name of await readdir(directory))
        if (name.startsWith(`${basename(storePath)}.v1-backup-`))
          await rm(join(directory, name));
      await writeFile(storePath, original, { mode: 0o600 });
      await harness.useTarget('organization', admin);
    }
    rows.switchedInQueueKey = await harness.readStored(organizationId);
    // An account switch as the store's write starts, on its device-gateway
    // read: its policy check before the queue fails.
    const readDevice = localModelGatewayStore.isLocalModelGatewayOrganizationId;
    let switchOnDeviceRead = false;
    const deviceReadSwitch = jest
      .spyOn(localModelGatewayStore, 'isLocalModelGatewayOrganizationId')
      .mockImplementation(async (id) => {
        if (switchOnDeviceRead) {
          switchOnDeviceRead = false;
          await harness.useTarget('organization', {
            accountId: 'account-other',
          });
        }
        return readDevice(id);
      });
    try {
      rows.switchedAtWrite = await counted(organizationId, () =>
        hostedConnect(
          organizationId,
          'gw_next',
          harness.hostedSession({
            onAuthorized: (call) => {
              // After the save's own re-authorization, the write is next.
              if (call === 3) switchOnDeviceRead = true;
            },
          }),
        ),
      );
    } finally {
      deviceReadSwitch.mockRestore();
      await harness.useTarget('organization', admin);
    }
    rows.switchedAtWriteKey = await harness.readStored(organizationId);
    // The save's own re-authorization refuses: its error passes through.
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

    const device = await harness.useTarget('device');
    await harness.enableDeviceGatewaySettings();
    await typedSave({
      organizationId: device,
      baseUrl: GATEWAY_URL,
      apiKey: SECRET,
    });
    restore = harness.failSecureStorageWrites();
    try {
      rows.deviceStorage = await counted(device, () =>
        deviceConnect(device, 'gw_next'),
      );
    } finally {
      restore();
    }
    // A device store file-read failure on the save's owner read, which secure
    // storage didn't cause; the key is read back afterwards.
    const deviceRead = jest
      .spyOn(localModelGatewayStore, 'isLocalModelGatewayOrganizationId')
      .mockRejectedValueOnce(
        Object.assign(
          new Error("EACCES: permission denied, open 'model-gateway.json'"),
          { code: 'EACCES' },
        ),
      );
    try {
      rows.deviceUnreadable = await counted(device, () =>
        deviceConnect(device, 'gw_next'),
      );
    } finally {
      deviceRead.mockRestore();
    }
    const abort = new AbortController();
    harness.answerNext('models', 'models');
    harness.duringNextModelRequest(() => undefined);
    harness.duringNextModelRequest(() => {
      abort.abort();
    });
    rows.deviceCancelled = await counted(device, () =>
      deviceConnect(device, 'gw_next', abort.signal),
    );

    const key = { apiKey: SECRET, baseUrlAtSave: GATEWAY_URL };
    const failed = {
      error: { code: 'failed', serverCode: 'secure_storage_failed' },
    };
    const storage =
      'GatewayCredentialStorageUnavailableError: Secure storage unavailable';
    const aborted = 'AbortError: This operation was aborted';
    expect(rows).toEqual({
      storage: {
        result: {
          error: { code: 'failed', serverCode: 'secure_storage_unavailable' },
        },
        saves: [failedRun(STORAGE_UNAVAILABLE, storage)],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key,
      },
      policy: {
        result: failed,
        saves: [failedRun(OUTSIDE_POLICY, AUTHORIZATION_REJECTION)],
        modelRequests: 1,
        authorizeRequests: 2,
        writes: 0,
        key,
      },
      write: {
        result: failed,
        saves: [failedRun(WRITE_FAILED, 'Error: EIO: i/o error, write')],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 1,
        key,
      },
      // An account switch aborts the connect: cancelled, and still mapped as a
      // storage failure. Read as the other account, which holds no key; the
      // first keeps its key.
      cancelled: {
        result: failed,
        saves: [failedRun(CANCELLED, aborted)],
        modelRequests: 1,
        authorizeRequests: 2,
        writes: 0,
        key: null,
      },
      cancelledKey: key,
      // Cancelled too; the session's error still reaches the connect's caller.
      switchedOnSave: {
        result: { error: { code: 'uncertain' } },
        saves: [failedRun(CANCELLED, 'SettingsOperationError: uncertain')],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key: null,
      },
      switchedOnSaveKey: key,
      // The switch aborts the connect, so the fence's failure is the
      // cancellation too, with no further probe or write; the fence's error
      // still reaches the connect, as a storage failure.
      switchedInQueue: {
        result: failed,
        saves: [
          failedRun(
            CANCELLED,
            'Error: Gateway account or authorization changed',
          ),
        ],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key: null,
      },
      switchedInQueueKey: key,
      // The same when the store's policy check before its queue sees the
      // switch first.
      switchedAtWrite: {
        result: failed,
        saves: [failedRun(CANCELLED, POLICY_REJECTION)],
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key: null,
      },
      switchedAtWriteKey: key,
      // No save code names a caller's own refusal: internal, cause unchanged.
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
        modelRequests: 2,
        authorizeRequests: 3,
        writes: 0,
        key,
      },
      deviceStorage: {
        result: {
          error: { code: 'failed', serverCode: 'secure_storage_unavailable' },
        },
        saves: [failedRun(STORAGE_UNAVAILABLE, storage)],
        modelRequests: 2,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
      // Internal, with no code; the connect still maps it by class, before
      // the save's own probe.
      deviceUnreadable: {
        result: {
          error: { code: 'failed', serverCode: 'secure_storage_unavailable' },
        },
        saves: [
          failedRun(
            {
              kind: 'internal',
              message: 'The gateway key save failed.',
              retry: { kind: 'never' },
            },
            storage,
          ),
        ],
        modelRequests: 1,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
      deviceCancelled: {
        result: failed,
        saves: [failedRun(CANCELLED, aborted)],
        modelRequests: 2,
        authorizeRequests: 0,
        writes: 0,
        key,
      },
    });
  });
});

describe('gateway key save secret redaction', () => {
  it('never returns, records or reports the key from a save or a connect', async () => {
    // Raw runs and rejections too: their errors' message, stack and cause
    // are what a caller or the reporter could read.
    const outputs: unknown[] = [];
    // Every save's requests, kept across the resets that isolate each save.
    const sent: RecordedRequest[] = [];
    const settings = await import('../ipc/settings');
    const handler = handlers.get(IPC_CHANNELS.modelGatewaySaveCredential);
    if (!handler) throw new Error('Missing gateway save handler');
    const saveRecorded = async (organizationId: string): Promise<void> => {
      const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
      harness.resetRequests();
      const run = await settings.saveModelGatewayCredentialInOrder(input);
      outputs.push(run, describeRun(run));
      sent.push(...harness.requests);
      harness.resetRequests();
      outputs.push(
        await Promise.resolve(handler(event, input)).then(
          (resolved) => ({ resolved }),
          (rejected: unknown) => ({ rejected }),
        ),
      );
      sent.push(...harness.requests);
      harness.resetRequests();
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
    const restore = harness.failSecureStorageWrites();
    try {
      await saveRecorded(personal);
    } finally {
      restore();
    }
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
        // Only an owner or admin connects.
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
      // Saved and not saved, for each connect.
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
    // One probe per save both ways (none for the refused organization), and
    // two per connect.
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

// CAN-9909: a turn's gateway 401 marks the saved key rejected and refreshes
// every key banner through the agent host. The bookkeeping and the push are
// best-effort, so neither replaces the provider's HTTP error; the host is read
// only when there is a change to push, and a missing host still throws.
describe('gateway keys under one owner with several gateways (CAN-10012)', () => {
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
      const record = await gatewayCredentialStore.loadModelGatewayCredential(
        organizationId,
        undefined,
        gatewayId,
      );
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

  /** Each record's slot key and the gateway it names, as the file holds them. */
  async function slots(): Promise<Slot[]> {
    const file = z
      .object({
        version: z.literal(2),
        records: z.record(
          z.string(),
          z.object({ gatewayId: z.string().optional() }),
        ),
      })
      .parse(
        JSON.parse(
          await readFile(getModelGatewayCredentialStorePath(), 'utf8'),
        ),
      );
    return sortedSlots(
      Object.entries(file.records).map(
        ([slot, record]): Slot => [
          z.array(z.string()).parse(JSON.parse(slot)),
          record.gatewayId,
        ],
      ),
    );
  }

  it('keeps IBM Bob and two LiteLLMs at one URL apart: their keys, rejections, default changes and removals', async () => {
    // A fresh key file: keys earlier cases saved say nothing here.
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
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
    // The file keeps version 2: the default in the legacy slot, naming its
    // gateway, and every other gateway in its own slot.
    expect(await slots()).toEqual(
      sortedSlots([
        [[HARNESS_ACCOUNT_ID, organizationId], BOB_GATEWAY_ID],
        [
          [HARNESS_ACCOUNT_ID, organizationId, 'gateway', LITELLM_GATEWAY_ID],
          LITELLM_GATEWAY_ID,
        ],
        [
          [HARNESS_ACCOUNT_ID, organizationId, 'gateway', LITELLM_2_GATEWAY_ID],
          LITELLM_2_GATEWAY_ID,
        ],
      ]),
    );
    // A gateway's key is checked against its own policy, never another's:
    // Bob's URL is no URL of the second LiteLLM.
    expect(
      await saveFor(
        organizationId,
        LITELLM_2_GATEWAY_ID,
        SELF_HOSTED_BOB_URL,
        'gw_wrong_gateway_0123',
        'ibm-bob',
      ),
    ).toEqual({ rejected: 'Error: AI gateway authorization is unavailable' });
    // A 401 from the second LiteLLM marks only its key.
    expect(
      await gatewayCredentialStore.markModelGatewayCredentialRejected(
        organizationId,
        'Gateway returned HTTP 401.',
        undefined,
        undefined,
        LITELLM_2_GATEWAY_ID,
      ),
    ).toBe(true);
    expect(await keys(organizationId)).toEqual({
      default: fresh(BOB_KEY),
      bob: fresh(BOB_KEY),
      litellm: fresh(LITELLM_KEY),
      litellm2: { key: LITELLM_2_KEY, rejected: true },
    });
    // LiteLLM becomes the default: no key moves to another gateway, and
    // saving the new default's key keeps Bob's.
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
    // Removing the second LiteLLM through the settings service deletes its
    // key alone: the remove's follow-up clears it on this computer before
    // the account refresh.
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
  // CAN-10041: another device made a gateway the default. Claiming against
  // the current account files the keys the way older builds read them: the
  // new default's key in the legacy slot, the old default's in its own slot.
  it("moves a new default's key into the legacy slot after moving the old default's key to its own slot", async () => {
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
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
    await gatewayCredentialStore.claimLegacyModelGatewayCredentials(
      await loadCanopyCloudAccount(),
    );
    expect(await slots()).toEqual(
      sortedSlots([
        [[HARNESS_ACCOUNT_ID, organizationId], BOB_GATEWAY_ID],
        [
          [HARNESS_ACCOUNT_ID, organizationId, 'gateway', LITELLM_GATEWAY_ID],
          LITELLM_GATEWAY_ID,
        ],
      ]),
    );
    // Each key still loads for its own gateway, and only for it.
    const fresh = (key: string): unknown => ({ key, rejected: false });
    expect(await keys(organizationId)).toEqual({
      default: fresh(BOB_KEY),
      bob: fresh(BOB_KEY),
      litellm: fresh(LITELLM_KEY),
      litellm2: null,
    });
  });
});

describe("routing one owner's several gateways (CAN-10012)", () => {
  it("sends each gateway's model to its own gateway with its own key and protocol, default first", async () => {
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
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
      // Bob through its Chat Completions adapter, with Bob's key alone.
      bob: {
        gatewayId: BOB_GATEWAY_ID,
        default: false,
        baseUrl: SELF_HOSTED_BOB_URL,
        key: 'gw_route_bob_0123',
        adapter: 'ibm-bob',
      },
      // LiteLLM passthrough; two at one URL keep their own keys.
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
    // Default and helper order: the default gateway first, then the others
    // in list order (decision 9).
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

describe('gateway key rejection from a turn', () => {
  const REJECTED = {
    validated: false,
    lastError: 'Gateway returned HTTP 401.',
  };

  // The desktop runtime installed Electron's hooks; each case starts with no
  // host, and they come back afterwards.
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
    const saved =
      await gatewayCredentialStore.loadModelGatewayCredential(organizationId);
    if (!saved) throw new Error('The saved gateway key did not load');
    return { organizationId, version: saved.updatedAt };
  }

  async function keyState(organizationId: string): Promise<unknown> {
    const record =
      await gatewayCredentialStore.loadModelGatewayCredential(organizationId);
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
    // No host yet: with nothing to push, the host is never read.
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
    // The bookkeeping ran before the composition error surfaced.
    expect(await keyState(noHost.organizationId)).toEqual(REJECTED);
  });
});

// CAN-10597 (G-1): the daemon's gateway custody ports main's slot model into
// core-runtime unchanged in meaning. The same steps run on main's store and
// on the ported model's document, with the owner read from the same account
// entry, and after each the two hold the same slots, the same key per
// gateway and the same rejections. G-2 retires main's copy.
describe('the ported gateway slot model (CAN-10597)', () => {
  const KEYS = {
    bob: 'gw_equiv_bob_0001',
    litellm: 'gw_equiv_litellm_0001',
    litellm2: 'gw_equiv_litellm2_0001',
    litellm2Again: 'gw_equiv_litellm2_0002',
    staged: 'gw_equiv_staged_0001',
  };
  const STAGED_URL = 'https://staged.example.test';

  async function owner(): Promise<ModelGatewayOwnerFields | null> {
    const read = await readCanopyCloudAccountWithStatus();
    if (read.status !== 'ok' || !read.entry) return null;
    const record = readCloudAccountRecord(
      JSON.parse(JSON.stringify(read.entry)),
    );
    return record ? modelGatewayOwnerFields(record) : null;
  }

  /** Main's file as slots: each key's owner, gateway, URL and rejection. */
  async function mainSlots(): Promise<unknown> {
    const file = z
      .object({
        records: z.record(
          z.string(),
          z.object({
            accountId: z.string(),
            organizationId: z.string(),
            baseUrlAtSave: z.string(),
            gatewayId: z.string().optional(),
            lastError: z.string().optional(),
          }),
        ),
      })
      .parse(
        JSON.parse(
          await readFile(getModelGatewayCredentialStorePath(), 'utf8'),
        ),
      );
    return Object.fromEntries(
      Object.entries(file.records).map(([key, record]) => [
        key,
        {
          accountId: record.accountId,
          organizationId: record.organizationId,
          baseUrlAtSave: record.baseUrlAtSave,
          gatewayId: record.gatewayId,
          rejected: record.lastError !== undefined,
        },
      ]),
    );
  }
  function portedSlots(document: ModelGatewayDocument): unknown {
    return Object.fromEntries(
      Object.entries(document.records).map(([key, record]) => [
        key,
        {
          accountId: record.accountId,
          organizationId: record.organizationId,
          baseUrlAtSave: record.baseUrlAtSave,
          gatewayId: record.gatewayId,
          rejected: record.lastError !== undefined,
        },
      ]),
    );
  }
  /** Each gateway's key as main's load and the ported pick select it. */
  async function keysBothWays(
    document: ModelGatewayDocument,
    organizationId: string,
  ): Promise<{ main: unknown; ported: unknown }> {
    const fields = await owner();
    const main: Record<string, string | null> = {};
    const ported: Record<string, string | null> = {};
    for (const gatewayId of [
      undefined,
      BOB_GATEWAY_ID,
      LITELLM_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
    ]) {
      const name = gatewayId ?? 'default';
      main[name] =
        (
          await gatewayCredentialStore.loadModelGatewayCredential(
            organizationId,
            undefined,
            gatewayId,
          )
        )?.apiKey ?? null;
      const slot = resolveModelGatewayCredentialOwner(
        fields,
        organizationId,
        undefined,
        gatewayId,
      );
      const endpoint = configuredModelGatewayBaseUrl(
        fields,
        organizationId,
        gatewayId,
      );
      ported[name] = slot
        ? (pickModelGatewayRecord(
            document,
            organizationId,
            slot,
            endpoint ?? null,
          )?.record.apiKey ?? null)
        : null;
    }
    return { main, ported };
  }

  it('holds the same slots and keys as main through several gateways at one URL, a default change, a rejection, claim-legacy and a removal', async () => {
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
    const document = emptyModelGatewayDocument();
    const organizationId = await harness.useGatewayList([
      LITELLM_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
      BOB_GATEWAY_ID,
    ]);
    async function save(
      gatewayId: string,
      baseUrlAtSave: string,
      apiKey: string,
    ): Promise<void> {
      await gatewayCredentialStore.saveModelGatewayCredential({
        organizationId,
        gatewayId,
        baseUrlAtSave,
        apiKey,
        validated: true,
      });
      const slot = resolveModelGatewayCredentialOwner(
        await owner(),
        organizationId,
        baseUrlAtSave,
        gatewayId,
      );
      if (!slot) throw new Error('The ported owner check refused the save');
      applyModelGatewaySave(
        document,
        slot,
        { organizationId, apiKey, baseUrlAtSave, validated: true },
        new Date(),
      );
    }
    const same = async (): Promise<void> => {
      expect(portedSlots(document)).toEqual(await mainSlots());
      const keys = await keysBothWays(document, organizationId);
      expect(keys.ported).toEqual(keys.main);
    };

    await save(LITELLM_GATEWAY_ID, GATEWAY_URL, KEYS.litellm);
    await save(LITELLM_2_GATEWAY_ID, GATEWAY_URL, KEYS.litellm2);
    await save(BOB_GATEWAY_ID, SELF_HOSTED_BOB_URL, KEYS.bob);
    await same();
    expect((await keysBothWays(document, organizationId)).main).toEqual({
      default: KEYS.litellm,
      [BOB_GATEWAY_ID]: KEYS.bob,
      [LITELLM_GATEWAY_ID]: KEYS.litellm,
      [LITELLM_2_GATEWAY_ID]: KEYS.litellm2,
    });

    // A 401 for the second LiteLLM marks only its key, both ways.
    const mainVersion = (
      await gatewayCredentialStore.loadModelGatewayCredential(
        organizationId,
        undefined,
        LITELLM_2_GATEWAY_ID,
      )
    )?.updatedAt;
    await gatewayCredentialStore.markModelGatewayCredentialRejected(
      organizationId,
      'Gateway returned HTTP 401.',
      mainVersion,
      HARNESS_ACCOUNT_ID,
      LITELLM_2_GATEWAY_ID,
    );
    const fields = await owner();
    const slot = resolveModelGatewayCredentialOwner(
      fields,
      organizationId,
      undefined,
      LITELLM_2_GATEWAY_ID,
    );
    const picked = slot
      ? pickModelGatewayRecord(document, organizationId, slot, GATEWAY_URL)
      : undefined;
    if (!picked) throw new Error('No ported key to reject');
    expect(
      applyModelGatewayRejection(
        document.records,
        {
          accountId: HARNESS_ACCOUNT_ID,
          organizationId,
          gatewayId: modelGatewayRecordGatewayId(picked.key, picked.record),
          endpoint: GATEWAY_URL,
          credentialVersion: picked.record.updatedAt,
        },
        new Date(),
      ),
    ).toBe(true);
    expect(portedSlots(document)).toEqual(await mainSlots());

    // The second LiteLLM becomes the default. Claim-legacy, run before any
    // other save, moves the old default's key to its own slot and the new
    // default's into the legacy slot, the same way on both sides.
    await harness.useGatewayList([
      LITELLM_2_GATEWAY_ID,
      LITELLM_GATEWAY_ID,
      BOB_GATEWAY_ID,
    ]);
    const claim = async (): Promise<boolean> => {
      const claimedFields = await owner();
      const current = await readCanopyCloudAccountWithStatus();
      await gatewayCredentialStore.claimLegacyModelGatewayCredentials(
        current.status === 'ok' ? current.entry : null,
      );
      return applyModelGatewayClaimLegacy(document, claimedFields);
    };
    expect(await claim()).toBe(true);
    await same();
    const legacySlot = JSON.stringify([HARNESS_ACCOUNT_ID, organizationId]);
    const ownSlot = (gatewayId: string): string =>
      JSON.stringify([
        HARNESS_ACCOUNT_ID,
        organizationId,
        'gateway',
        gatewayId,
      ]);
    const slotGateways = z
      .record(
        z.string(),
        z.object({ gatewayId: z.string().optional(), rejected: z.boolean() }),
      )
      .parse(await mainSlots());
    expect(slotGateways).toEqual({
      [legacySlot]: { gatewayId: LITELLM_2_GATEWAY_ID, rejected: true },
      [ownSlot(LITELLM_GATEWAY_ID)]: {
        gatewayId: LITELLM_GATEWAY_ID,
        rejected: false,
      },
      [ownSlot(BOB_GATEWAY_ID)]: { gatewayId: BOB_GATEWAY_ID, rejected: false },
    });
    // Both moved keys still resolve for their own gateways, both ways.
    expect(await keysBothWays(document, organizationId)).toEqual({
      main: {
        default: KEYS.litellm2,
        [BOB_GATEWAY_ID]: KEYS.bob,
        [LITELLM_GATEWAY_ID]: KEYS.litellm,
        [LITELLM_2_GATEWAY_ID]: KEYS.litellm2,
      },
      ported: {
        default: KEYS.litellm2,
        [BOB_GATEWAY_ID]: KEYS.bob,
        [LITELLM_GATEWAY_ID]: KEYS.litellm,
        [LITELLM_2_GATEWAY_ID]: KEYS.litellm2,
      },
    });
    // The new default's next key replaces its legacy-slot key.
    await save(LITELLM_2_GATEWAY_ID, GATEWAY_URL, KEYS.litellm2Again);
    await same();

    // Claim-legacy changes nothing once every legacy key names its gateway.
    expect(await claim()).toBe(false);
    await same();
    expect(
      listModelGatewayIds(document, HARNESS_ACCOUNT_ID, organizationId),
    ).toEqual(
      expect.arrayContaining(
        await gatewayCredentialStore.listModelGatewayCredentialGatewayIds(
          HARNESS_ACCOUNT_ID,
          organizationId,
        ),
      ),
    );

    // Bob is removed from the organization: only its keys go.
    await harness.useGatewayList([LITELLM_2_GATEWAY_ID, LITELLM_GATEWAY_ID]);
    await expect(
      gatewayCredentialStore.clearModelGatewayCredentialsForRemovedGateway({
        accountId: HARNESS_ACCOUNT_ID,
        organizationId,
        gatewayId: BOB_GATEWAY_ID,
      }),
    ).resolves.toBe(true);
    expect(
      applyModelGatewayClearForRemovedGateway(document, await owner(), {
        accountId: HARNESS_ACCOUNT_ID,
        organizationId,
        gatewayId: BOB_GATEWAY_ID,
      }),
    ).toBe(true);
    await same();

    // One gateway's clear leaves the other's key.
    await expect(
      gatewayCredentialStore.clearModelGatewayCredential(
        organizationId,
        HARNESS_ACCOUNT_ID,
        LITELLM_GATEWAY_ID,
      ),
    ).resolves.toBe('cleared');
    const clearOwner = resolveModelGatewayCredentialOwner(
      await owner(),
      organizationId,
    );
    if (!clearOwner)
      throw new Error('The ported owner check refused the clear');
    expect(
      applyModelGatewayClear(
        document,
        clearOwner,
        organizationId,
        LITELLM_GATEWAY_ID,
      ),
    ).toBe(true);
    await same();
  });

  it("computes the device gateway's revision and config as main does, so either's revision fences the other's update", async () => {
    await harness.useTarget('device');
    const organizationId =
      await localModelGatewayStore.getLocalModelGatewayOrganizationId();
    const existing = await localModelGatewayStore.readLocalModelGateway();
    const document = emptyLocalModelGatewayDocument(organizationId);
    // Start the ported copy where main's is: an earlier case may have saved one.
    if (existing)
      applyLocalModelGatewayUpdate(document, {
        expectedOrganizationId: organizationId,
        expectedRevision: 'absent',
        displayName: existing.displayName,
        baseUrl: existing.baseUrl,
        kind: await localModelGatewayStore.readLocalModelGatewayKind(),
        models: existing.models,
        enabled: existing.enabled,
        onlyThisGateway: existing.onlyThisGateway,
        promptCachePassthrough: existing.promptCachePassthrough,
      });
    expect(projectLocalModelGatewayConfig(document)).toEqual(existing);
    for (const patch of [
      { baseUrl: SELF_HOSTED_BOB_URL, kind: 'ibm-bob' as const },
      { displayName: '  Device gateway  ' },
      { baseUrl: GATEWAY_URL },
      { promptCachePassthrough: false, onlyThisGateway: true },
    ]) {
      const revision =
        (await localModelGatewayStore.readLocalModelGateway())?.revision ??
        'absent';
      const main = await localModelGatewayStore.updateLocalModelGateway({
        expectedOrganizationId: organizationId,
        expectedRevision: revision,
        ...patch,
      });
      const ported = applyLocalModelGatewayUpdate(document, {
        expectedOrganizationId: organizationId,
        expectedRevision: revision,
        ...patch,
      });
      expect(ported).toEqual(main);
    }
  });

  it('stages a key for a new endpoint beside the active one, as main does', async () => {
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
    const document = emptyModelGatewayDocument();
    // An admin may save a key for a URL its policy doesn't name yet.
    const organizationId = await harness.useTarget('organization', {
      role: 'ADMIN',
    });
    for (const [baseUrlAtSave, apiKey] of [
      [GATEWAY_URL, KEYS.litellm],
      [STAGED_URL, KEYS.staged],
      [GATEWAY_URL, KEYS.litellm2],
    ] as const) {
      await gatewayCredentialStore.saveModelGatewayCredential({
        organizationId,
        baseUrlAtSave,
        apiKey,
      });
      const slot = resolveModelGatewayCredentialOwner(
        await owner(),
        organizationId,
        baseUrlAtSave,
      );
      if (!slot) throw new Error('The ported owner check refused the save');
      applyModelGatewaySave(
        document,
        slot,
        { organizationId, apiKey, baseUrlAtSave },
        new Date(),
      );
      expect(portedSlots(document)).toEqual(await mainSlots());
    }
    expect(Object.keys(document.records)).toHaveLength(2);
    const slot = resolveModelGatewayCredentialOwner(
      await owner(),
      organizationId,
      STAGED_URL,
    );
    expect(
      slot &&
        pickModelGatewayRecord(document, organizationId, slot, STAGED_URL)
          ?.record.apiKey,
    ).toBe(
      (
        await gatewayCredentialStore.loadModelGatewayCredential(
          organizationId,
          STAGED_URL,
        )
      )?.apiKey,
    );
  });

  it("orders each slot's saves as main does, so another slot's save never moves the time adoption compares (CAN-10670)", async () => {
    await rm(getModelGatewayCredentialStorePath(), { force: true });
    gatewayCredentialStore.resetModelGatewayCredentialStoreForTests();
    const document = emptyModelGatewayDocument();
    const organizationId = await harness.useGatewayList([
      LITELLM_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
    ]);
    const start = Date.parse('2026-12-20T12:00:00.000Z');
    /** Main's save time for the gateway's key, read from its file. */
    async function mainSavedAt(gatewayId: string): Promise<string | undefined> {
      const file = z
        .object({
          records: z.record(
            z.string(),
            z.object({
              updatedAt: z.string(),
              gatewayId: z.string().optional(),
            }),
          ),
        })
        .parse(
          JSON.parse(
            await readFile(getModelGatewayCredentialStorePath(), 'utf8'),
          ),
        );
      return Object.values(file.records).find(
        (record) => record.gatewayId === gatewayId,
      )?.updatedAt;
    }
    async function saveAt(
      at: number,
      gatewayId: string,
      apiKey: string,
    ): Promise<void> {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(at);
      try {
        await gatewayCredentialStore.saveModelGatewayCredential({
          organizationId,
          gatewayId,
          baseUrlAtSave: GATEWAY_URL,
          apiKey,
        });
      } finally {
        clock.mockRestore();
      }
      const slot = resolveModelGatewayCredentialOwner(
        await owner(),
        organizationId,
        GATEWAY_URL,
        gatewayId,
      );
      if (!slot) throw new Error('The ported owner check refused the save');
      applyModelGatewaySave(
        document,
        slot,
        { organizationId, apiKey, baseUrlAtSave: GATEWAY_URL },
        new Date(at),
      );
    }
    const portedRecord = (gatewayId: string): ModelGatewayRecord | undefined =>
      Object.values(document.records).find(
        (record) => record.gatewayId === gatewayId,
      );

    // One gateway's key saved while the clock ran an hour ahead, then the
    // other's back on time, then the first's again.
    await saveAt(start + 3_600_000, LITELLM_GATEWAY_ID, KEYS.litellm);
    await saveAt(start + 60_000, LITELLM_2_GATEWAY_ID, KEYS.litellm2);
    const second = portedRecord(LITELLM_2_GATEWAY_ID);
    // The ported credential version comes after every version the document
    // held; the save time is main's, the slot's own.
    expect(Date.parse(second?.updatedAt ?? '')).toBeGreaterThan(
      start + 3_600_000,
    );
    expect(second?.savedAt).toBe(await mainSavedAt(LITELLM_2_GATEWAY_ID));
    expect(second?.savedAt).toBe(new Date(start + 60_000).toISOString());
    await saveAt(start + 120_000, LITELLM_GATEWAY_ID, KEYS.litellm2Again);
    expect(portedRecord(LITELLM_GATEWAY_ID)?.savedAt).toBe(
      await mainSavedAt(LITELLM_GATEWAY_ID),
    );
    expect(portedSlots(document)).toEqual(await mainSlots());
  });

  it("stamps a device key with main's save time, never the version mark a cleared key left (CAN-10670)", async () => {
    await harness.useTarget('device');
    const document = emptyLocalModelGatewayDocument(
      await localModelGatewayStore.getLocalModelGatewayOrganizationId(),
    );
    const start = Date.parse('2026-12-20T12:00:00.000Z');
    async function saveAt(at: number, apiKey: string): Promise<void> {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(at);
      try {
        await localModelGatewayStore.saveLocalModelGatewayCredential({
          apiKey,
          baseUrlAtSave: GATEWAY_URL,
        });
      } finally {
        clock.mockRestore();
      }
      applyLocalModelGatewaySave(
        document,
        { apiKey, baseUrlAtSave: GATEWAY_URL },
        new Date(at),
      );
    }
    // A key saved while the clock ran an hour ahead, cleared, then another
    // back on time.
    await saveAt(start, '');
    await saveAt(start + 3_600_000, KEYS.litellm);
    await saveAt(start + 3_600_000, '');
    await saveAt(start + 60_000, KEYS.litellm2);
    const main =
      await localModelGatewayStore.readLocalModelGatewayCredentialCiphertext(
        GATEWAY_URL,
      );
    const ported = localModelGatewayCredentialFor(document, GATEWAY_URL);
    expect(ported?.record.savedAt).toBe(main?.updatedAt);
    expect(ported?.record.savedAt).toBe(new Date(start + 60_000).toISOString());
    // Its credential version stays after the cleared key's.
    expect(Date.parse(ported?.record.updatedAt ?? '')).toBeGreaterThan(
      start + 3_600_000,
    );
  });

  it('writes a device URL with repeated /v1 segments as main does and reads it as written: the same update, the same key endpoint, neither normalized again (CAN-10670)', async () => {
    await harness.useTarget('device');
    const organizationId =
      await localModelGatewayStore.getLocalModelGatewayOrganizationId();
    const document = emptyLocalModelGatewayDocument(organizationId);
    const typed = `${GATEWAY_URL}/v1/v1/v1`;
    // Every field set, so either copy's earlier state leaves no trace.
    const patch = {
      expectedOrganizationId: organizationId,
      baseUrl: typed,
      kind: null,
      displayName: null,
      models: [],
      enabled: false,
      onlyThisGateway: false,
      promptCachePassthrough: true,
    };
    const main = await localModelGatewayStore.updateLocalModelGateway({
      ...patch,
      expectedRevision:
        (await localModelGatewayStore.readLocalModelGateway())?.revision ??
        'absent',
    });
    const ported = applyLocalModelGatewayUpdate(document, {
      ...patch,
      expectedRevision: localModelGatewayRevision(document),
    });
    expect(ported).toEqual(main);
    // Main's IPC normalizes the typed URL once before its store does.
    const baseUrlAtSave = `${GATEWAY_URL}/v1/v1`;
    await localModelGatewayStore.saveLocalModelGatewayCredential({
      apiKey: KEYS.litellm,
      baseUrlAtSave,
    });
    applyLocalModelGatewaySave(
      document,
      { apiKey: KEYS.litellm, baseUrlAtSave },
      new Date(),
    );
    const file = z
      .object({
        config: z.unknown(),
        credentials: z.record(
          z.string(),
          z.object({ baseUrlAtSave: z.string() }),
        ),
      })
      .parse(
        JSON.parse(await readFile(getLocalModelGatewayStorePath(), 'utf8')),
      );
    // The daemon reads its record as written, as main holds its own until a
    // restart, whose read strips one more /v1 (a deliberate divergence).
    const read = parseLocalModelGatewayDocument(
      encodeLocalModelGatewayDocument(document),
    );
    expect(read?.config).toEqual(file.config);
    const endpoint = main.baseUrl ?? '';
    expect(localModelGatewayCredentialFor(read ?? document)).toMatchObject({
      endpoint,
      record: { baseUrlAtSave: file.credentials[endpoint]?.baseUrlAtSave },
    });
    expect(file.credentials[endpoint]?.baseUrlAtSave).toBe(endpoint);
  });
});

describe('gateway key read (CAN-10596)', () => {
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

  // prefix…last4 would show all or most of a short key, so its tail stays hidden.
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

// CAN-10598 (G-2b): main's custody access module and its seed readers.
registerModelGatewayCustodyAccessSuite();

// CAN-10598 (G-2c): main's gateway key callers with the const on.
let ownedCustodySpy: jest.SpyInstance | null = null;
registerModelGatewayCustodyCallersSuite({
  harness: () => harness,
  // A spy on the real export, not a module mock: an instantiated mock would
  // shadow the G-2b suite's isolated jest.doMock of the same module.
  setOwnedCustody: (on) => {
    ownedCustodySpy?.mockRestore();
    ownedCustodySpy = on
      ? jest
          .spyOn(ownedCustody, 'MODEL_GATEWAY_OWNED_CUSTODY', 'get')
          .mockReturnValue(true)
      : null;
  },
  setValidatePort: (wrap) => {
    wrapGatewayPort = wrap;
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
