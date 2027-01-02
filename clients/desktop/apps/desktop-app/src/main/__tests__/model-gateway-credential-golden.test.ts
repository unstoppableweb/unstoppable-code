import { standIn } from '@canopy/core-runtime/platform/testing';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AiGatewayAction } from '@canopy/agent-actions';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import {
  AgentHostHooksNotConfiguredError,
  agentHostHooks,
  configureAgentHostHooks,
  resetAgentHostHooksForTests,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/daemon';
import { createCredentialValidateHandler } from '@canopy/core-runtime/node/github';
import {
  encodeModelGatewayDocument,
  gatewayUrlFingerprint,
  modelGatewayCredentialKey,
  type ModelGatewayCustody,
  type ModelGatewayCustodyFailure,
} from '@canopy/core-runtime/node/vault';
import type * as Instrumentation from '@canopy/desktop-instrumentation/node';
import { listOrgGatewayModelsForOrganization } from '@canopy/desktop-shared/lib/org-model-gateway';
import { AI_GATEWAY_MODELS, IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  orgGatewayModelId,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  VAULT_EXECUTION_READ_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import type { GatewayModelEntry } from '@canopy/protocol/llm-gateway';
import { GATEWAY_VALIDATE_REVISION } from '@canopy/protocol/model-gateway/discovery';
import { SettingsOperationError } from '@canopy/protocol/settings';
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  BOB_GATEWAY_ID,
  GATEWAY_URL,
  HARNESS_ACCOUNT_ID,
  IBM_BOB_MODEL_INFO_PATH,
  IBM_BOB_URL,
  LITELLM_2_GATEWAY_ID,
  LITELLM_GATEWAY_ID,
  ORGANIZATION_ID,
  REFUSED_ORGANIZATION_ID,
  SELF_HOSTED_BOB_URL,
  installModelGatewayHarness,
  type ModelGatewayHarness,
} from './helpers/model-gateway-credential-harness';
import { createDaemonEgressPolicy } from '../../../../core-daemon/src/egress-policy';
import { createDaemonGatewayValidationPort } from '../../../../core-daemon/src/gateway-credential-validation';
import { isGatewayValidateBlocked } from '../../../../core-daemon/src/integration-credential-validate';
import { createDaemonModelGatewayCustodyModule } from '../../../../core-daemon/src/integration-model-gateway-custody';
import {
  gatewayEgressDecision,
  type GatewayEgressDecision,
} from '../../../../core-daemon/src/model-gateway-egress';
import { createModelGatewayProbe } from '../../../../core-daemon/src/model-gateway-probe';
import {
  seed,
  subject,
} from '../../../../../packages/core-runtime/src/node/vault/repository/__tests__/model-gateway-custody-suite';
import { executeDesktopAiGateway } from '../agent-actions/desktop-ai-gateway';
import * as routing from '../agents/ai-credits-routing';
import * as prompts from '../approvals/prompt-bridge';
import * as gatewayRoute from '../canopy-runtime/daemon-gateway-validation-route';
import {
  ModelGatewayCustodyUnavailableError,
  resetModelGatewayCustodyAccessForTests,
  setModelGatewayCustodyRouteForTests,
  type ModelGatewayCustodyClient,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import * as linearTokenRoute from '../canopy-runtime/daemon-linear-token-route';
import * as callers from '../canopy-runtime/model-gateway-custody-callers';
import { getFeatureFlagService } from '../feature-flags';
import * as settings from '../ipc/settings';
import { registerLocalModelGatewayHandlers } from '../ipc/local-model-gateway';
import * as accountStore from '../lib/canopy-cloud-account-store';
import * as gitHubPatEnv from '../lib/github-pat-env';
import * as gitHubPatSave from '../lib/github-pat-save';
import { SecureStorageOperationError } from '../lib/secure-storage-policy';
import { startModelGatewayStaleKeyCleanup } from '../lib/model-gateway-stale-key-cleanup';
import {
  refreshPersonalGatewayKey,
  setCurrentModelGatewayAccount,
} from '../lib/model-gateway-state';
import { getAccountOrganizationSettingsService } from '../services/account-organization-settings-host';
import { createSettingsWriteFollowUps } from '../services/account-organization-settings-orchestration';
import { connectDesktopGateway } from '../services/ai-gateway-settings';
import * as migration from '../services/local-model-gateway-migration';
import {
  DESKTOP_IPC_CALLER,
  openDesktopCredentialRuntime,
  type DesktopCredentialRuntime,
} from './helpers/credential-validate-harness';
import { secretPaths } from './helpers/secret-evidence';
import { registerModelGatewayCustodyAccessSuite } from './model-gateway-custody-access-suite';
import { registerModelGatewayCustodyCallersSuite } from './model-gateway-custody-callers-suite';

const containing = (text: string): unknown => expect.stringContaining(text);

const mockReports: unknown[] = [];
jest.mock('../lib/github-pat-env', () => ({
  initializeGitHubPatEnvRuntime: jest.fn(),
  invalidateGitHubPatEnvCache: jest.fn(),
}));
jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<typeof Instrumentation>(
    '@canopy/desktop-instrumentation/node',
  ),
  reportMainAppError: (...args: unknown[]): void => {
    mockReports.push(args);
  },
}));
jest.setTimeout(30_000);

const SECRET = 'gw_live_secret_0123456789';
const OTHER_URL = 'https://other-gateway.example.test';
const DEVICE_ID = '5b0f4a42-0d2e-4f64-9b7d-2b1c5e9a7d10';
const TARGETS = ['organization', 'personal', 'device'] as const;
const SAVE = 'core.integration.modelGatewayCredential.save';
const LEASE = 'core.integration.modelGateway.credential.lease';
const STATUS = 'core.integration.modelGateway.credential.status';
const NO_KEY = 'Add your AI gateway key in Providers before sending.';
const REFUSED = 'The gateway rejected this API key.';
const UNREACHABLE = 'Unable to reach the AI gateway.';
const NOT_ALLOWED = { rejected: 'AI gateway authorization is unavailable' };
const LOCKED = { rejected: 'Secure storage unavailable' };
const shortCode = (code = 'internal'): string => code.split('.').pop() ?? code;
const UNCONFIRMED = shortCode(CANOPY_OUTCOME_UNKNOWN_CODE);
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:model-gateway-custody',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [
    CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
    VAULT_EXECUTION_READ_GRANT,
    'core.integration.write',
  ],
};

interface Daemon {
  onAuthorization?: () => void;
  failure: ModelGatewayCustodyFailure | null;
  deviceUnreadable: boolean;
  writesFail: boolean;
  behind: boolean;
  catchesUp: boolean;
  offline: boolean;
  policyUnavailable: boolean;
  saveReply: 'lost' | 'restarted' | 'unconfirmed' | null;
  afterLease: (() => Promise<unknown>) | null;
  blocks: (url: string, configured: boolean) => Promise<boolean>;
  probeEgress?: (url: string) => Promise<GatewayEgressDecision>;
  probe?: (params: unknown) => Promise<unknown>;
}
const healthy = (): Daemon => ({
  failure: null,
  deviceUnreadable: false,
  writesFail: false,
  behind: false,
  catchesUp: true,
  offline: false,
  policyUnavailable: false,
  saveReply: null,
  afterLease: null,
  blocks: () => Promise.resolve(false),
});

let harness: ModelGatewayHarness;
let runtime: DesktopCredentialRuntime;
let daemon: Daemon;
let custody: ModelGatewayCustody;
let target: Awaited<ReturnType<typeof subject>>;
let sent: string[];
let admissions: number;
let published: string[];
let composed: AgentHostHooks | undefined;
const cleanups: (() => void)[] = [];
const rejections: unknown[] = [];
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const readAccount = accountStore.readCanopyCloudAccountWithStatus;
const connectValidation = jest.fn<
  ReturnType<
    NonNullable<Parameters<typeof gatewayRoute.validateGatewayOnDaemon>[2]>
  >,
  []
>();

async function startDaemon(): Promise<void> {
  target = await subject({
    deviceOrganizationId: DEVICE_ID,
    faults: {
      beforeWrite: () => {
        if (daemon.writesFail) throw new Error('The vault write failed');
      },
    },
  });
  custody = new Proxy(
    { ...target.custody },
    {
      get: (held, name): unknown => {
        const run: unknown = Reflect.get(held, name);
        if (typeof run !== 'function' || name === 'onChange') return run;
        return async (...args: unknown[]): Promise<unknown> => {
          if (name === 'readDevice' && daemon.deviceUnreadable)
            return { kind: 'storageUnavailable' };
          if (daemon.failure) return daemon.failure;
          if (!daemon.behind) {
            const read = await readAccount();
            target.cloud.record =
              read.status === 'ok' && read.entry
                ? readCloudAccountRecord(JSON.parse(JSON.stringify(read.entry)))
                : null;
          }
          const answer: unknown = await Reflect.apply(run, held, args);
          return answer;
        };
      },
    },
  );
  const module = createDaemonModelGatewayCustodyModule({
    custody,
    probe: createModelGatewayProbe({ send: (...args) => fetch(...args) }),
    blockedByEgress: (url): Promise<GatewayEgressDecision> =>
      daemon.probeEgress?.(url) ?? Promise.resolve((): boolean => false),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  });
  daemon.probe = (params): Promise<unknown> =>
    dispatcher.instruction(
      'core.integration.modelGateway.credential.probe',
      params,
      { caller: CALLER },
    );
  let epoch = 1;
  type Sent = Partial<CanopyInstructionOptions> | undefined;
  const client = {
    query: async (
      name: string,
      params: unknown,
      options: Sent,
    ): Promise<unknown> => {
      sent.push(name);
      const answer = await dispatcher.query(name, params, {
        ...options,
        caller: CALLER,
      });
      const after = name === LEASE ? daemon.afterLease : null;
      if (after) daemon.afterLease = null;
      await after?.();
      return answer;
    },
    instruction: async (
      name: string,
      params: unknown,
      options: Sent,
    ): Promise<unknown> => {
      sent.push(name);
      const answer = await dispatcher.instruction(name, params, {
        ...options,
        caller: CALLER,
      });
      const reply = name === SAVE ? daemon.saveReply : null;
      if (reply) daemon.saveReply = null;
      if (reply === 'restarted') epoch += 1;
      if (reply === 'unconfirmed')
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: CANOPY_OUTCOME_UNKNOWN_CODE,
          message: 'The operation may have completed.',
          retry: { kind: 'never' },
        });
      if (reply) throw new ModelGatewayCustodyUnavailableError();
      return answer;
    },
    get identity(): object {
      return { runtimeId: 'runtime', daemonEpoch: `epoch-${epoch}` };
    },
    openStream: (): Promise<unknown> => {
      const frames = new Set<(frame: unknown) => void>();
      const close = target.custody.onChange(({ family }) => {
        for (const frame of frames) frame({ kind: 'item', item: { family } });
      });
      return Promise.resolve({
        onFrame: (listener: (frame: unknown) => void): (() => void) => {
          frames.add(listener);
          return () => frames.delete(listener);
        },
        close,
      });
    },
    manifest: { has: (): boolean => true },
  };
  setModelGatewayCustodyRouteForTests({
    client: () =>
      daemon.offline
        ? Promise.reject(new Error('The daemon is not running'))
        : Promise.resolve(standIn<ModelGatewayCustodyClient>(client)),
    isLatched: () => false,
    credentialRoute: { seedFamily: () => Promise.resolve() },
    admission: () => {
      admissions += 1;
      if (daemon.catchesUp) daemon.behind = false;
      return Promise.resolve(daemon.catchesUp);
    },
  });
  connectValidation.mockReset().mockResolvedValue({
    revision: GATEWAY_VALIDATE_REVISION,
    validate: async (params, signal): Promise<unknown> => {
      const port = createDaemonGatewayValidationPort(
        {
          readAccount: async () => {
            const read = await readAccount();
            if (read.status !== 'ok') throw new Error('Locked');
            return {
              kind: 'ok',
              record: readCloudAccountRecord(read.entry),
              credentialGeneration: 1,
              sessionExpired: false,
              ...(daemon.policyUnavailable && { policyUnavailable: true }),
            };
          },
          readDeviceFile: () => Promise.resolve(null),
          isBlocked: (url, configured) => daemon.blocks(url, configured),
          send: fetch,
          custody: {
            served: true,
            authorize: (input): ReturnType<typeof custody.authorize> => {
              const pending = custody.authorize(input);
              daemon.onAuthorization?.();
              return pending;
            },
            readDevice: () => custody.readDevice(),
            probe: (input, probeSignal) =>
              dispatcher.instruction(
                'core.integration.modelGateway.credential.probe',
                input,
                { caller: CALLER, signal: probeSignal },
              ),
          },
        },
        params.provisionalDeviceOrganizationId,
      );
      try {
        return await createCredentialValidateHandler({ modelGateway: port })(
          params,
          {
            caller: DESKTOP_IPC_CALLER,
            signal,
            requestId: 'gateway',
            metadata: {},
          },
        );
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new CanopyClientError(error.payload)
          : error;
      }
    },
  });
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing ${channel} handler`);
  const event = standIn<IpcMainInvokeEvent>({
    sender: { isDestroyed: (): boolean => false, send: (): void => undefined },
  });
  return await handler(event, ...args);
}
const anyString: unknown = expect.any(String);
const outcomeOf = (run: Promise<unknown>): Promise<unknown> =>
  run.catch((error: unknown) => {
    rejections.push(error);
    const text = error instanceof Error ? error.message : String(error);
    const legacy = /"legacy":"(?:\w+: )?([^"]+)"/.exec(text)?.[1];
    return { rejected: legacy ?? text };
  });
const validate = (
  organizationId: unknown,
  baseUrl: unknown = GATEWAY_URL,
  apiKey: unknown = SECRET,
): Promise<unknown> =>
  outcomeOf(
    invoke(IPC_CHANNELS.modelGatewayValidateCredential, {
      organizationId,
      baseUrl,
      apiKey,
    }),
  );
const saveFromSettings = (input: object): Promise<unknown> =>
  outcomeOf(
    invoke(IPC_CHANNELS.modelGatewaySaveCredential, {
      baseUrl: GATEWAY_URL,
      apiKey: SECRET,
      ...input,
    }),
  );
async function save(
  organizationId: string,
  apiKey = SECRET,
  input: Partial<
    Parameters<typeof settings.saveModelGatewayCredentialInOrder>[0]
  > = {},
  options: Parameters<
    typeof settings.saveModelGatewayCredentialInOrder
  >[1] = {},
): Promise<string> {
  const { outcome, legacy } = await settings.saveModelGatewayCredentialInOrder(
    { organizationId, baseUrl: GATEWAY_URL, apiKey, ...input },
    options,
  );
  if (input.gatewayId === undefined && input.kind === undefined)
    expect(outcome).not.toBeNull();
  if (!outcome)
    return 'value' in legacy && legacy.value.valid ? 'saved' : 'refused';
  if (outcome.ok) {
    const { result } = outcome;
    if (result.action === 'saved') {
      expect(result).toEqual({
        organizationId,
        action: 'saved',
        validation: { valid: true },
      });
      expect(legacy).toEqual({ value: { valid: true, error: null } });
    } else if (result.action === 'cleared') {
      expect(result).toEqual({ organizationId, action: 'cleared' });
      expect(legacy).toEqual({ value: { valid: false, error: null } });
    }
  } else {
    const code = shortCode(outcome.error.code);
    if (
      [
        'notSeeded',
        'notServed',
        'storageUnavailable',
        'accountChanged',
        'outsideAccountPolicy',
        'writeFailed',
      ].includes(code)
    ) {
      const namespace =
        code === 'notSeeded' || code === 'notServed'
          ? 'modelGateway'
          : 'modelGatewayCredential';
      expect(outcome.error.code).toBe(`core.integration.${namespace}.${code}`);
      if (code === 'outsideAccountPolicy')
        expect(outcome.error.kind).toBe('permission_denied');
      const error: unknown = expect.any(Error);
      expect(legacy).toMatchObject({ error });
    }
  }
  return outcome.ok ? outcome.result.action : shortCode(outcome.error.code);
}
const storedKey = async (organizationId: string): Promise<string | null> =>
  (await harness.readStored(organizationId))?.apiKey ?? null;
const keyRow = (
  organizationId: string,
  baseUrl = GATEWAY_URL,
  gatewayId?: string,
): Promise<unknown> =>
  invoke(
    IPC_CHANNELS.modelGatewayLoadCredential,
    organizationId,
    baseUrl,
    gatewayId,
  );
const saves = (): number => sent.filter((name) => name === SAVE).length;

const model = (
  organizationId: string,
  fields: object = {},
): GatewayModelEntry =>
  standIn<GatewayModelEntry>({
    origin: 'org-gateway',
    organizationId,
    baseUrl: GATEWAY_URL,
    modelId: 'org-gateway-model',
    gatewayId: 'anthropic/claude-sonnet-5',
    recommendedHarness: 'claude',
    supportedThinkingLevels: ['off'],
    ...fields,
  });
const lease = (
  organizationId: string,
  fields?: object,
): ReturnType<typeof routing.resolveOrgGatewayCredential> =>
  routing.resolveOrgGatewayCredential(model(organizationId, fields), {
    kind: 'organization',
    organizationId,
  });
const turnKey = (organizationId: string, fields?: object): Promise<unknown> =>
  outcomeOf(lease(organizationId, fields).then((leased) => leased.apiKey));

interface BrokerRoute {
  read(): Promise<{ token: string; version?: string } | null>;
  refuse(status: 401 | 403, version?: string): Promise<void>;
}
async function brokerRoute(
  organizationId: string,
  baseUrl = GATEWAY_URL,
): Promise<BrokerRoute> {
  let route: BrokerRoute | undefined;
  const spy = jest
    .spyOn(getCodexGatewayProxyService(), 'registerRoute')
    .mockImplementation((options) => {
      if (options.daemon === undefined)
        route = {
          read: async (): Promise<
            | { token: string; version?: undefined }
            | { token: string; version: string | undefined }
            | null
          > => {
            const answer = await options.resolveToken();
            if (answer === null) return null;
            return typeof answer === 'string'
              ? { token: answer }
              : { token: answer.token, version: answer.credentialVersion };
          },
          refuse: async (status, version): Promise<void> => {
            await options.onCredentialRejected?.(status, version);
          },
        };
      return Promise.resolve({ routeId: 'route', baseUrl: 'http://127.0.0.1' });
    });
  await routing.buildBrokeredOrgGatewayClaudeEnv(
    model(organizationId, { baseUrl }),
    `broker-${baseUrl}`,
    GATEWAY_URL,
  );
  spy.mockRestore();
  if (!route) throw new Error('No broker route was registered');
  return route;
}

type Account = accountStore.CanopyCloudAccountEntry;
async function signedIn(): Promise<Account> {
  const read = await readAccount();
  if (read.status !== 'ok' || !read.entry)
    throw new Error('No signed-in account');
  return read.entry;
}
async function changeAccount(
  change: (account: Account) => Partial<Account>,
): Promise<void> {
  const account = await signedIn();
  await accountStore.saveCanopyCloudAccount({ ...account, ...change(account) });
}
const leftOrganization = (): Partial<Account> => ({
  organizations: [],
  enforcedSettings: [],
});
const movedGateway = (account: Account): Partial<Account> => ({
  enforcedSettings: account.enforcedSettings?.map((enforced) => ({
    ...enforced,
    policies: enforced.policies.map((policy) =>
      policy.kind === 'model-gateway'
        ? { ...policy, baseUrl: 'https://moved.example.test' }
        : policy,
    ),
  })),
});
const otherAccount = ({ account }: Account): Partial<Account> => ({
  ...(account && { account: { ...account, id: 'another-account' } }),
});
const gainsPersonal = (): Partial<Account> => ({
  personalOrganizationId: '77777777-7777-4777-8777-777777777777',
});
function accountUnreadable(
  read: Awaited<ReturnType<typeof readAccount>>,
): () => void {
  const spy = jest
    .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
    .mockResolvedValue(read);
  cleanups.push(() => spy.mockRestore());
  return () => spy.mockRestore();
}

const DeviceRead = z.object({
  organizationId: z.string(),
  gateway: z
    .object({ revision: z.string(), baseUrl: z.string().nullable() })
    .loose()
    .nullable(),
  gatewayKind: z.unknown().optional(),
});
const readDevice = async (): Promise<z.output<typeof DeviceRead>> =>
  DeviceRead.parse(await invoke(IPC_CHANNELS.localModelGatewayRead));
async function updateDevice(patch: object): Promise<unknown> {
  const { organizationId, gateway } = await readDevice();
  return invoke(IPC_CHANNELS.localModelGatewayUpdate, {
    expectedOrganizationId: organizationId,
    expectedRevision: gateway?.revision ?? 'absent',
    ...patch,
  });
}
const connectDevice = async (input: object): Promise<unknown> => {
  const answer = z
    .object({
      value: z.object({ status: z.string() }).optional(),
      error: z.unknown().optional(),
    })
    .parse(
      await invoke(IPC_CHANNELS.localModelGatewayConnect, {
        expectedOrganizationId: DEVICE_ID,
        baseUrl: GATEWAY_URL,
        ...input,
      }),
    );
  return answer.value?.status ?? answer.error;
};
const connectHosted = (
  input: object,
  session = harness.hostedSession(),
  scope: 'account' | 'organization' = 'organization',
): Promise<unknown> =>
  connectDesktopGateway(session, `${scope}.settings.ai-gateway.connect`, {
    ...(scope === 'organization' && { organizationId: ORGANIZATION_ID }),
    baseUrl: GATEWAY_URL,
    ...input,
  }).then(
    ({ status }) => status,
    (error: unknown) =>
      error instanceof SettingsOperationError ? error.toPayload() : error,
  );

async function eventually(
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('The awaited change never arrived');
}

async function listPersonalGateways(
  organizationId: string,
  order: readonly string[],
): Promise<void> {
  const gateways = order.map((gatewayId) => ({
    organizationId,
    kind: 'model-gateway' as const,
    gatewayId,
    displayName: 'Gateway',
    baseUrl: GATEWAY_URL,
    gatewayKind: 'litellm' as const,
    models: [
      {
        id: `personal-${gatewayId.slice(0, 4)}`,
        gatewayId: 'anthropic/claude-opus-5.5',
        harness: 'claude' as const,
        label: 'Personal model',
        contextWindow: 200000,
        supportedThinkingLevels: ['off' as const],
        toolSchemaProfile: 'standard' as const,
      },
    ],
    enforced: false,
    promptCachePassthrough: true,
  }));
  await changeAccount(() => ({
    capabilities: [AI_GATEWAY_LIST_CAPABILITY],
    personalModelGateways: gateways,
    ...(gateways[0] && { personalModelGateway: gateways[0] }),
    personalModelGatewayConfig: {
      organizationId,
      enabled: gateways.length > 0,
      baseUrl: gateways[0]?.baseUrl ?? null,
    },
  }));
}
async function reportGateways(
  urls: Readonly<Record<string, string>>,
): Promise<void> {
  const gateways = Object.entries(urls).map(([gatewayId, url]) => ({
    gatewayId,
    enabled: true,
    baseUrlFingerprint: gatewayUrlFingerprint(url) ?? '',
  }));
  await changeAccount(() => ({
    organizationModelGatewayConfigs: [
      {
        organizationId: ORGANIZATION_ID,
        enabled: true,
        configured: true,
        baseUrlFingerprint: gateways[0]?.baseUrlFingerprint ?? '',
        gateways,
      },
    ],
  }));
}

const heldKeys = async (): Promise<Record<string, string>> =>
  Object.fromEntries(
    Object.entries((await target.accountDocument())?.records ?? {}).map(
      ([slot, { gatewayId, apiKey, lastError }]) => [
        gatewayId ?? 'unnamed',
        [
          apiKey,
          ...(z.array(z.string()).parse(JSON.parse(slot)).length === 2
            ? ['default slot']
            : []),
          ...(lastError ? ['refused'] : []),
        ].join(', '),
      ],
    ),
  );

beforeAll(async () => {
  harness = installModelGatewayHarness();
  const forward = gatewayRoute.validateGatewayOnDaemon;
  jest
    .spyOn(gatewayRoute, 'validateGatewayOnDaemon')
    .mockImplementation((input, signal) =>
      forward(input, signal, connectValidation),
    );
  jest.spyOn(ipcMain, 'removeHandler').mockImplementation(() => undefined);
  jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
    handlers.set(channel, (...args) => Reflect.apply(handler, undefined, args));
  });
  runtime = await openDesktopCredentialRuntime();
  settings.registerSettingsHandlers(runtime.settings);
  registerLocalModelGatewayHandlers();
});
afterAll(async () => {
  await runtime.close();
  await harness.restore();
});

registerModelGatewayCustodyAccessSuite();

describe('GitHub and Linear tokens saved in Settings', () => {
  const saved = { success: true };
  const notSaved = { success: false, error: "Couldn't save credentials." };
  const locked = new SecureStorageOperationError({
    version: 1,
    code: 'SECURE_STORAGE_WRITE_REFUSED',
    operation: 'write',
    state: 'unknown',
    backend: null,
    retryable: true,
  });
  const whileLocked = {
    success: false,
    error: 'Secure storage unavailable',
    secureStorageFailure: locked.secureStorageFailure,
  };
  const steps: string[] = [];
  const spies: jest.SpyInstance[] = [];
  let saveError: Error | null = null;
  let forgetError: Error | null = null;

  beforeEach(() => {
    steps.length = mockReports.length = 0;
    saveError = forgetError = null;
    const save = (): Promise<void> => {
      steps.push('save');
      return saveError ? Promise.reject(saveError) : Promise.resolve();
    };
    spies.push(
      jest.spyOn(gitHubPatSave, 'saveGitHubPat').mockImplementation(save),
      jest
        .spyOn(linearTokenRoute, 'saveLinearTokenOnDaemon')
        .mockImplementation(save),
      jest
        .spyOn(linearTokenRoute, 'readLinearCredentialPresenceOnDaemon')
        .mockResolvedValue('stored'),
      jest
        .spyOn(gitHubPatEnv, 'invalidateGitHubPatEnvCache')
        .mockImplementation(() => {
          steps.push('forget');
          if (forgetError) throw forgetError;
        }),
      jest
        .spyOn(getFeatureFlagService(), 'refreshContext')
        .mockImplementation(() => {
          steps.push('flags');
          return Promise.reject(new Error('Offline.'));
        }),
    );
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  const reported = (source: string): unknown => [
    [expect.anything(), { source }],
  ];

  it('forgets the old GitHub token also when the new one is not saved', async () => {
    const saveToken = (): Promise<unknown> =>
      outcomeOf(invoke(IPC_CHANNELS.settingsSaveGitHubPat, SECRET));
    expect(await saveToken()).toEqual(saved);
    expect(steps.splice(0)).toEqual(['save', 'forget', 'flags']);
    expect(mockReports).toEqual([]);

    saveError = new Error(`Refused ${SECRET}`);
    expect(await saveToken()).toEqual(notSaved);
    expect(steps.splice(0)).toEqual(['save', 'forget']);
    expect(mockReports.splice(0)).toEqual(reported('settings.github-pat.save'));

    saveError = locked;
    forgetError = new Error('Still in use.');
    expect(await saveToken()).toEqual(whileLocked);
    expect(steps.splice(0)).toEqual(['save', 'forget']);
    expect(mockReports.splice(0)).toHaveLength(1);

    saveError = null;
    expect(await saveToken()).toEqual({
      rejected: containing('Still in use.'),
    });
    expect(steps).toEqual(['save', 'forget']);
    expect(mockReports).toHaveLength(1);
  });

  it('counts each Linear token it sends, and sends nothing that is not text', async () => {
    const saveToken = (token: unknown): Promise<unknown> =>
      outcomeOf(invoke(IPC_CHANNELS.settingsSaveLinearToken, token));
    const revision = async (): Promise<number> =>
      z
        .object({ revision: z.number() })
        .parse(await invoke(IPC_CHANNELS.settingsLoadLinearToken)).revision;
    const before = await revision();
    expect(await saveToken(SECRET)).toEqual(saved);
    expect(await revision()).toBe(before + 1);
    expect(mockReports).toEqual([]);

    saveError = new Error('Refused.');
    expect(await saveToken(SECRET)).toEqual(notSaved);
    saveError = locked;
    expect(await saveToken('')).toEqual(whileLocked);
    expect(await revision()).toBe(before + 3);
    expect(steps.splice(0)).toEqual(['save', 'save', 'save']);
    expect(mockReports.splice(0)).toHaveLength(2);

    saveError = null;
    expect(await saveToken(42)).toEqual(notSaved);
    expect(steps).toEqual([]);
    expect(await revision()).toBe(before + 3);
    expect(mockReports).toEqual(reported('settings.linear-token.save'));
  });
});

describe('AI gateway keys', () => {
  beforeEach(async () => {
    daemon = healthy();
    sent = [];
    published = [];
    admissions = 0;
    await startDaemon();
    harness.useCustody({
      custody,
      deviceOrganizationId: DEVICE_ID,
      accountDocument: () => target.accountDocument(),
      deviceDocument: () => target.deviceDocument(),
      failDeviceReads: (failing) => {
        daemon.deviceUnreadable = failing;
      },
    });
    harness.answer('models');
    harness.answerIbmBob('models');
    harness.answerAuthorize('allow');
    harness.resetRequests();
    runtime.validations.length = 0;
    runtime.rejections.length = 0;
    rejections.length = 0;
    mockReports.length = 0;
    try {
      composed = agentHostHooks();
    } catch (error) {
      if (!(error instanceof AgentHostHooksNotConfiguredError)) throw error;
      composed = undefined;
    }
    resetAgentHostHooksForTests();
    configureAgentHostHooks({
      wakeLock: { acquire: () => undefined, release: () => undefined },
      publishClaudeModSurfacePush: () => undefined,
      publishModelGatewayCredentialChanged: (changed) => {
        published.push(changed);
      },
      tellOfLostDelegateResults: () => Promise.resolve(),
    });
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    resetAgentHostHooksForTests();
    if (composed) configureAgentHostHooks(composed);
    harness.useCustody(null);
    target.dispose();
    resetModelGatewayCustodyAccessForTests();
    callers.resetModelGatewayCustodyCallersForTests();
  });

  it('keeps out-of-schema gateway saves on the legacy path', async (): Promise<void> => {
    const organizationId = await harness.useTarget('personal');
    const longKey = 'k'.repeat(16_385);
    const saved = { valid: true, error: null };
    for (const [fields, expected, key] of [
      [{ organizationId: '' }, NOT_ALLOWED, null],
      [{ organizationId: 'x'.repeat(513) }, NOT_ALLOWED, null],
      [
        { baseUrl: `${GATEWAY_URL}/${'p'.repeat(2048)}` },
        { valid: false, error: 'The gateway URL is invalid.' },
        null,
      ],
      [
        { apiKey: 7 },
        { rejected: 'input.apiKey.trim is not a function' },
        null,
      ],
      [{ apiKey: longKey }, saved, longKey],
      [{ extra: true }, saved, SECRET],
    ] as const) {
      const input = {
        organizationId,
        baseUrl: GATEWAY_URL,
        apiKey: SECRET,
        ...fields,
      };
      for (const path of ['direct', 'ipc']) {
        expect(await save(organizationId, 'gw_first')).toBe('saved');
        harness.resetRequests();
        const before = target.changes.length;
        if (path === 'direct') {
          const { outcome, legacy } =
            await settings.saveModelGatewayCredentialInOrder(
              standIn<
                Parameters<typeof settings.saveModelGatewayCredentialInOrder>[0]
              >(input),
            );
          expect(outcome).toBeNull();
          expect(
            'value' in legacy
              ? legacy.value
              : await outcomeOf(
                  Promise.resolve().then(() => {
                    throw legacy.error;
                  }),
                ),
          ).toEqual(expected);
        } else expect(await saveFromSettings(input)).toEqual(expected);
        expect(harness.modelRequests()).toBe(key ? 1 : 0);
        expect(target.changes.length - before).toBe(key ? 1 : 0);
        expect(await storedKey(organizationId)).toBe(key ?? 'gw_first');
      }
    }
  });

  it.each(TARGETS)(
    'checks a %s key by asking its gateway once, and stores nothing',
    async (kind) => {
      const organizationId = await harness.useTarget(kind);
      for (const [answer, error] of [
        ['models', null],
        [401, REFUSED],
        [403, REFUSED],
        [429, UNREACHABLE],
        [500, UNREACHABLE],
        ['offline', UNREACHABLE],
      ] as const) {
        harness.answer(answer);
        harness.resetRequests();
        runtime.validations.length = 0;
        expect(await validate(organizationId)).toEqual({
          valid: error === null,
          error,
        });
        expect(harness.modelRequests()).toBe(1);
        expect(runtime.validations.map(({ settled }) => settled)).toEqual([
          {
            result:
              error === null
                ? { valid: true }
                : {
                    valid: false,
                    errorKind:
                      error === REFUSED ? 'unauthorized' : 'unreachable',
                  },
          },
        ]);
      }
      harness.answer('models');
      harness.resetRequests();
      expect(await validate(organizationId, `${GATEWAY_URL}/v1/v1`)).toEqual({
        valid: true,
        error: null,
      });
      expect(harness.requests.map(({ url }) => url)).toEqual([
        `${GATEWAY_URL}/v1/models`,
      ]);
      expect(await storedKey(organizationId)).toBeNull();
    },
  );

  it('does not dispatch malformed or oversized gateway checks', async (): Promise<void> => {
    const organizationId = await harness.useTarget('personal');
    const entry = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
    for (const input of [
      undefined,
      { ...entry, organizationId: '' },
      { ...entry, organizationId: 'x'.repeat(513) },
      { ...entry, baseUrl: GATEWAY_URL + '/'.repeat(2048) },
      { ...entry, apiKey: 7 },
      { ...entry, apiKey: 'k'.repeat(16385) },
    ])
      expect(
        await invoke(IPC_CHANNELS.modelGatewayValidateCredential, input),
      ).toEqual({
        valid: false,
        error: UNREACHABLE,
      });
    expect(runtime.validations).toEqual([]);
    expect(harness.requests).toEqual([]);
  });

  it('answers unusable input, and a check the background service never finished, without asking a gateway', async () => {
    const organizationId = await harness.useTarget('personal');
    const badUrl = 'The gateway URL is invalid.';
    const noKey = 'Enter a gateway API key.';
    for (const [id, url, key, error] of [
      [organizationId, 'not a url', SECRET, badUrl],
      [organizationId, 'http://gateway.example.test', SECRET, badUrl],
      [organizationId, `${GATEWAY_URL}?query=1`, SECRET, badUrl],
      [organizationId, GATEWAY_URL, '', noKey],
      [organizationId, GATEWAY_URL, '   ', noKey],
      ['', GATEWAY_URL, SECRET, UNREACHABLE],
      [organizationId, GATEWAY_URL, 7, UNREACHABLE],
      [organizationId, GATEWAY_URL, 'k'.repeat(16385), UNREACHABLE],
    ])
      expect(await validate(id, url, key)).toEqual({ valid: false, error });
    const lost = jest.fn().mockRejectedValue(new Error(SECRET));
    const revision = GATEWAY_VALIDATE_REVISION;
    connectValidation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ revision: 2, validate: lost })
      .mockResolvedValueOnce({ revision, validate: lost })
      .mockResolvedValueOnce({
        revision,
        validate: () => Promise.resolve({ valid: true, displayName: SECRET }),
      });
    for (let reply = 0; reply < 4; reply += 1)
      expect(await validate(organizationId)).toEqual({
        valid: false,
        error: UNREACHABLE,
      });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(harness.requests).toEqual([]);
    expect(
      secretPaths(
        [runtime.validations, runtime.rejections, rejections, mockReports],
        SECRET,
      ),
    ).toEqual([]);
  });

  it.each<[string, object, string, () => Promise<[string, string?]>]>([
    [
      'an organization the account is not in',
      NOT_ALLOWED,
      'outsideAccountPolicy',
      async (): Promise<[string]> => {
        await harness.useTarget('organization');
        return [REFUSED_ORGANIZATION_ID];
      },
    ],
    [
      'another URL than the organization set',
      NOT_ALLOWED,
      'outsideAccountPolicy',
      async (): Promise<[string, string]> => [
        await harness.useTarget('organization'),
        OTHER_URL,
      ],
    ],
    [
      'another path on the gateway the organization set',
      NOT_ALLOWED,
      'outsideAccountPolicy',
      async (): Promise<[string, string]> => [
        await harness.useTarget('organization'),
        `${GATEWAY_URL}/elsewhere/v1/v1`,
      ],
    ],
    [
      'an account in locked secure storage',
      LOCKED,
      'storageUnavailable',
      async (): Promise<[string]> => {
        const personal = await harness.useTarget('personal');
        cleanups.push(harness.failSecureStorageReads());
        return [personal];
      },
    ],
    [
      'an unreadable device gateway',
      LOCKED,
      'storageUnavailable',
      async (): Promise<[string]> => {
        const device = await harness.useTarget('device');
        daemon.deviceUnreadable = true;
        return [device];
      },
    ],
  ])(
    'neither checks nor saves a key for %s',
    async (_case, rejected, code, arrange) => {
      const [organizationId, baseUrl = GATEWAY_URL] = await arrange();
      expect(await validate(organizationId, baseUrl)).toEqual(rejected);
      expect(await save(organizationId, SECRET, { baseUrl })).toBe(code);
      expect(harness.modelRequests()).toBe(0);
      expect(target.changes).toEqual([]);
    },
  );

  it('answers capability_unavailable without a gateway port', async (): Promise<void> => {
    const check = createCredentialValidateHandler({});
    await expect(
      check(
        {
          credentialKind: 'modelGateway.apiKey',
          organizationId: await harness.useTarget('personal'),
          baseUrl: GATEWAY_URL,
          secret: SECRET,
        },
        {
          requestId: 'missing-gateway',
          caller: { ...DESKTOP_IPC_CALLER, grants: ['core.integration.write'] },
          metadata: {},
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        message: 'This host validates no AI gateway credential.',
        retry: { kind: 'never' },
      },
    });
    expect(harness.requests).toEqual([]);
  });

  it.each(['authorization', 'models'])(
    'abandons the gateway probe when cancelled during %s',
    async (stage): Promise<void> => {
      const organizationId = await harness.useTarget('personal');
      const controller = new AbortController();
      const check = jest.fn((): void => {
        if (stage === 'authorization') controller.abort();
      });
      daemon.onAuthorization = check;
      const requests: (AbortSignal | null | undefined)[] = [];
      if (stage === 'models') {
        const send = jest.mocked(fetch).getMockImplementation();
        if (!send) throw new Error('Missing gateway fetch');
        jest
          .mocked(fetch)
          .mockImplementationOnce((input, init): Promise<Response> => {
            requests.push(init?.signal);
            const pending = send(input, init);
            controller.abort();
            return pending;
          });
      }
      const { desktopCoreIntegrationHost } =
        await import('../canopy-runtime/core-integration-adapter');
      const port = desktopCoreIntegrationHost.modelGateway;
      if (!port) throw new Error('Missing gateway port');
      const validate = port.validate.bind(port);
      const probes: ReturnType<typeof validate>[] = [];
      const probe = jest
        .spyOn(port, 'validate')
        .mockImplementation((input, options): ReturnType<typeof validate> => {
          const promise = validate(input, options);
          probes.push(promise);
          return promise;
        });
      cleanups.push(() => probe.mockRestore());
      await expect(
        runtime.dispatcher.instruction(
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
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(await Promise.allSettled(probes)).toMatchObject([
        { status: 'rejected' },
      ]);
      expect(check).toHaveBeenCalledTimes(1);
      expect(harness.modelRequests()).toBe(stage === 'models' ? 1 : 0);
      if (stage === 'models') expect(requests[0]?.aborted).toBe(true);
    },
  );

  it('checks no key under an out-of-date policy or for a caller that may not write', async () => {
    const organizationId = await harness.useTarget('personal');
    daemon.policyUnavailable = true;
    expect(await validate(organizationId)).toEqual(LOCKED);
    expect(runtime.validations.map(({ settled }) => settled)).toMatchObject([
      { error: { code: 'core.integration.credential.storageUnavailable' } },
    ]);
    expect(harness.modelRequests()).toBe(0);
    daemon.policyUnavailable = false;
    await expect(
      runtime.dispatcher.instruction(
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
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(harness.requests).toEqual([]);
  });

  it.each([
    ['local-only', GATEWAY_URL],
    ['self-host', `${GATEWAY_URL}:8443`],
  ] as const)(
    'sends no key to a gateway host a %s build blocks',
    async (profile, configured) => {
      const dataRoot = await mkdtemp(join(tmpdir(), 'gateway-egress-'));
      try {
        await writeFile(
          join(dataRoot, 'local-only.json'),
          JSON.stringify({ allowedHosts: ['allowed.example.com'] }),
        );
        const policy = createDaemonEgressPolicy(profile);
        daemon.blocks = (url, isConfigured): Promise<boolean> =>
          isGatewayValidateBlocked(url, isConfigured, dataRoot, policy);
        daemon.probeEgress = (baseUrl): Promise<GatewayEgressDecision> =>
          gatewayEgressDecision(baseUrl, {
            dataRoot,
            egressPolicy: policy,
            serverBaseUrl: null,
          });
        const device = await harness.useTarget('device');
        await updateDevice({ baseUrl: configured });
        expect(await validate(device)).toEqual({
          valid: false,
          error: UNREACHABLE,
        });
        expect(runtime.validations.map(({ settled }) => settled)).toEqual([
          { result: { valid: false, errorKind: 'unreachable' } },
        ]);
        expect(harness.modelRequests()).toBe(0);
        if (!daemon.probe) throw new Error('Missing direct probe');
        await expect(
          daemon.probe({
            organizationId: device,
            baseUrl: GATEWAY_URL,
            apiKey: SECRET,
          }),
        ).resolves.toMatchObject({ status: 'connected' });
        expect(harness.modelRequests()).toBe(1);
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    },
  );

  it('checks, saves and connects an IBM Bob key the Bob way, and never reads an edge refusal as a bad key', async () => {
    const bob = { baseUrl: SELF_HOSTED_BOB_URL, kind: 'ibm-bob' };
    for (const kind of ['personal', 'device'] as const) {
      const organizationId = await harness.useTarget(kind);
      for (const [answer, error] of [
        [401, REFUSED],
        ['edge', UNREACHABLE],
        ['models', null],
      ] as const) {
        harness.answerIbmBob(answer);
        expect(await validate(organizationId, IBM_BOB_URL)).toEqual({
          valid: error === null,
          error,
        });
      }
      expect(await saveFromSettings({ organizationId, ...bob })).toEqual({
        valid: true,
        error: null,
      });
    }
    await updateDevice({ ...bob, enabled: false });
    expect((await readDevice()).gatewayKind).toBe('ibm-bob');
    expect(await validate(DEVICE_ID, SELF_HOSTED_BOB_URL)).toMatchObject({
      valid: true,
    });
    expect(await connectDevice({ ...bob, apiKey: SECRET })).toBe('connected');
    expect(harness.requests).toHaveLength(11);
    for (const [
      index,
      { url, headers, method },
    ] of harness.requests.entries()) {
      const base = [0, 1, 2, 4, 5, 6].includes(index)
        ? IBM_BOB_URL
        : SELF_HOSTED_BOB_URL;
      expect(method).toBe('GET');
      expect(url).toBe(new URL(IBM_BOB_MODEL_INFO_PATH, base).href);
      expect(new URL(url).pathname).toBe(IBM_BOB_MODEL_INFO_PATH);
      expect(headers['x-api-key']).toBe(SECRET);
      expect(headers).not.toHaveProperty('authorization');
      expect(headers).not.toHaveProperty('anthropic-version');
    }
    await updateDevice({ baseUrl: GATEWAY_URL });
    expect(await custody.readDevice()).toMatchObject({ gatewayKind: null });
  });

  it.each(TARGETS)(
    'saves a working %s key, keeps it when the gateway refuses another, clears it on blank, and shows only a mask',
    async (kind) => {
      const organizationId = await harness.useTarget(kind);
      if (kind === 'device') await updateDevice({ baseUrl: GATEWAY_URL });
      const badUrl =
        kind === 'organization' ? 'outsideAccountPolicy' : 'notSaved';
      for (const [apiKey, answer, baseUrl, result, stored, asked] of [
        ['gw_first', 'models', GATEWAY_URL, 'saved', 'gw_first', 1],
        [SECRET, 'models', GATEWAY_URL, 'saved', SECRET, 1],
        ['gw_refused', 401, GATEWAY_URL, 'notSaved', SECRET, 1],
        ['gw_down', 500, GATEWAY_URL, 'notSaved', SECRET, 1],
        ['gw_any', 'models', 'http://insecure.test', badUrl, SECRET, 0],
        ['  ', 'models', GATEWAY_URL, 'cleared', null, 0],
      ] as const) {
        harness.answer(answer);
        harness.resetRequests();
        if (result === 'notSaved') {
          const errorKind =
            answer === 401
              ? 'unauthorized'
              : answer === 500
                ? 'unreachable'
                : 'invalid';
          const error =
            answer === 401
              ? REFUSED
              : answer === 500
                ? UNREACHABLE
                : 'The gateway URL is invalid.';
          expect(
            await settings.saveModelGatewayCredentialInOrder({
              organizationId,
              apiKey,
              baseUrl,
            }),
          ).toEqual({
            outcome: {
              ok: true,
              result: {
                organizationId,
                action: result,
                validation: { valid: false, errorKind },
              },
            },
            legacy: { value: { valid: false, error } },
          });
          expect(await storedKey(organizationId)).toBe(stored);
          expect(harness.modelRequests()).toBe(asked);
          continue;
        }
        expect([
          apiKey,
          await save(organizationId, apiKey, { baseUrl }),
          await storedKey(organizationId),
          harness.modelRequests(),
        ]).toEqual([apiKey, result, stored, asked]);
      }
      const row = { organizationId, apiKey: 'present', hasKey: true };
      for (const [apiKey, maskedSuffix] of [
        ['sk-12345', 'sk-…'],
        ['k123456', '…'],
        [SECRET, '…6789'],
      ]) {
        expect(await saveFromSettings({ organizationId, apiKey })).toEqual({
          valid: true,
          error: null,
        });
        const shown = await keyRow(organizationId);
        expect(shown).toMatchObject({
          ...row,
          maskedSuffix,
          baseUrlAtSave: GATEWAY_URL,
          lastValidatedAt: anyString,
        });
        expect(secretPaths(shown, apiKey ?? '')).toEqual([]);
      }
      const elsewhere = await keyRow(organizationId, OTHER_URL);
      expect(elsewhere).toMatchObject({ hasKey: false, keyForOtherUrl: true });
      expect(elsewhere).not.toHaveProperty('maskedSuffix');
    },
  );

  it('still reports a key as saved when its sessions cannot be restarted', async () => {
    const organizationId = await harness.useTarget('personal');
    const invalidation = await harness.failSessionInvalidation();
    cleanups.push(() => invalidation.restore());
    expect(await save(organizationId)).toBe('saved');
    expect(invalidation.calls()).toBe(1);
    harness.resetRequests();
    const before = saves();
    expect(await save(organizationId, '')).toBe('cleared');
    expect(await storedKey(organizationId)).toBeNull();
    expect(harness.modelRequests()).toBe(0);
    expect(saves()).toBe(before + 1);
    expect(await saveFromSettings({ organizationId })).toEqual({
      valid: true,
      error: null,
    });
    harness.resetRequests();
    expect(await saveFromSettings({ organizationId, apiKey: '' })).toEqual({
      valid: false,
      error: null,
    });
    expect(harness.modelRequests()).toBe(0);
    expect(saves()).toBe(before + 3);
    expect(await storedKey(organizationId)).toBeNull();
    expect(invalidation.calls()).toBe(4);
  });

  it.each<
    [string, 'MEMBER' | 'OWNER', (account: Account) => Partial<Account>, string]
  >([
    [
      'left the organization',
      'MEMBER',
      leftOrganization,
      'outsideAccountPolicy',
    ],
    [
      'left the organization',
      'OWNER',
      leftOrganization,
      'outsideAccountPolicy',
    ],
    ['got a new gateway URL', 'MEMBER', movedGateway, 'outsideAccountPolicy'],
    ['got a new gateway URL', 'OWNER', movedGateway, 'saved'],
    ['switched account', 'MEMBER', otherAccount, 'accountChanged'],
  ])(
    'follows the account in this app at once when it %s (%s), before the background service catches up',
    async (_change, role, change, saved) => {
      const organizationId = await harness.useTarget('organization', { role });
      await save(organizationId);
      const broker = await brokerRoute(organizationId);
      expect((await broker.read())?.token).toBe(SECRET);
      expect(await turnKey(organizationId)).toBe(SECRET);
      daemon.behind = true;
      await changeAccount(change);
      harness.resetRequests();
      sent = [];
      expect(
        await save(
          organizationId,
          'gw_next',
          {},
          { expectedAccountId: HARNESS_ACCOUNT_ID },
        ),
      ).toBe(saved);
      expect([saves(), harness.modelRequests()]).toEqual(
        saved === 'saved' ? [1, 1] : [0, 0],
      );
      daemon.behind = true;
      expect(await broker.read()).toBeNull();
      expect(await turnKey(organizationId)).toEqual({ rejected: NO_KEY });
    },
  );

  it('stops using the device gateway once the account gains a Personal organization', async () => {
    await harness.useTarget('organization');
    await updateDevice({ baseUrl: GATEWAY_URL });
    await save(DEVICE_ID);
    const leased = async (): Promise<string | undefined> =>
      (await callers.leaseModelGatewayCredential(DEVICE_ID, GATEWAY_URL))
        ?.token;
    expect(await leased()).toBe(SECRET);
    daemon.behind = true;
    await changeAccount(gainsPersonal);
    sent = [];
    expect(await save(DEVICE_ID, 'gw_next')).toBe('outsideAccountPolicy');
    expect(saves()).toBe(0);
    expect(await leased()).toBeUndefined();
  });

  it('refuses a save when the account changes while the gateway is asked, keeping the old key', async () => {
    for (const [from, to, code] of [
      ['personal', 'organization', 'outsideAccountPolicy'],
      ['device', 'personal', 'accountChanged'],
    ] as const) {
      const organizationId = await harness.useTarget(from);
      if (from === 'device') await updateDevice({ baseUrl: GATEWAY_URL });
      await save(organizationId);
      harness.duringNextModelRequest(async () => {
        await harness.useTarget(to);
      });
      expect(await save(organizationId, 'gw_next')).toBe(code);
      await harness.useTarget(from);
      expect(await storedKey(organizationId)).toBe(SECRET);
    }
  });

  it('waits once for a background service that has not seen the new account yet', async () => {
    await harness.useTarget('device');
    await keyRow(DEVICE_ID);
    daemon.behind = true;
    const organizationId = await harness.useTarget('organization');
    expect(
      await save(
        organizationId,
        SECRET,
        {},
        { expectedAccountId: HARNESS_ACCOUNT_ID },
      ),
    ).toBe('saved');
    expect(admissions).toBe(1);
    const account = await signedIn();
    await changeAccount(leftOrganization);
    await keyRow(organizationId);
    daemon.behind = true;
    await accountStore.saveCanopyCloudAccount(account);
    expect(await turnKey(organizationId)).toBe(SECRET);
    expect(admissions).toBe(2);
  });

  it.each<[string, string, boolean, number, (abort: () => void) => void]>([
    [
      'is cancelled once the background service has it',
      'saved',
      true,
      1,
      (abort): void => harness.duringNextModelRequest(abort),
    ],
    [
      'loses its reply',
      'saved',
      true,
      2,
      (): void => {
        daemon.saveReply = 'lost';
      },
    ],
    [
      'loses its reply to a background service that restarted',
      UNCONFIRMED,
      true,
      1,
      (): void => {
        daemon.saveReply = 'restarted';
      },
    ],
    [
      'cannot be confirmed',
      UNCONFIRMED,
      true,
      1,
      (): void => {
        daemon.saveReply = 'unconfirmed';
      },
    ],
    [
      'is cancelled and cannot be confirmed',
      UNCONFIRMED,
      true,
      1,
      (abort): void => {
        daemon.saveReply = 'unconfirmed';
        harness.duringNextModelRequest(abort);
      },
    ],
    [
      'is cancelled, loses its reply and cannot be sent again',
      UNCONFIRMED,
      true,
      1,
      (abort): void => {
        daemon.saveReply = 'lost';
        harness.duringNextModelRequest(() => {
          daemon.offline = true;
          abort();
        });
      },
    ],
    [
      'is cancelled before it is sent',
      'cancelled',
      false,
      0,
      (abort): void => abort(),
    ],
  ])(
    'tells the user what happened to a save that %s',
    async (_case, result, stored, sends, arrange) => {
      const organizationId = await harness.useTarget('personal');
      const controller = new AbortController();
      arrange(() => controller.abort());
      expect(
        await save(organizationId, SECRET, {}, { signal: controller.signal }),
      ).toBe(result);
      expect(await storedKey(organizationId)).toBe(stored ? SECRET : null);
      expect(saves()).toBe(sends);
      expect(harness.modelRequests()).toBe(stored ? 1 : 0);
      expect(target.changes).toHaveLength(stored ? 1 : 0);
    },
  );

  it('never repeats a clear to a restarted background service', async () => {
    const organizationId = await harness.useTarget('personal');
    await save(organizationId);
    daemon.saveReply = 'restarted';
    expect(await save(organizationId, '')).toBe(UNCONFIRMED);
    expect([saves(), await storedKey(organizationId)]).toEqual([2, null]);
  });

  it('names why the background service could not save, keeping the old key', async () => {
    const organizationId = await harness.useTarget('personal');
    await save(organizationId);
    for (const kind of [
      'storageUnavailable',
      'notServed',
      'notSeeded',
    ] as const) {
      daemon.failure = { kind };
      expect(await save(organizationId, 'gw_next')).toBe(kind);
    }
    daemon.failure = null;
    daemon.writesFail = true;
    expect(await save(organizationId, 'gw_next')).toBe('writeFailed');
    expect(await storedKey(organizationId)).toBe(SECRET);
  });

  it('sends nothing and loses no key while this app cannot read its account', async () => {
    const organizationId = await harness.useTarget('organization');
    await save(organizationId);
    const broker = await brokerRoute(organizationId);
    const secureStorageFailure = {
      version: 1,
      code: 'SECURE_STORAGE_READ_UNAVAILABLE',
      operation: 'read',
      state: 'locked',
      backend: null,
      retryable: true,
    } as const;
    const unlock = accountUnreadable({
      status: 'unavailable',
      error: new Error('Secure storage is locked'),
      secureStorageFailure,
    });
    sent = [];
    harness.resetRequests();
    for (const id of [organizationId, DEVICE_ID]) {
      expect(await save(id, 'gw_next')).toBe('storageUnavailable');
      expect(await save(id, '')).toBe('storageUnavailable');
      expect(await saveFromSettings({ organizationId: id })).toEqual({
        valid: false,
        error: 'Secure storage unavailable',
        secureStorageFailure,
      });
      expect(await keyRow(id)).toMatchObject({
        hasKey: false,
        secureStorageFailure,
      });
    }
    expect(await outcomeOf(broker.read())).toEqual(LOCKED);
    unlock();
    const repair = accountUnreadable({
      status: 'error',
      error: new Error('Account file is corrupt'),
    });
    expect(await keyRow(DEVICE_ID)).toMatchObject({ hasKey: false });
    expect(await save(DEVICE_ID)).toBe('outsideAccountPolicy');
    repair();
    expect(sent.filter((name) => [SAVE, LEASE, STATUS].includes(name))).toEqual(
      [],
    );
    expect(harness.modelRequests()).toBe(0);
    expect(await turnKey(organizationId)).toBe(SECRET);
  });

  it.each([
    ['an organization', connectHosted, 'organization'],
    ['a device', connectDevice, 'device'],
  ] as const)(
    'connects %s gateway, saving only a key it accepts and naming what went wrong',
    async (_case, connect, kind) => {
      const organizationId = await harness.useTarget(kind, { role: 'ADMIN' });
      if (kind === 'device') await updateDevice({ baseUrl: GATEWAY_URL });
      const failed = (serverCode: string): object => ({
        code: 'failed',
        serverCode,
        message: anyString,
      });
      for (const [input, arrange, result, stored, asked] of [
        [{ apiKey: SECRET }, {}, 'connected', SECRET, 2],
        [{}, {}, 'connected', SECRET, 1],
        [{ apiKey: 'gw_bad' }, { answers: [401] }, 'unauthorized', SECRET, 1],
        [
          { apiKey: 'gw_bad' },
          { answers: ['models', 401] },
          'unreachable',
          SECRET,
          2,
        ],
        [
          { apiKey: 'gw_next' },
          { offline: true },
          failed('background_service_unavailable'),
          SECRET,
          0,
        ],
        [
          { apiKey: 'gw_next' },
          { failure: { kind: 'notSeeded' } },
          failed(MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded),
          SECRET,
          0,
        ],
        [
          { apiKey: 'gw_next' },
          { saveReply: 'unconfirmed' },
          { code: 'uncertain' },
          'gw_next',
          2,
        ],
      ] as const) {
        const { answers = [], ...faults } = { answers: undefined, ...arrange };
        harness.answerNext(...(answers ?? []));
        harness.resetRequests();
        Object.assign(daemon, faults);
        expect(await connect(input)).toEqual(result);
        daemon = healthy();
        expect(await storedKey(organizationId)).toBe(stored);
        expect(harness.modelRequests()).toBe(asked);
      }
    },
  );

  it('connects nothing for someone who may not, or whose access or account changes on the way', async () => {
    const admin = { role: 'ADMIN' } as const;
    await harness.useTarget('organization', admin);
    await save(ORGANIZATION_ID);
    const next = { apiKey: 'gw_next' };
    const forbidden = { code: 'forbidden', status: 403 };
    const failed = { code: 'failed', serverCode: 'secure_storage_failed' };
    harness.answerAuthorize(403);
    harness.resetRequests();
    expect(await connectHosted(next)).toEqual(forbidden);
    harness.answerAuthorize('allow');
    for (const membership of [
      { role: 'MEMBER' },
      { role: 'OWNER', entitled: false },
    ] as const) {
      await harness.useTarget('organization', membership);
      expect(await connectHosted(next)).toEqual(forbidden);
    }
    expect(harness.modelRequests()).toBe(0);
    await harness.useTarget('organization', admin);
    harness.grantHostedRole(REFUSED_ORGANIZATION_ID, admin);
    expect(
      await connectHosted({ ...next, organizationId: REFUSED_ORGANIZATION_ID }),
    ).toEqual(failed);
    const revoked = harness.hostedSession({
      onAuthorize: (call) => {
        if (call === 3) harness.answerAuthorize(403);
      },
    });
    expect(await connectHosted(next, revoked)).toEqual(forbidden);
    harness.answerAuthorize('allow');
    const before = saves();
    const changed = harness.hostedSession({
      onAuthorize: async (call): Promise<void> => {
        if (call !== 3) return;
        await harness.useTarget('organization', {
          accountId: 'another-account',
        });
        throw new SettingsOperationError({ code: 'uncertain' });
      },
    });
    expect(await connectHosted(next, changed)).toEqual({ code: 'uncertain' });
    expect(saves()).toBe(before);
    await harness.useTarget('organization', admin);
    expect(await storedKey(ORGANIZATION_ID)).toBe(SECRET);
    const switched = harness.hostedSession({
      onAuthorize: async (call) => {
        if (call === 2)
          await harness.useTarget('organization', {
            accountId: 'another-account',
          });
      },
    });
    expect(await connectHosted(next, switched)).toEqual(failed);
    await harness.useTarget('personal');
    expect(await connectDevice(next)).toEqual({
      code: 'failed',
      status: 409,
      serverCode: 'stale_scope',
    });
    expect(await storedKey(ORGANIZATION_ID)).toBe(SECRET);
  });

  it('checks an added gateway without keeping its key when asked not to', async () => {
    const expectedOrganizationId = await harness.useTarget('personal');
    const input = { apiKey: SECRET, saveKey: false };
    expect(
      await connectHosted(
        { ...input, expectedOrganizationId },
        undefined,
        'account',
      ),
    ).toBe('connected');
    await harness.useTarget('organization', { role: 'OWNER' });
    expect(await connectHosted(input)).toBe('connected');
    expect(harness.modelRequests()).toBe(2);
    expect(target.changes).toEqual([]);
  });

  it('sends a key only to its gateway, and never returns, records or reports it', async () => {
    const outputs: unknown[] = [];
    const use = async (organizationId: string): Promise<void> => {
      const input = { organizationId, baseUrl: GATEWAY_URL, apiKey: SECRET };
      outputs.push(
        await validate(organizationId),
        await settings.saveModelGatewayCredentialInOrder(input),
        await saveFromSettings(input),
      );
    };
    for (const kind of TARGETS)
      for (const answer of ['models', 401, 500] as const) {
        const organizationId = await harness.useTarget(kind, { role: 'ADMIN' });
        harness.answer(answer);
        await use(organizationId);
        if (kind === 'personal') continue;
        const connect = kind === 'device' ? connectDevice : connectHosted;
        outputs.push(await connect({ apiKey: SECRET }));
      }
    harness.answer('models');
    await use(REFUSED_ORGANIZATION_ID);
    const personal = await harness.useTarget('personal');
    daemon.writesFail = true;
    await use(personal);
    cleanups.push(harness.failSecureStorageReads());
    await use(personal);
    expect(mockReports.length).toBeGreaterThan(0);
    for (const evidence of [
      outputs,
      runtime.validations,
      runtime.rejections,
      rejections,
      mockReports,
    ])
      expect(secretPaths(evidence, SECRET)).toEqual([]);
    const carriers = harness.requests.filter(
      (request) => secretPaths(request, SECRET).length > 0,
    );
    expect(carriers.length).toBeGreaterThan(30);
    for (const { url, body, headers } of carriers) {
      expect([url, body]).toEqual([`${GATEWAY_URL}/v1/models`, null]);
      expect(
        Object.keys(headers)
          .filter((name) => headers[name]?.includes(SECRET))
          .sort(),
      ).toEqual(['authorization', 'x-api-key']);
    }
  });

  it('gives each request the newest key, and drops one only when the gateway refuses that key', async () => {
    const organizationId = await harness.useTarget('organization');
    const broker = await brokerRoute(organizationId);
    const slash = await brokerRoute(organizationId, `${GATEWAY_URL}/`);
    expect(await broker.read()).toBeNull();
    await save(organizationId);
    const first = await broker.read();
    expect(first?.token).toBe(SECRET);
    expect((await slash.read())?.token).toBe(SECRET);
    await save(organizationId, 'gw_rotated');
    const rotated = await broker.read();
    expect(rotated?.token).toBe('gw_rotated');
    await broker.refuse(401, first?.version);
    await broker.refuse(403, rotated?.version);
    expect((await broker.read())?.token).toBe('gw_rotated');
    expect(published).toEqual([]);
    await broker.refuse(401, rotated?.version);
    expect(await broker.read()).toBeNull();
    expect(await turnKey(organizationId)).toEqual({ rejected: NO_KEY });
    expect(await keyRow(organizationId)).toMatchObject({
      hasKey: true,
      lastError: 'Gateway returned HTTP 401.',
    });
    expect(published).toEqual([organizationId]);
  });

  it('records a refused key for an organization id in another case, even if no window hears of it', async () => {
    const organizationId = await harness.useTarget('organization');
    const lettered = 'abcdef12-3456-4789-8abc-def012345678';
    await changeAccount(({ organizations, enforcedSettings }) => ({
      organizations: organizations?.map((held) => ({ ...held, id: lettered })),
      enforcedSettings: enforcedSettings?.map((held) => ({
        ...held,
        organizationId: lettered,
      })),
    }));
    expect(organizationId).toBe(ORGANIZATION_ID);
    await save(lettered);
    const { credentialVersion } = await lease(lettered);
    jest.spyOn(published, 'push').mockImplementation(() => {
      throw new Error('window destroyed');
    });
    await routing.markOrgGatewayCredentialRejected(
      lettered.toUpperCase(),
      401,
      credentialVersion,
    );
    expect(await keyRow(lettered)).toMatchObject({
      lastError: 'Gateway returned HTTP 401.',
    });
  });

  it('persists a rejected gateway key even without host hooks', async (): Promise<void> => {
    const organizationId = await harness.useTarget('organization');
    await save(organizationId);
    const { credentialVersion } = await lease(organizationId);
    resetAgentHostHooksForTests();
    await expect(
      routing.markOrgGatewayCredentialRejected(
        organizationId,
        401,
        credentialVersion,
      ),
    ).rejects.toBeInstanceOf(AgentHostHooksNotConfiguredError);
    expect(await keyRow(organizationId)).toMatchObject({
      lastError: 'Gateway returned HTTP 401.',
    });
  });

  it('uses no key fetched for an account that has since switched or signed out', async () => {
    const organizationId = await harness.useTarget('organization');
    await save(organizationId);
    const account = await signedIn();
    const broker = await brokerRoute(organizationId);
    for (const [leave, read, answer] of [
      [
        (): Promise<void> => changeAccount(otherAccount),
        (): Promise<{ token: string; version?: string } | null> =>
          broker.read(),
        null,
      ],
      [
        accountStore.clearCanopyCloudAccount,
        (): Promise<{ token: string; version?: string } | null> =>
          broker.read(),
        null,
      ],
      [
        (): Promise<void> => changeAccount(otherAccount),
        (): Promise<unknown> => turnKey(organizationId),
        { rejected: NO_KEY },
      ],
    ] as const) {
      daemon.afterLease = leave;
      expect(await read()).toEqual(answer);
      expect(daemon.afterLease).toBeNull();
      await accountStore.saveCanopyCloudAccount(account);
    }
    expect(await turnKey(organizationId)).toBe(SECRET);
  });

  it('refuses only the gateway a turn used when imported keys carry the same time', async () => {
    const organizationId = await harness.useGatewayList([
      LITELLM_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
    ]);
    const record = (gatewayId: string, apiKey: string): object => ({
      accountId: HARNESS_ACCOUNT_ID,
      organizationId,
      gatewayId,
      apiKey,
      baseUrlAtSave: GATEWAY_URL,
      updatedAt: '2026-12-18T00:00:00.000Z',
    });
    const slot = (...gateway: string[]): string =>
      modelGatewayCredentialKey(HARNESS_ACCOUNT_ID, organizationId, ...gateway);
    await seed(
      target,
      'model-gateway',
      encodeModelGatewayDocument(
        standIn<Parameters<typeof encodeModelGatewayDocument>[0]>({
          version: 2,
          records: {
            [slot()]: record(LITELLM_GATEWAY_ID, 'gw_one'),
            [slot(LITELLM_2_GATEWAY_ID)]: record(
              LITELLM_2_GATEWAY_ID,
              'gw_two',
            ),
          },
        }),
      ),
    );
    const first = await lease(organizationId, {
      aiGatewayId: LITELLM_GATEWAY_ID,
    });
    const second = await lease(organizationId, {
      aiGatewayId: LITELLM_2_GATEWAY_ID,
    });
    expect(first.apiKey).toBe('gw_one');
    expect(second.apiKey).toBe('gw_two');
    expect(first.credentialVersion).not.toBe(second.credentialVersion);
    const before = published.length;
    await routing.markOrgGatewayCredentialRejected(
      organizationId,
      401,
      second.credentialVersion,
    );
    expect(await heldKeys()).toEqual({
      [LITELLM_GATEWAY_ID]: 'gw_one, default slot',
      [LITELLM_2_GATEWAY_ID]: 'gw_two, refused',
    });
    expect(
      await turnKey(organizationId, { aiGatewayId: LITELLM_GATEWAY_ID }),
    ).toBe('gw_one');
    expect(published).toHaveLength(before + 1);
  });

  it('keeps each gateway with its own key and models through a new default and a removal', async () => {
    const all = [BOB_GATEWAY_ID, LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID];
    const organizationId = await harness.useGatewayList(all);
    const keep = (gatewayId: string, apiKey: string): Promise<unknown> =>
      saveFromSettings({
        organizationId,
        gatewayId,
        apiKey,
        ...(gatewayId === BOB_GATEWAY_ID
          ? { baseUrl: SELF_HOSTED_BOB_URL, kind: 'ibm-bob' }
          : { kind: 'litellm' }),
      });
    for (const [gatewayId, apiKey] of [
      [BOB_GATEWAY_ID, 'gw_bob'],
      [LITELLM_GATEWAY_ID, 'gw_one'],
      [LITELLM_2_GATEWAY_ID, 'gw_two'],
    ] as const)
      expect(await keep(gatewayId, apiKey)).toEqual({
        valid: true,
        error: null,
      });
    expect(
      await save(organizationId, 'gw_wrong', {
        gatewayId: LITELLM_2_GATEWAY_ID,
        baseUrl: SELF_HOSTED_BOB_URL,
      }),
    ).toBe('refused');
    const kept = {
      [BOB_GATEWAY_ID]: 'gw_bob',
      [LITELLM_GATEWAY_ID]: 'gw_one',
      [LITELLM_2_GATEWAY_ID]: 'gw_two',
    };
    expect(await heldKeys()).toEqual({
      ...kept,
      [BOB_GATEWAY_ID]: 'gw_bob, default slot',
    });

    const stop = startModelGatewayStaleKeyCleanup();
    cleanups.push(stop);
    await harness.useGatewayList([
      LITELLM_GATEWAY_ID,
      BOB_GATEWAY_ID,
      LITELLM_2_GATEWAY_ID,
    ]);
    const reordered = {
      ...kept,
      [LITELLM_GATEWAY_ID]: 'gw_one, default slot',
    };
    await eventually(async () =>
      Boolean((await heldKeys())[LITELLM_GATEWAY_ID]?.includes('default slot')),
    );
    stop();
    expect(await heldKeys()).toEqual(reordered);

    setCurrentModelGatewayAccount(await signedIn());
    cleanups.push(() => setCurrentModelGatewayAccount(null));
    const models = ['org-litellm-opus', 'org-bob-fast', 'org-litellm2-opus'];
    expect(
      listOrgGatewayModelsForOrganization(AI_GATEWAY_MODELS, organizationId),
    ).toEqual(models.map((id) => orgGatewayModelId(id, organizationId)));
    const routes = await Promise.all(
      models.map(async (id) => {
        const entry = resolveGatewayModelEntry(
          orgGatewayModelId(id, organizationId),
        );
        if (!entry) throw new Error(`No model ${id}`);
        const { baseUrl, apiKey } = await routing.resolveOrgGatewayCredential(
          entry,
          { kind: 'organization', organizationId },
        );
        const { inferenceAdapter } =
          routing.orgGatewayInferenceAdapterOption(entry);
        return [baseUrl, apiKey, inferenceAdapter?.kind];
      }),
    );
    expect(routes).toEqual([
      [GATEWAY_URL, 'gw_one', undefined],
      [SELF_HOSTED_BOB_URL, 'gw_bob', 'ibm-bob'],
      [GATEWAY_URL, 'gw_two', undefined],
    ]);

    const clear = settings.clearModelGatewayCredentialForRemovedGateway;
    expect(await clear(organizationId, 'another-account')).toBe(false);
    await clear(
      organizationId,
      HARNESS_ACCOUNT_ID,
      gatewayUrlFingerprint(GATEWAY_URL) ?? undefined,
      { gatewayId: LITELLM_GATEWAY_ID, wasDefault: true },
    );
    expect(await heldKeys()).toEqual(reordered);
    await createSettingsWriteFollowUps({
      refreshWithRetry: () => Promise.resolve(),
    })(
      'organization.settings.ai-gateways.remove',
      {
        organizationId,
        gatewayId: LITELLM_2_GATEWAY_ID,
        expectedRevision: 'r1',
      },
      HARNESS_ACCOUNT_ID,
    )?.();
    expect(await heldKeys()).toEqual({
      [BOB_GATEWAY_ID]: 'gw_bob',
      [LITELLM_GATEWAY_ID]: 'gw_one, default slot',
    });
    expect(await clear(organizationId, HARNESS_ACCOUNT_ID)).toBe(true);
    expect(await heldKeys()).toEqual({});
  });

  it.each([
    ['moved', { [LITELLM_2_GATEWAY_ID]: OTHER_URL }],
    ['was removed', {}],
  ])(
    'clears the key of an organization gateway that %s, once the background service agrees',
    async (_case, second) => {
      const organizationId = await harness.useGatewayList([
        LITELLM_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      const first = { [LITELLM_GATEWAY_ID]: GATEWAY_URL };
      const both = { ...first, [LITELLM_2_GATEWAY_ID]: GATEWAY_URL };
      await reportGateways(both);
      for (const gatewayId of Object.keys(both))
        await save(organizationId, SECRET, { gatewayId });
      let passes = 0;
      const readPersonalGatewayList = jest.fn();
      cleanups.push(
        startModelGatewayStaleKeyCleanup({
          readPersonalGatewayList,
          onPassSettled: () => {
            passes += 1;
          },
        }),
      );
      await eventually(() => passes === 1);
      daemon.behind = true;
      daemon.catchesUp = false;
      await reportGateways({ ...first, ...second });
      await eventually(() => passes === 2);
      expect(Object.keys(await heldKeys())).toHaveLength(2);
      daemon.catchesUp = true;
      await reportGateways({ ...first, ...second });
      await eventually(() => passes === 3);
      expect(Object.keys(await heldKeys())).toEqual([LITELLM_GATEWAY_ID]);
      expect(readPersonalGatewayList).not.toHaveBeenCalled();
    },
  );

  it('names an old Personal key for the gateway it was saved for, and clears it only when that gateway is really gone', async () => {
    const organizationId = await harness.useTarget('personal');
    await save(organizationId, 'gw_old');
    const both = [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID];
    await listPersonalGateways(organizationId, both);
    daemon.failure = { kind: 'storageUnavailable' };
    let passes = 0;
    let listed = both;
    cleanups.push(
      startModelGatewayStaleKeyCleanup({
        readPersonalGatewayList: () =>
          Promise.resolve({
            organizationId,
            gateways: listed.map((gatewayId) => ({
              gatewayId,
              baseUrl: GATEWAY_URL,
            })),
          }),
        onPassSettled: () => {
          passes += 1;
        },
      }),
    );
    await eventually(() => passes === 1);
    daemon.failure = null;
    const show = async (order: string[]): Promise<string[]> => {
      const before = passes;
      await listPersonalGateways(organizationId, order);
      await eventually(() => passes > before);
      return Object.keys(await heldKeys());
    };
    expect(await show([...both].reverse())).toEqual([LITELLM_GATEWAY_ID]);
    expect(await show([LITELLM_2_GATEWAY_ID])).toEqual([LITELLM_GATEWAY_ID]);
    await show(both);
    listed = [LITELLM_2_GATEWAY_ID];
    expect(await show([LITELLM_2_GATEWAY_ID])).toEqual([]);
  });

  it('shows a Personal gateway’s models once its unconfirmed key turns out to be saved', async () => {
    const organizationId = await harness.useTarget('personal');
    await listPersonalGateways(organizationId, [LITELLM_GATEWAY_ID]);
    const shown = (): number =>
      listOrgGatewayModelsForOrganization(AI_GATEWAY_MODELS, organizationId)
        .length;
    setCurrentModelGatewayAccount(await signedIn());
    await refreshPersonalGatewayKey();
    expect(shown()).toBe(0);
    const stop = settings.startModelGatewayCustodyKeyChangeBroadcasts();
    daemon.saveReply = 'unconfirmed';
    await save(organizationId, SECRET, { gatewayId: LITELLM_GATEWAY_ID });
    await eventually(() => shown() > 0);
    stop();
    setCurrentModelGatewayAccount(null);
    await refreshPersonalGatewayKey();
  });

  it.each(TARGETS)(
    'shows a change to the %s key made outside Settings, and to no other key',
    async (kind) => {
      const organizationId = await harness.useTarget(kind);
      const shown = new Set<string>();
      cleanups.push(
        callers.subscribeModelGatewayCustodyKeyChanges((id) => shown.add(id)),
      );
      await eventually(() => shown.has(organizationId) && shown.has(DEVICE_ID));
      shown.clear();
      await save(organizationId);
      await eventually(() => shown.has(organizationId));
      expect(shown.has(DEVICE_ID)).toBe(kind === 'device');
    },
  );

  it('changes the device gateway from Settings and for an agent, refusing either on stale information', async () => {
    await harness.useTarget('device');
    expect(await readDevice()).toMatchObject({ gateway: null });
    const saved = { baseUrl: GATEWAY_URL, enabled: false, models: [] };
    expect(await updateDevice({ baseUrl: GATEWAY_URL })).toMatchObject({
      ok: true,
      value: saved,
    });
    expect((await readDevice()).gateway).toMatchObject(saved);
    expect(
      await updateDevice({ baseUrl: OTHER_URL, expectedRevision: 'absent' }),
    ).toMatchObject({
      ok: false,
      error: { status: 409, serverCode: 'stale_revision' },
    });

    const approve = jest
      .spyOn(prompts, 'requestApprovalDecision')
      .mockResolvedValue({
        kind: 'decision',
        by: 'client',
        decision: { behavior: 'allow', scope: 'once' },
      });
    cleanups.push(() => approve.mockRestore());
    const run = (action: AiGatewayAction): Promise<unknown> =>
      outcomeOf(
        executeDesktopAiGateway(
          action,
          standIn<Parameters<typeof executeDesktopAiGateway>[1]>({
            scope: { workspaceId: 'w', worktreeId: 't', chatId: 'c' },
            host: { settingsWindow: () => ({}) },
          }),
        ),
      );
    const get = (expectedOrganizationId: string): Promise<unknown> =>
      run({
        type: 'settings.ai_gateway.get',
        scope: { kind: 'personal', expectedOrganizationId },
      });
    const update = (expectedRevision: string): Promise<unknown> =>
      run({
        type: 'settings.ai_gateway.update',
        scope: { kind: 'personal', expectedOrganizationId: DEVICE_ID },
        expectedRevision,
        patch: { displayName: 'Device gateway' },
      });
    expect(await get(ORGANIZATION_ID)).toEqual({
      rejected: 'Stale gateway scope',
    });
    expect(await update('absent')).toEqual({
      rejected: 'Stale gateway revision',
    });
    expect(
      await update((await readDevice()).gateway?.revision ?? ''),
    ).toMatchObject({ status: 'updated' });
    expect(await get(DEVICE_ID)).toMatchObject({
      gateway: { baseUrl: GATEWAY_URL, displayName: 'Device gateway' },
    });
  });

  async function deviceToMigrate(
    hostedUrl: string | null,
    onWrite?: (revision?: string) => Promise<unknown>,
  ): Promise<{ personal: string; writes: unknown[] }> {
    await harness.useTarget('device');
    await updateDevice({ baseUrl: GATEWAY_URL });
    await save(DEVICE_ID);
    const { gateway } = await readDevice();
    const personal = await harness.useTarget('personal');
    const service = getAccountOrganizationSettingsService();
    const writes: unknown[] = [];
    const hosted = { ...gateway, organizationId: personal, revision: 'hosted' };
    const spies = [
      jest.spyOn(service, 'read').mockImplementation(() =>
        Promise.resolve({
          ok: true,
          result: standIn({
            gateway:
              writes.length > 0
                ? hosted
                : hostedUrl && { ...hosted, baseUrl: hostedUrl },
          }),
        }),
      ),
      jest.spyOn(service, 'write').mockImplementation(async ({ input }) => {
        await onWrite?.(gateway?.revision);
        writes.push(input);
        return { ok: true, result: standIn({}) };
      }),
    ];
    cleanups.push(() => {
      for (const spy of spies) spy.mockRestore();
    });
    return { personal, writes };
  }

  it('moves this computer’s gateway and key to the account', async () => {
    const { personal, writes } = await deviceToMigrate(null);
    await migration.chooseLocalModelGatewayMigration('device', 'absent');
    expect(writes).toMatchObject([
      {
        expectedOrganizationId: personal,
        expectedRevision: 'absent',
        baseUrl: GATEWAY_URL,
      },
    ]);
    expect(await storedKey(personal)).toBe(SECRET);
    expect((await readDevice()).gateway).toBeNull();
  });

  it('keeps a device gateway edited while it was moving, then finishes the move on its own', async () => {
    const { personal } = await deviceToMigrate(null, (expectedRevision) =>
      callers.updateModelGatewayDevice({
        expectedOrganizationId: DEVICE_ID,
        expectedRevision,
        displayName: 'Edited meanwhile',
      }),
    );
    await migration.chooseLocalModelGatewayMigration('device', 'absent');
    expect(await storedKey(personal)).toBe(SECRET);
    expect((await readDevice()).gateway).toMatchObject({
      displayName: 'Edited meanwhile',
    });
    cleanups.push(migration.startLocalModelGatewayMigration());
    await eventually(async () => (await readDevice()).gateway === null);
    expect(await storedKey(personal)).toBe(SECRET);
  });

  it('tells the user once that the account has another gateway, and keeps the one they choose', async () => {
    await deviceToMigrate(OTHER_URL);
    const notices: string[] = [];
    const live = (): boolean => false;
    const focused = standIn<BrowserWindow>({
      isDestroyed: live,
      webContents: {
        isDestroyed: live,
        isCrashed: live,
        mainFrame: { isDestroyed: live, detached: false },
        send: (channel: string) => notices.push(channel),
      },
    });
    const focus = jest
      .spyOn(BrowserWindow, 'getFocusedWindow')
      .mockReturnValue(focused);
    cleanups.push(() => focus.mockRestore());
    const pass = async (asked: number): Promise<string[]> => {
      const stop = migration.startLocalModelGatewayMigration();
      await eventually(() => focus.mock.calls.length >= asked);
      await new Promise((resolve) => setTimeout(resolve, 250));
      stop();
      return notices.filter(
        (channel) =>
          channel === IPC_CHANNELS.localModelGatewayMigrationConflict,
      );
    };
    expect(await pass(1)).toHaveLength(1);
    expect(await pass(2)).toHaveLength(1);
    expect(focus).toHaveBeenCalledTimes(2);
    await migration.chooseLocalModelGatewayMigration('account', 'hosted');
    expect(await pass(2)).toHaveLength(1);
    expect(focus).toHaveBeenCalledTimes(2);
    expect((await readDevice()).gateway).toMatchObject({
      baseUrl: GATEWAY_URL,
    });
  });

  it('opens network access only for the device gateway’s current host', async () => {
    await harness.useTarget('device');
    const hosts = callers.getCachedModelGatewayDeviceHosts;
    const becomes = (url: string): Promise<void> =>
      eventually(() => hosts().join() === new URL(url).hostname);
    await callers.primeModelGatewayDeviceHosts();
    expect(hosts()).toEqual([]);
    await updateDevice({ baseUrl: GATEWAY_URL });
    await becomes(GATEWAY_URL);
    await updateDevice({ baseUrl: OTHER_URL });
    await becomes(OTHER_URL);
    const { gateway } = await readDevice();
    daemon.deviceUnreadable = true;
    await expect(
      callers.readModelGatewayDeviceSnapshot('account'),
    ).rejects.toThrow('Secure storage unavailable');
    expect(hosts()).toEqual([new URL(OTHER_URL).hostname]);
    await callers.updateModelGatewayDevice({
      expectedOrganizationId: DEVICE_ID,
      expectedRevision: gateway?.revision,
      baseUrl: GATEWAY_URL,
    });
    await eventually(() => hosts().length === 0);
    daemon.deviceUnreadable = false;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
    cleanups.push(() => clock.mockRestore());
    await becomes(GATEWAY_URL);
  });

  it('keeps organization turns working while the device gateway cannot be read', async () => {
    const organizationId = await harness.useTarget('organization');
    await save(organizationId);
    daemon.deviceUnreadable = true;
    expect(await turnKey(organizationId)).toBe(SECRET);
    const isDevice = callers.isModelGatewayDeviceRoute;
    expect(await isDevice(organizationId.toUpperCase())).toBe(false);
    for (const id of [DEVICE_ID, REFUSED_ORGANIZATION_ID])
      await expect(isDevice(id)).rejects.toThrow('Secure storage unavailable');
  });

  registerModelGatewayCustodyCallersSuite({
    useTarget: (kind) => harness.useTarget(kind),
    fail: (failure) => {
      daemon.failure = failure;
    },
    check: (organizationId) => validate(organizationId),
    save: (organizationId) => save(organizationId),
    shown: (organizationId) => keyRow(organizationId),
    modelRequests: () => harness.modelRequests(),
  });
});
