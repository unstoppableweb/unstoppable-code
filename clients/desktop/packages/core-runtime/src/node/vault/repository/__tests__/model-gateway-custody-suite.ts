import { createHash } from 'node:crypto';
import { createFakeSecretProtection } from '../../../../platform/testing/fake-secret-protection';
import type {
  CloudAccountAuthority,
  CloudAccountAuthorityRead,
} from '../../../cloud-account/authority';
import {
  readCloudAccountRecord,
  type CloudAccountRecord,
} from '../../../cloud-account/record';
import { vaultFamilyExecutionReadServed } from '../../execution-read-module';
import {
  DAEMON_VAULT_FAMILY_ROWS,
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  MODEL_GATEWAY_CUSTODY_PURPOSE,
  MODEL_GATEWAY_FAMILY_ROW,
  servedVaultFamilySeed,
  vaultFamilyJournalSlot,
  type DaemonVaultFamilyRow,
} from '../../families';
import { vaultFamilySeedServed } from '../../family-seed-module';
import type { VaultFamilyAuthority } from '../../github-credential-authority';
import {
  encodeLocalModelGatewayDocument,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  type LocalModelGatewayDocument,
} from '../../local-model-gateway-document';
import {
  createModelGatewayCustody,
  type ModelGatewayAuthorization,
  type ModelGatewayCustody,
  type ModelGatewayCustodyChange,
  type ModelGatewayLease,
  type ModelGatewayMutationFence,
} from '../../model-gateway-custody';
import {
  createModelGatewayCustodyFamily,
  type ModelGatewayCustodyFamily,
} from '../../model-gateway-family';
import {
  accountModelGatewayBaseUrls,
  gatewayUrlFingerprint,
  MODEL_GATEWAY_REJECTION_ERROR,
  modelGatewayCredentialKey,
  parseModelGatewayDocument,
  type ModelGatewayDocument,
} from '../../model-gateway-document';
import { openVaultReadRepository } from '../read-repository';
import type { VaultStoreFaults } from '../store';
import { storeFixtureClock, storeFolder } from './store-fixtures';

const identity = { brandId: 'canopy', build: 'development' };
export const ACCOUNT_ID = 'acct-gateway-10597';
export const OTHER_ACCOUNT_ID = 'acct-other-10597';
export const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
export const DEVICE_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
export const LITELLM_ID = '44444444-4444-4444-8444-444444444444';
const LITELLM_2_ID = '55555555-5555-4555-8555-555555555555';
const PERSONAL_A_ID = '66666666-6666-4666-8666-666666666666';
const PERSONAL_B_ID = '77777777-7777-4777-8777-777777777777';
export const GATEWAY_URL = 'https://gateway.example.test';
const MOVED_URL = 'https://moved.example.test';
export const DEVICE_URL = 'https://device.example.test';
const generation = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

interface Policy {
  readonly gatewayId?: string;
  readonly baseUrl: string;
  readonly gatewayKind?: 'ibm-bob' | 'litellm';
}

export function entry(
  options: {
    readonly accountId?: string;
    readonly personal?: boolean;
    readonly role?: 'OWNER' | 'ADMIN' | 'MEMBER';
    readonly policies?: readonly Policy[];
    readonly personalGateways?: readonly string[];
    readonly fingerprints?: boolean;
  } = {},
): CloudAccountRecord {
  const personalRoute = (gatewayId: string): Record<string, unknown> => ({
    kind: 'model-gateway',
    organizationId: PERSONAL_ORGANIZATION_ID,
    gatewayId,
    baseUrl: DEVICE_URL,
    models: [],
    enforced: false,
    promptCachePassthrough: true,
  });
  const [personalDefault] = options.personalGateways ?? [];
  const policies = options.policies ?? [
    { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
  ];
  const fingerprintOf = (baseUrl: string): string => {
    const fingerprint = gatewayUrlFingerprint(baseUrl);
    if (fingerprint === null) throw new Error('Invalid test gateway URL');
    return fingerprint;
  };
  const record = readCloudAccountRecord({
    apiKey: 'csk_account_credential',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    account: {
      id: options.accountId ?? ACCOUNT_ID,
      name: 'Gateway account',
      email: 'gateway@example.test',
      role: 'DEVELOPER',
    },
    ...(options.personal === false
      ? {}
      : { personalOrganizationId: PERSONAL_ORGANIZATION_ID }),
    ...(personalDefault === undefined
      ? {}
      : {
          personalModelGateway: personalRoute(personalDefault),
          personalModelGateways: (options.personalGateways ?? []).map(
            personalRoute,
          ),
        }),
    organizations: [
      {
        id: ORGANIZATION_ID,
        name: 'Gateway org',
        role: options.role ?? 'MEMBER',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    ...(options.fingerprints && policies[0]
      ? {
          organizationModelGatewayConfigs: [
            {
              organizationId: ORGANIZATION_ID,
              enabled: true,
              configured: true,
              baseUrlFingerprint: fingerprintOf(policies[0].baseUrl),
              gateways: policies.flatMap((policy) =>
                policy.gatewayId
                  ? [
                      {
                        gatewayId: policy.gatewayId,
                        enabled: true,
                        baseUrlFingerprint: fingerprintOf(policy.baseUrl),
                      },
                    ]
                  : [],
              ),
            },
          ],
        }
      : {}),
    enforcedSettings: [
      {
        organizationId: ORGANIZATION_ID,
        organizationName: 'Gateway org',
        policies: policies.map((policy) => ({
          kind: 'model-gateway',
          ...(policy.gatewayId ? { gatewayId: policy.gatewayId } : {}),
          ...(policy.gatewayKind ? { gatewayKind: policy.gatewayKind } : {}),
          baseUrl: policy.baseUrl,
          models: [],
          enforced: false,
          promptCachePassthrough: true,
        })),
      },
    ],
  });
  if (!record) throw new Error('Invalid test account entry');
  return record;
}

const active = (row: DaemonVaultFamilyRow): DaemonVaultFamilyRow => ({
  ...row,
  state: 'active',
});
const reserved = (row: DaemonVaultFamilyRow): DaemonVaultFamilyRow => ({
  ...row,
  state: 'reserved',
});

export interface Subject {
  readonly custody: ModelGatewayCustody;
  readonly cloud: {
    record: CloudAccountRecord | null;
    read?: CloudAccountAuthorityRead | Error;
  };
  readonly legacy: {
    account: string | null | Error;
    device: string | null | Error;
  };
  readonly raw: {
    readonly account: VaultFamilyAuthority;
    readonly device: VaultFamilyAuthority;
  };
  readonly changes: ModelGatewayCustodyChange[];
  readonly clock: { now: number };
  accountDocument(): Promise<ModelGatewayDocument | null>;
  deviceDocument(): Promise<unknown>;
  dispose(): void;
}

export async function subject(
  options: {
    readonly reserved?: boolean;
    readonly afterAccountRead?: () => Promise<void>;
    readonly afterAccountWrite?: () => Promise<void>;
    readonly afterDeviceRead?: () => Promise<void>;
    readonly afterDeviceWrite?: () => Promise<void>;
    readonly beforeAccountImport?: () => Promise<void>;
    readonly faults?: VaultStoreFaults;
    readonly deviceOrganizationId?: string;
  } = {},
): Promise<Subject> {
  const dir = storeFolder();
  const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
  const store = await dir.opened(options.faults);
  const opened = await openVaultReadRepository({
    store,
    slots: kit.port,
    signal: new AbortController().signal,
    clock: storeFixtureClock,
  });
  if (opened.kind !== 'opened') throw new Error('Initialization refused');
  const reader = opened.vault;
  const legacy: Subject['legacy'] = { account: null, device: null };
  function family(
    row: DaemonVaultFamilyRow,
    file: () => string | null | Error,
    afterRead?: () => Promise<void>,
    afterWrite?: () => Promise<void>,
    beforeImport?: () => Promise<void>,
  ): ModelGatewayCustodyFamily {
    const journal = reader.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    let writers = 0;
    let journals = 0;
    const legacyGeneration = (): Promise<string | null> => {
      const bytes = file();
      if (bytes instanceof Error) return Promise.reject(bytes);
      return Promise.resolve(bytes === null ? null : generation(bytes));
    };
    const composed = createModelGatewayCustodyFamily({
      row: active(row),
      identity,
      repository: () => Promise.resolve(reader.repository),
      probeKeyIfDue: () => reader.probeKeyIfDue(),
      writer: () =>
        ++writers === 1
          ? Promise.resolve(reader.writer(row.family))
          : Promise.reject(new Error('The writer is issued once.')),
      journal: () =>
        ++journals === 1
          ? Promise.resolve(journal)
          : Promise.reject(new Error('The journal is issued once.')),
      legacyGeneration,
    });
    return {
      ...composed,
      row,
      put: {
        put: async (
          material: Uint8Array,
        ): ReturnType<ModelGatewayCustodyFamily['put']['put']> => {
          const put = await composed.put.put(material);
          await afterWrite?.();
          return put;
        },
      },
      authority: {
        ...composed.authority,
        resolve: async (
          purpose: string,
        ): ReturnType<VaultFamilyAuthority['resolve']> => {
          const read = await composed.authority.resolve(purpose);
          await afterRead?.();
          return read;
        },
        importIfAbsent: async (
          input: Parameters<VaultFamilyAuthority['importIfAbsent']>[0],
        ): ReturnType<VaultFamilyAuthority['importIfAbsent']> => {
          await beforeImport?.();
          return composed.authority.importIfAbsent(input);
        },
      },
    };
  }
  const shape = (row: DaemonVaultFamilyRow): DaemonVaultFamilyRow =>
    options.reserved ? reserved(row) : active(row);
  const account = family(
    shape(MODEL_GATEWAY_FAMILY_ROW),
    () => legacy.account,
    options.afterAccountRead,
    options.afterAccountWrite,
    options.beforeAccountImport,
  );
  const device = family(
    shape(LOCAL_MODEL_GATEWAY_FAMILY_ROW),
    () => legacy.device,
    options.afterDeviceRead,
    options.afterDeviceWrite,
  );
  const cloud: Subject['cloud'] = { record: entry() };
  const cloudAccount: Pick<CloudAccountAuthority, 'read'> = {
    read: () =>
      cloud.read instanceof Error
        ? Promise.reject(cloud.read)
        : Promise.resolve(
            cloud.read ??
              (cloud.record
                ? {
                    kind: 'ok',
                    record: cloud.record,
                    credentialGeneration: 1,
                    sessionExpired: false,
                  }
                : { kind: 'inactive' }),
          ),
  };
  const clock = { now: Date.parse('2026-12-19T10:00:00.000Z') };
  const custody = createModelGatewayCustody({
    account,
    device,
    cloudAccount,
    now: () => new Date(clock.now),
    mintDeviceOrganizationId: () =>
      options.deviceOrganizationId ?? DEVICE_ORGANIZATION_ID,
  });
  const changes: ModelGatewayCustodyChange[] = [];
  custody.onChange((change) => changes.push(change));
  async function text(authority: VaultFamilyAuthority): Promise<string | null> {
    const resolved = await authority.resolve(MODEL_GATEWAY_CUSTODY_PURPOSE);
    if (resolved.kind !== 'available') return null;
    try {
      return Buffer.from(resolved.material).toString('utf8');
    } finally {
      resolved.material.fill(0);
    }
  }
  return {
    custody,
    cloud,
    legacy,
    raw: { account: account.authority, device: device.authority },
    changes,
    clock,
    accountDocument: async () => {
      const read = await text(account.authority);
      return read === null ? null : parseModelGatewayDocument(read);
    },
    deviceDocument: async () => {
      const read = await text(device.authority);
      if (read === null) return null;
      const parsed: unknown = JSON.parse(read);
      return parsed;
    },
    dispose: () => {
      reader.dispose();
      store.close();
      dir.remove();
    },
  };
}

const lease = (
  target: Subject,
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): ReturnType<ModelGatewayCustody['lease']> =>
  target.custody.lease({
    organizationId,
    baseUrl,
    ...(gatewayId ? { gatewayId } : {}),
  });

const value = (
  result: Awaited<ReturnType<ModelGatewayCustody['lease']>>,
): string | null => (result.kind === 'available' ? result.value : null);

const seedOf = (
  target: Subject,
  family: 'model-gateway' | 'local-model-gateway',
): VaultFamilyAuthority => {
  const found = target.custody
    .seedFamilies()
    .find((candidate) => candidate.row.family === family);
  if (!found) throw new Error('No seed family');
  return found.authority;
};

export function seed(
  target: Subject,
  family: 'model-gateway' | 'local-model-gateway',
  text: string,
): ReturnType<VaultFamilyAuthority['importIfAbsent']> {
  if (family === 'model-gateway') target.legacy.account = `cipher:${text}`;
  else target.legacy.device = `cipher:${text}`;
  return seedOf(target, family).importIfAbsent({
    source: identity,
    legacyGeneration: generation(`cipher:${text}`),
    material: Buffer.from(text, 'utf8'),
  });
}

function deviceDocument(
  overrides: Partial<LocalModelGatewayDocument> = {},
): string {
  return encodeLocalModelGatewayDocument({
    version: 1,
    organizationId: DEVICE_ORGANIZATION_ID,
    config: {
      displayName: null,
      baseUrl: DEVICE_URL,
      models: [],
      enabled: false,
      onlyThisGateway: false,
      promptCachePassthrough: true,
    },
    credentials: {
      [DEVICE_URL]: {
        apiKey: 'dev_seeded_key_0001',
        baseUrlAtSave: DEVICE_URL,
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    },
    conflictNotices: {},
    keptAccountGateway: {},
    ...overrides,
  });
}

const TEAM_A: Policy = { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL };
const TEAM_B: Policy = { gatewayId: LITELLM_2_ID, baseUrl: GATEWAY_URL };
const raceAccount = (
  options: Parameters<typeof entry>[0] = {},
): CloudAccountRecord =>
  entry({
    policies: [TEAM_A, TEAM_B],
    personalGateways: [PERSONAL_A_ID, PERSONAL_B_ID],
    fingerprints: true,
    ...options,
  });
const RACE_STATES = {
  base: raceAccount(),
  other: raceAccount({ accountId: OTHER_ACCOUNT_ID }),
  moved: raceAccount({
    policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }, TEAM_B],
  }),
  teamSwapped: raceAccount({ policies: [TEAM_B, TEAM_A] }),
  personalSwapped: raceAccount({
    personalGateways: [PERSONAL_B_ID, PERSONAL_A_ID],
  }),
  teamBRemoved: raceAccount({ policies: [TEAM_A] }),
};
const RACE_DEVICE_KEY = 'dev_race_device_key_0030';
const ANY_EGRESS: unknown = expect.anything();

function configureDevice(
  target: Subject,
): ReturnType<ModelGatewayCustody['updateDevice']> {
  return target.custody.updateDevice({
    expectedOrganizationId: DEVICE_ORGANIZATION_ID,
    expectedRevision: 'absent',
    baseUrl: DEVICE_URL,
  });
}

function storeDeviceKey(
  target: Subject,
  apiKey: string,
): ReturnType<ModelGatewayCustody['save']> {
  return target.custody.save({
    organizationId: DEVICE_ORGANIZATION_ID,
    baseUrlAtSave: DEVICE_URL,
    apiKey,
  });
}

function storeTeamKey(
  target: Subject,
  apiKey: string,
): ReturnType<ModelGatewayCustody['save']> {
  return target.custody.save({
    organizationId: ORGANIZATION_ID,
    gatewayId: LITELLM_ID,
    baseUrlAtSave: GATEWAY_URL,
    apiKey,
  });
}

function adoptPersonalKey(
  target: Subject,
  deviceRevision: string,
): ReturnType<ModelGatewayCustody['adoptDevice']> {
  return target.custody.adoptDevice({
    accountId: ACCOUNT_ID,
    organizationId: PERSONAL_ORGANIZATION_ID,
    baseUrl: DEVICE_URL,
    deviceRevision,
  });
}

interface ReadRace {
  readonly target: Subject;
  readonly during: Record<'account' | 'device', (() => void) | null>;
}

async function readRace(): Promise<ReadRace> {
  const during: ReadRace['during'] = { account: null, device: null };
  const switched = (family: 'account' | 'device') => (): Promise<void> => {
    const run = during[family];
    during[family] = null;
    run?.();
    return Promise.resolve();
  };
  const target = await subject({
    afterAccountRead: switched('account'),
    afterDeviceRead: switched('device'),
  });
  return { target, during };
}

const seededTime = '2026-12-18T00:00:00.000Z';
function seedRecord(
  apiKey: string,
  accountId = ACCOUNT_ID,
): ModelGatewayDocument['records'] {
  return {
    [modelGatewayCredentialKey(accountId, ORGANIZATION_ID)]: {
      ...owner,
      accountId,
      apiKey,
      baseUrlAtSave: GATEWAY_URL,
      updatedAt: seededTime,
      ...(accountId === ACCOUNT_ID && {
        gatewayId: LITELLM_ID,
        validated: true,
      }),
    },
  };
}
const enabledDevice = {
  kind: 'litellm',
  enabled: true,
  models: [
    {
      id: 'device-model',
      gatewayId: 'device-model',
      label: 'Device model',
      harness: 'claude',
      contextWindow: 200000,
      supportedThinkingLevels: [],
      toolSchemaProfile: 'standard',
    },
  ],
};
const teamScope = { organizationId: ORGANIZATION_ID, baseUrl: GATEWAY_URL };
const deviceScope = {
  organizationId: DEVICE_ORGANIZATION_ID,
  baseUrl: DEVICE_URL,
};
const personalScope = {
  organizationId: PERSONAL_ORGANIZATION_ID,
  baseUrl: DEVICE_URL,
};
const teamKey = {
  organizationId: ORGANIZATION_ID,
  gatewayId: LITELLM_ID,
  baseUrlAtSave: GATEWAY_URL,
};
const deviceSlot = {
  organizationId: DEVICE_ORGANIZATION_ID,
  baseUrlAtSave: DEVICE_URL,
};
const personalSlot = {
  organizationId: PERSONAL_ORGANIZATION_ID,
  baseUrlAtSave: DEVICE_URL,
};
const owner = { accountId: ACCOUNT_ID, organizationId: ORGANIZATION_ID };
const personalOwner = { accountId: ACCOUNT_ID, ...personalScope };
const deviceConfig = {
  expectedOrganizationId: DEVICE_ORGANIZATION_ID,
  baseUrl: DEVICE_URL,
};
const saved = { kind: 'saved' };
const missing = { kind: 'missing' };
const outside = { kind: 'outsideAccountPolicy' };
const adopted = { kind: 'ok', key: 'adopted', deviceCleared: true };
const exists = { ...adopted, key: 'exists' };
const staleCopy = { ...adopted, deviceCleared: false };
const approvedTeam = { ...teamScope, gatewayId: LITELLM_ID };
async function revisionOf(c: ModelGatewayCustody): Promise<string> {
  const result = await c.readDevice();
  if (result.kind !== 'ok') throw new Error(result.kind);
  return result.revision;
}
async function required(
  c: ModelGatewayCustody,
  scope: Parameters<ModelGatewayCustody['lease']>[0],
): Promise<Extract<ModelGatewayLease, { kind: 'available' }>> {
  const result = await c.lease(scope);
  if (result.kind !== 'available') throw new Error(result.kind);
  return result;
}
async function documents(t: Subject): Promise<unknown> {
  return [await t.accountDocument(), await t.deviceDocument(), [...t.changes]];
}
async function prepareRace(target: Subject): Promise<string> {
  const { custody: c, cloud, clock } = target;
  cloud.record = RACE_STATES.base;
  for (const input of [
    { ...teamKey, apiKey: 'gw_race_team_a_0030' },
    { ...teamKey, gatewayId: LITELLM_2_ID, apiKey: 'gw_race_team_b_0030' },
    {
      ...personalSlot,
      gatewayId: PERSONAL_A_ID,
      apiKey: 'gw_race_personal_a_0030',
    },
    {
      ...teamKey,
      baseUrlAtSave: MOVED_URL,
      apiKey: 'gw_race_team_a_moved_0030',
    },
  ]) {
    if (input.baseUrlAtSave === MOVED_URL) cloud.record = RACE_STATES.moved;
    expect(await c.save(input)).toEqual(saved);
    clock.now += 1000;
  }
  cloud.record = null;
  const updated = await configureDevice(target);
  if (updated.kind !== 'ok') throw new Error(updated.kind);
  expect(await storeDeviceKey(target, RACE_DEVICE_KEY)).toEqual(saved);
  return updated.gateway.revision;
}

export function registerModelGatewayCustodySuite(): void {
  const subjects: Subject[] = [];
  async function setup(
    options?: Parameters<typeof subject>[0],
  ): Promise<Subject> {
    const t = await subject(options);
    subjects.push(t);
    return t;
  }

  describe('gateway key custody (CAN-10597 G-1)', () => {
    afterEach(() => {
      for (const t of subjects.splice(0)) t.dispose();
    });
    it('ships both owned families active with their journals, the create-only seed and an admitted execution read, and stays inert while reserved', async () => {
      for (const row of [
        MODEL_GATEWAY_FAMILY_ROW,
        LOCAL_MODEL_GATEWAY_FAMILY_ROW,
      ]) {
        expect(row).toMatchObject({ state: 'active', custody: 'owned' });
        expect(row.maxBytes).toBeLessThanOrEqual(900_000);
        expect(DAEMON_VAULT_FAMILY_ROWS).toContain(row);

        expect(vaultFamilyJournalSlot(row)).toBe(row.family);
        expect(servedVaultFamilySeed(row)).toBe('create-only');
        expect(row).not.toHaveProperty('unfencedSet');
        expect(vaultFamilySeedServed(row)).toBe(true);
        expect(vaultFamilyExecutionReadServed(row)).toBe(true);
        expect(vaultFamilySeedServed(reserved(row))).toBe(false);
        expect(vaultFamilyExecutionReadServed(reserved(row))).toBe(false);
      }

      const t = await setup({ reserved: true });
      t.legacy.account = t.legacy.device = 'cipher:main file';
      const c = t.custody;
      for (const result of [
        await storeTeamKey(t, 'gw_never_stored'),
        await c.lease(teamScope),
        await c.readDevice(),
        await c.status({ organizationId: ORGANIZATION_ID }),
        await c.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
        }),
        await c.probeKey({ ...teamScope, apiKey: 'gw_candidate_0022' }),
        await c.authorize({ ...teamScope, forSave: true }),
      ])
        expect(result).toEqual({ kind: 'notServed' });
      expect(await t.accountDocument()).toBeNull();
      expect(t.changes).toEqual([]);
    });

    it('keeps account and device keys apart: each family holds only its own, and the device gateway serves only while the account names no Personal organization', async () => {
      const t = await setup();
      const c = t.custody;
      expect(
        await c.save({
          expectedAccountId: ACCOUNT_ID,
          ...teamKey,
          apiKey: 'gw_account_key_0001',
          validated: true,
        }),
      ).toEqual({ kind: 'saved' });
      expect(await c.readDevice()).toMatchObject({
        kind: 'ok',
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: null,
        revision: 'absent',
      });
      expect(await storeDeviceKey(t, 'dev_device_key_0001')).toEqual({
        kind: 'outsideAccountPolicy',
      });
      expect(await t.deviceDocument()).toBeNull();
      t.cloud.record = null;
      expect(await configureDevice(t)).toMatchObject({
        kind: 'ok',
        gateway: { organizationId: DEVICE_ORGANIZATION_ID },
      });
      expect(
        await c.save({
          expectedAccountId: null,
          ...deviceSlot,
          apiKey: 'dev_device_key_0001',
        }),
      ).toEqual({ kind: 'saved' });
      expect(value(await c.lease(deviceScope))).toBe('dev_device_key_0001');
      const accountDocument = await t.accountDocument();
      expect(Object.values(accountDocument?.records ?? {})).toEqual([
        expect.objectContaining({
          ...owner,
          apiKey: 'gw_account_key_0001',
          gatewayId: LITELLM_ID,
        }),
      ]);
      expect(await t.deviceDocument()).toMatchObject({
        organizationId: DEVICE_ORGANIZATION_ID,
        credentials: {
          [DEVICE_URL]: { apiKey: 'dev_device_key_0001' },
        },
      });
      expect(JSON.stringify(accountDocument)).not.toContain('dev_device');
      expect(JSON.stringify(await t.deviceDocument())).not.toContain(
        'gw_account',
      );
      expect(await c.clear({ organizationId: DEVICE_ORGANIZATION_ID })).toEqual(
        { kind: 'cleared' },
      );
      expect(await t.accountDocument()).toEqual(accountDocument);
      expect(await c.readDevice()).toMatchObject({
        kind: 'ok',
        endpointHosts: ['device.example.test'],
      });
    });

    it('keeps the device record across sign-out and account replacement, and serves it again once signed out', async () => {
      const t = await setup();
      const c = t.custody;
      t.cloud.record = null;
      await configureDevice(t);
      await storeDeviceKey(t, 'dev_device_key_0002');
      expect(
        await c.recordConflictNotice({
          accountId: ACCOUNT_ID,
          revision: 'rev-1',
        }),
      ).toEqual({ kind: 'ok', recorded: true });
      expect(
        await c.recordConflictNotice({
          accountId: ACCOUNT_ID,
          revision: 'rev-1',
        }),
      ).toEqual({ kind: 'ok', recorded: false });
      await c.recordKeptAccountChoice({
        accountId: ACCOUNT_ID,
        revision: 'rev-1',
      });
      const before = await t.deviceDocument();
      t.cloud.record = entry();
      expect(await c.lease(deviceScope)).toEqual(missing);
      t.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
      expect(
        await c.status({ organizationId: DEVICE_ORGANIZATION_ID }),
      ).toMatchObject({ kind: 'ok', hasKey: false });
      t.cloud.record = null;
      expect(await t.deviceDocument()).toEqual(before);
      expect(value(await c.lease(deviceScope))).toBe('dev_device_key_0002');
      expect(await c.readKeptAccountChoice({ accountId: ACCOUNT_ID })).toEqual({
        kind: 'ok',
        revision: 'rev-1',
      });
      t.cloud.record = entry({ personal: false });
      expect(value(await c.lease(deviceScope))).toBe('dev_device_key_0002');
    });

    it('answers accountChanged whenever the daemon account differs from the expected one, a signed-out daemon included, and changes nothing', async () => {
      const t = await setup();
      const c = t.custody;
      const changed = { kind: 'accountChanged' };
      const save = (
        expectedAccountId: string | null,
      ): ReturnType<ModelGatewayCustody['save']> =>
        c.save({
          expectedAccountId,
          ...teamKey,
          apiKey: 'gw_account_key_0003',
        });
      expect(await save(OTHER_ACCOUNT_ID)).toEqual(changed);
      expect(await save(null)).toEqual(changed);
      t.cloud.record = null;
      expect(await save(ACCOUNT_ID)).toEqual(changed);
      expect(
        await c.lease({
          expectedAccountId: ACCOUNT_ID,
          ...teamScope,
        }),
      ).toEqual(changed);
      expect(await t.accountDocument()).toBeNull();
      t.cloud.record = entry();
      const authorized = await c.authorize({
        expectedAccountId: ACCOUNT_ID,
        ...approvedTeam,
      });
      expect(authorized).toMatchObject({
        kind: 'authorized',
        accountId: ACCOUNT_ID,
      });
      if (authorized.kind !== 'authorized') throw new Error('unreachable');
      t.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
      expect(
        await c.save({
          ...teamKey,
          apiKey: 'gw_account_key_0003',
          authorized,
        }),
      ).toEqual(changed);
      expect(await t.accountDocument()).toBeNull();
      expect(
        await c.authorize({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: MOVED_URL,
        }),
      ).toEqual({ kind: 'outsideAccountPolicy' });
    });

    it('never lets a late rejection touch a newer key: only a 401 records, only against the exact version it leased', async () => {
      const t = await setup();
      const c = t.custody;
      const save = (apiKey: string): ReturnType<ModelGatewayCustody['save']> =>
        c.save({
          ...teamKey,
          apiKey,
          validated: true,
        });
      await save('gw_first_key_0004');
      const first = await lease(t, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID);
      if (first.kind !== 'available') throw new Error('No first lease');
      expect(first).toMatchObject({
        value: 'gw_first_key_0004',
        rejection: {
          ...owner,
          gatewayId: LITELLM_ID,
          endpoint: GATEWAY_URL,
          credentialVersion: first.credentialVersion,
        },
      });
      await save('gw_second_key_0004');
      const second = await lease(t, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID);
      if (second.kind !== 'available') throw new Error('No second lease');
      expect(second.value).toBe('gw_second_key_0004');
      expect(Date.parse(second.credentialVersion)).toBeGreaterThan(
        Date.parse(first.credentialVersion),
      );
      const before = await t.accountDocument();
      expect(
        await c.reject({ rejection: first.rejection, status: 401 }),
      ).toEqual({ kind: 'stale' });
      expect(
        await c.reject({ rejection: second.rejection, status: 403 }),
      ).toEqual({ kind: 'ignored' });
      for (const rejection of [
        { ...second.rejection, gatewayId: LITELLM_2_ID },
        { ...second.rejection, endpoint: MOVED_URL },
        { ...second.rejection, accountId: OTHER_ACCOUNT_ID },
      ])
        expect(await c.reject({ rejection, status: 401 })).toEqual({
          kind: 'stale',
        });
      expect(await t.accountDocument()).toEqual(before);
      expect(
        await c.reject({ rejection: second.rejection, status: 401 }),
      ).toEqual({ kind: 'recorded' });
      expect(await c.lease(approvedTeam)).toEqual(missing);
      expect(
        await c.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
        }),
      ).toMatchObject({
        kind: 'ok',
        hasKey: true,
        validated: false,
        lastError: 'Gateway returned HTTP 401.',
      });
      t.cloud.record = null;
      await configureDevice(t);
      await storeDeviceKey(t, 'dev_first_key_0004');
      const device = await c.lease(deviceScope);
      if (device.kind !== 'available') throw new Error('No device lease');
      await storeDeviceKey(t, 'dev_second_key_0004');
      expect(
        await c.reject({ rejection: device.rejection, status: 401 }),
      ).toEqual({ kind: 'stale' });
      expect(value(await c.lease(deviceScope))).toBe('dev_second_key_0004');
    });

    it('keeps a leased legacy key rejectable across the one-time legacy claim: a late 401 still invalidates it, and only it', async () => {
      const t = await setup();
      const c = t.custody;
      const legacyKey = modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID);
      expect(
        await seed(
          t,
          'model-gateway',
          JSON.stringify({
            version: 2,
            records: {
              [legacyKey]: {
                ...owner,
                apiKey: 'gw_legacy_untagged_0031',
                baseUrlAtSave: GATEWAY_URL,
                updatedAt: '2026-12-18T00:00:00.000Z',
                validated: true,
              },
            },
          }),
        ),
      ).toMatchObject({ kind: 'committed' });
      const leased = await lease(t, ORGANIZATION_ID, GATEWAY_URL);
      if (leased.kind !== 'available') throw new Error('No legacy lease');
      expect(leased).toMatchObject({
        value: 'gw_legacy_untagged_0031',
        rejection: { gatewayId: null, endpoint: GATEWAY_URL },
      });
      expect(await c.claimLegacy({})).toEqual({
        kind: 'ok',
        changed: true,
      });
      const claimed = (await t.accountDocument())?.records[legacyKey];
      expect(claimed).toMatchObject({
        gatewayId: LITELLM_ID,
        updatedAt: leased.credentialVersion,
      });
      const before = await t.accountDocument();
      for (const rejection of [
        { ...leased.rejection, gatewayId: LITELLM_2_ID },
        { ...leased.rejection, endpoint: MOVED_URL },
        { ...leased.rejection, accountId: OTHER_ACCOUNT_ID },
        {
          ...leased.rejection,
          credentialVersion: '2026-12-18T00:00:00.001Z',
        },
      ])
        expect(await c.reject({ rejection, status: 401 })).toEqual({
          kind: 'stale',
        });
      expect(await t.accountDocument()).toEqual(before);
      expect(
        await c.reject({ rejection: leased.rejection, status: 401 }),
      ).toEqual({ kind: 'recorded' });
      expect(await lease(t, ORGANIZATION_ID, GATEWAY_URL)).toEqual(missing);
      expect(await c.lease(approvedTeam)).toEqual(missing);
    });

    it("names legacy keys by the caller's defaults only for organizations the account's record holds (CAN-10598 G-2c)", async () => {
      const t = await setup();
      const c = t.custody;
      const FOREIGN_ORGANIZATION_ID = '99999999-9999-4999-8999-999999999999';
      const fingerprint = gatewayUrlFingerprint(GATEWAY_URL);
      if (fingerprint === null) throw new Error('No fingerprint');
      const legacyOf = (organizationId: string): string =>
        modelGatewayCredentialKey(ACCOUNT_ID, organizationId);
      const unnamed = (organizationId: string, apiKey: string): object => ({
        accountId: ACCOUNT_ID,
        organizationId,
        apiKey,
        baseUrlAtSave: GATEWAY_URL,
        updatedAt: '2026-12-18T00:00:00.000Z',
        validated: true,
      });
      expect(
        await seed(
          t,
          'model-gateway',
          JSON.stringify({
            version: 2,
            records: {
              [legacyOf(ORGANIZATION_ID)]: unnamed(
                ORGANIZATION_ID,
                'gw_legacy_held_0040',
              ),
              [legacyOf(FOREIGN_ORGANIZATION_ID)]: unnamed(
                FOREIGN_ORGANIZATION_ID,
                'gw_legacy_foreign_0041',
              ),
            },
          }),
        ),
      ).toMatchObject({ kind: 'committed' });
      expect(
        await c.claimLegacy({
          expectedAccountId: ACCOUNT_ID,
          defaults: [ORGANIZATION_ID, FOREIGN_ORGANIZATION_ID].map(
            (organizationId) => ({
              organizationId,
              gatewayId: LITELLM_2_ID,
              baseUrlFingerprint: fingerprint,
            }),
          ),
        }),
      ).toEqual({ kind: 'ok', changed: true });
      const records = (await t.accountDocument())?.records ?? {};
      expect(records[legacyOf(ORGANIZATION_ID)]).toMatchObject({
        gatewayId: LITELLM_2_ID,
      });
      expect(records[legacyOf(FOREIGN_ORGANIZATION_ID)]).not.toHaveProperty(
        'gatewayId',
      );
    });

    it("never reissues a cleared key's version: a late 401 for it leaves a key saved after the clear at the same clock", async () => {
      const t = await setup();
      const c = t.custody;

      for (const mode of ['clear', 'blank', 'device key', 'device record']) {
        const device = mode.startsWith('device');
        if (device && t.cloud.record !== null) {
          t.cloud.record = null;
          await configureDevice(t);
        }
        const scope = device ? deviceScope : approvedTeam;
        const slot = device ? deviceSlot : teamKey;
        const apiKey = 'gw_after_0020';
        await c.save({ ...slot, apiKey: 'gw_before_0020' });
        const before = await required(c, scope);
        if (mode === 'device record') {
          await c.clearDevice({ expectedRevision: await revisionOf(c) });
          await configureDevice(t);
        } else {
          const cleared =
            mode === 'blank'
              ? await c.save({ ...slot, apiKey: '' })
              : await c.clear({
                  organizationId: scope.organizationId,
                  ...(!device && { gatewayId: LITELLM_ID }),
                });
          expect(cleared.kind).toBe('cleared');
        }
        expect(await c.lease(scope)).toEqual(missing);
        if (!device)
          expect(await t.accountDocument()).toEqual({
            version: 2,
            records: {},
            lastCredentialVersion: before.credentialVersion,
          });
        await c.save({ ...slot, apiKey });
        const after = await required(c, scope);
        expect(Date.parse(after.credentialVersion)).toBeGreaterThan(
          Date.parse(before.credentialVersion),
        );
        expect(
          await c.reject({ rejection: before.rejection, status: 401 }),
        ).toEqual({ kind: 'stale' });
        expect(value(await c.lease(scope))).toBe(apiKey);
      }
    });

    it('cancels a save only before its put: an abort past the dispatch mark still commits, and a put that may have committed answers outcomeUnknown', async () => {
      const fault = { commitThenThrow: false };
      const t = await setup({
        faults: {
          sync: (commit): void => {
            commit();
            if (!fault.commitThenThrow) return;
            fault.commitThenThrow = false;
            throw new Error('Synthetic sync failure after commit');
          },
        },
      });
      const input = teamKey;
      const early = new AbortController();
      early.abort();
      const marks: string[] = [];
      expect(
        await t.custody.save({
          ...input,
          apiKey: 'gw_cancelled_0021',
          signal: early.signal,
          markDispatched: () => marks.push('early'),
        }),
      ).toEqual({ kind: 'cancelled' });
      expect(marks).toEqual([]);
      expect(await t.accountDocument()).toBeNull();
      const late = new AbortController();
      await expect(
        t.custody.save({
          ...input,
          apiKey: 'gw_dispatched_0021',
          signal: late.signal,
          markDispatched: () => {
            marks.push('late');
            late.abort();
          },
        }),
      ).resolves.toEqual({ kind: 'saved' });
      expect(marks).toEqual(['late']);
      expect(
        value(await lease(t, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
      ).toBe('gw_dispatched_0021');
      t.changes.length = 0;
      fault.commitThenThrow = true;
      expect(
        await t.custody.save({
          ...input,
          apiKey: 'gw_uncertain_0021',
          markDispatched: () => marks.push('uncertain'),
        }),
      ).toEqual({ kind: 'outcomeUnknown' });

      expect(marks).toEqual(['late', 'uncertain']);
      expect(t.changes).toEqual([{ family: 'model-gateway' }]);
      expect(await lease(t, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)).toEqual({
        kind: 'storageUnavailable',
      });
    });

    it('fences every mutation by its request: one aborted while it waits behind a held put, or after its reads and before its put, writes nothing and is never marked dispatched; unaborted, the same call writes', async () => {
      let holdNextDevicePut: (() => Promise<void>) | null = null;
      let abortOnRead: AbortController | null = null;
      const onRead = (): Promise<void> => {
        abortOnRead?.abort();
        abortOnRead = null;
        return Promise.resolve();
      };
      const target = await setup({
        afterAccountRead: onRead,
        afterDeviceRead: onRead,
        afterDeviceWrite: () => {
          const hold = holdNextDevicePut;
          holdNextDevicePut = null;
          return hold ? hold() : Promise.resolve();
        },
      });
      const c = target.custody;
      const legacyKey = modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID);
      const record = {
        ...owner,
        apiKey: 'gw_fence_legacy_0041',
        baseUrlAtSave: GATEWAY_URL,
        updatedAt: '2026-12-18T00:00:00.000Z',
        validated: true,
      };
      expect(
        await seed(
          target,
          'model-gateway',
          JSON.stringify({ version: 2, records: { [legacyKey]: record } }),
        ),
      ).toMatchObject({ kind: 'committed' });
      type Row = [
        string,
        (f: ModelGatewayMutationFence) => Promise<unknown>,
        object,
      ];
      async function* operations(): AsyncGenerator<Row> {
        const apiKey = 'gw_fence_key_0041';
        const recorded = { kind: 'recorded' };
        const cleared = { kind: 'cleared' };
        const deleted = { kind: 'ok', deleted: true };
        yield [
          'claim',
          (f): Promise<unknown> => c.claimLegacy(f),
          { kind: 'ok', changed: true },
        ];
        async function* keyOperations(
          name: 'team' | 'device',
        ): AsyncGenerator<Row> {
          const slot = name === 'team' ? teamKey : deviceSlot;
          const scope = name === 'team' ? approvedTeam : deviceScope;
          const clear = {
            organizationId: scope.organizationId,
            ...(name === 'team' && { gatewayId: LITELLM_ID }),
          };
          yield [
            name + ' save',
            (f): Promise<unknown> => c.save({ ...slot, apiKey, ...f }),
            saved,
          ];
          const { rejection } = await required(c, scope);
          yield [
            name + ' 401',
            (f): Promise<unknown> => c.reject({ rejection, status: 401, ...f }),
            recorded,
          ];
          yield [
            name + ' clear',
            (f): Promise<unknown> => c.clear({ ...clear, ...f }),
            cleared,
          ];
        }
        yield* keyOperations('team');
        await storeTeamKey(target, apiKey);
        target.cloud.record = entry({
          policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }],
          fingerprints: true,
        });
        const baseUrlFingerprint = gatewayUrlFingerprint(GATEWAY_URL);
        if (!baseUrlFingerprint) throw new Error('No fingerprint');
        const endpoint = {
          ...owner,
          baseUrlFingerprint,
          gatewayId: LITELLM_ID,
        };
        yield [
          'endpoint',
          (f): Promise<unknown> => c.clearForEndpoint({ ...endpoint, ...f }),
          deleted,
        ];
        target.cloud.record = entry({ policies: [TEAM_A, TEAM_B] });
        const removed = { ...owner, gatewayId: LITELLM_2_ID };
        await c.save({ ...teamKey, gatewayId: LITELLM_2_ID, apiKey });
        target.cloud.record = entry({ policies: [TEAM_A] });
        yield [
          'removed',
          (f): Promise<unknown> =>
            c.clearForRemovedGateway({ ...removed, ...f }),
          deleted,
        ];
        target.cloud.record = null;
        const patch = {
          ...deviceConfig,
          expectedRevision: await revisionOf(c),
        };
        yield [
          'config',
          (f): Promise<unknown> => c.updateDevice(patch, f),
          { kind: 'ok' },
        ];
        yield* keyOperations('device');
        const notice = {
          accountId: ACCOUNT_ID,
          revision: await revisionOf(c),
        };
        yield [
          'notice',
          (f): Promise<unknown> => c.recordConflictNotice({ ...notice, ...f }),
          { kind: 'ok', recorded: true },
        ];
        const choice = {
          accountId: ACCOUNT_ID,
          revision: await revisionOf(c),
        };
        yield [
          'choice',
          (f): Promise<unknown> =>
            c.recordKeptAccountChoice({ ...choice, ...f }),
          { kind: 'ok' },
        ];
        await storeDeviceKey(target, apiKey);
        const copy = {
          ...personalOwner,
          expectedAccountId: ACCOUNT_ID,
          deviceRevision: await revisionOf(c),
        };
        target.cloud.record = entry();
        yield [
          'adopt',
          (f): Promise<unknown> => c.adoptDevice({ ...copy, ...f }),
          adopted,
        ];
        target.cloud.record = null;
        const updated = await c.updateDevice({
          ...deviceConfig,
          expectedRevision: await revisionOf(c),
        });
        if (updated.kind !== 'ok') throw new Error(updated.kind);
        const expectedRevision = updated.gateway.revision;
        yield [
          'device record',
          (f): Promise<unknown> => c.clearDevice({ expectedRevision, ...f }),
          { kind: 'ok', cleared: true },
        ];
      }
      for await (const [name, run, wrote] of operations()) {
        const marks: string[] = [];
        const call = (controller: AbortController): Promise<unknown> =>
          run({
            signal: controller.signal,
            markDispatched: () => marks.push(name),
          });
        const reached = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        holdNextDevicePut = (): Promise<void> => {
          reached.resolve();
          return held.promise;
        };
        const blocker = c.recordConflictNotice({
          accountId: 'fence-blocker',
          revision: name,
        });
        await reached.promise;
        const account = await target.accountDocument(),
          device = await target.deviceDocument();
        const changes = [...target.changes, { family: 'local-model-gateway' }];
        const queued = new AbortController();
        const waiting = call(queued);
        queued.abort();
        held.resolve();
        await blocker;
        const cancelled = { kind: 'cancelled' };
        const before = [account, device, changes];
        expect(await waiting).toEqual(cancelled);
        expect(await documents(target)).toEqual(before);
        abortOnRead = new AbortController();
        expect(await call(abortOnRead)).toEqual(cancelled);
        expect(await documents(target)).toEqual(before);
        expect(marks).toEqual([]);
        expect(await call(new AbortController())).toMatchObject(wrote);
        expect(marks).toEqual([name]);
        expect(await documents(target)).not.toEqual(before);
      }
    }, 120_000);

    it('keeps two gateways at one URL apart: their keys, rejections, a default change and a removal', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = entry({ policies: [TEAM_A, TEAM_B] });
      const a = approvedTeam,
        b = { ...teamScope, gatewayId: LITELLM_2_ID };
      const saveB = (apiKey: string): ReturnType<ModelGatewayCustody['save']> =>
        c.save({ ...teamKey, gatewayId: b.gatewayId, apiKey });
      const first = 'gw_litellm_0005',
        second = 'gw_litellm2_0006';
      await storeTeamKey(t, first);
      await saveB('gw_litellm2_0005');
      const leased = await required(c, b);
      expect(leased.value).toBe('gw_litellm2_0005');
      expect(
        await c.reject({ rejection: leased.rejection, status: 401 }),
      ).toEqual({ kind: 'recorded' });
      expect(value(await c.lease(a))).toBe(first);
      await saveB(second);
      const authorized = await c.authorize(teamScope);
      if (authorized.kind !== 'authorized') throw new Error(authorized.kind);
      const slotKey = modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID);
      expect(authorized).toMatchObject({ slotKey, gatewayId: a.gatewayId });
      const before = await t.accountDocument();
      t.cloud.record = entry({ policies: [TEAM_B, TEAM_A] });
      const changed = {
        organizationId: ORGANIZATION_ID,
        baseUrlAtSave: GATEWAY_URL,
        apiKey: 'gw_probed_for_a_0022',
        authorized,
      };
      expect(await c.save(changed)).toEqual({ kind: 'accountChanged' });
      expect(await t.accountDocument()).toEqual(before);
      expect(value(await c.lease(teamScope))).toBe(second);
      await saveB('gw_litellm2_0007');
      expect(value(await c.lease(a))).toBe(first);
      expect(value(await c.lease(teamScope))).toBe('gw_litellm2_0007');
      const listed = await c.listGatewayIds(owner);
      expect(listed.kind === 'ok' && [...listed.gatewayIds].sort()).toEqual(
        [a.gatewayId, b.gatewayId].sort(),
      );
      const removed = { ...owner, gatewayId: a.gatewayId };
      expect(await c.clearForRemovedGateway(removed)).toEqual({
        kind: 'ok',
        deleted: false,
      });
      t.cloud.record = entry({ policies: [TEAM_B] });
      expect(await c.clearForRemovedGateway(removed)).toEqual({
        kind: 'ok',
        deleted: true,
      });
      expect(Object.keys((await t.accountDocument())?.records ?? {})).toEqual([
        slotKey,
      ]);
      expect(value(await c.lease(teamScope))).toBe('gw_litellm2_0007');
    });

    it("reads a gateway UUID in any case as Cloud's lowercase id: a mixed-case save lands in the slot lowercase status, lease, reject and clear use", async () => {
      const t = await setup();
      const c = t.custody;

      const lower = 'abcdef01-2345-4abc-8def-0123456789ab',
        mixed = 'ABCDEF01-2345-4abc-8DEF-0123456789Ab';
      const policies = [TEAM_A, { gatewayId: lower, baseUrl: GATEWAY_URL }];
      t.cloud.record = entry({ role: 'ADMIN', policies });
      const scope = { ...teamScope, gatewayId: mixed };
      const normalized = { ...scope, gatewayId: lower };
      const authorized = await c.authorize(scope);
      if (authorized.kind !== 'authorized') throw new Error(authorized.kind);
      const slotKey = modelGatewayCredentialKey(
        ACCOUNT_ID,
        ORGANIZATION_ID,
        lower,
      );
      expect(authorized).toMatchObject({ gatewayId: lower, slotKey });
      const apiKey = 'gw_mixed_case_0040';
      await c.save({ ...teamKey, gatewayId: mixed, apiKey, authorized });
      expect(Object.keys((await t.accountDocument())?.records ?? {})).toEqual([
        slotKey,
      ]);
      expect(
        await c.status({ organizationId: ORGANIZATION_ID, gatewayId: lower }),
      ).toMatchObject({ hasKey: true });
      expect(await c.probeKey(scope)).toMatchObject({ kind: 'key', apiKey });
      const leased = await required(c, normalized);
      expect(leased.value).toBe(apiKey);
      expect(leased.rejection.gatewayId).toBe(lower);
      t.cloud.record = entry({ policies });
      expect(value(await c.lease(scope))).toBe(apiKey);
      const rejection = { ...leased.rejection, gatewayId: mixed };
      expect(await c.reject({ rejection, status: 401 })).toEqual({
        kind: 'recorded',
      });
      expect(
        await c.clear({ organizationId: ORGANIZATION_ID, gatewayId: mixed }),
      ).toEqual({ kind: 'cleared' });
      expect((await t.accountDocument())?.records).toEqual({});
    });

    it('never leases a device key to a URL other than the one it was saved for: a seeded record whose index and saved URL disagree is kept and leases missing', async () => {
      const target = await subject();
      target.cloud.record = null;
      try {
        const inconsistent = deviceDocument({
          credentials: {
            [DEVICE_URL]: {
              apiKey: 'dev_saved_elsewhere_0041',
              baseUrlAtSave: MOVED_URL,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
          },
        });
        await expect(
          seed(target, 'local-model-gateway', inconsistent),
        ).resolves.toMatchObject({ kind: 'committed' });
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual({ kind: 'missing' });
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, MOVED_URL),
        ).resolves.toEqual({ kind: 'missing' });
        expect(await target.deviceDocument()).toMatchObject({
          credentials: {
            [DEVICE_URL]: { apiKey: 'dev_saved_elsewhere_0041' },
          },
        });
        target.cloud.record = entry();
        const read = await target.custody.readDevice();
        if (read.kind !== 'ok') throw new Error('No device record');
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: read.revision,
          }),
        ).resolves.toEqual({ kind: 'ok', key: 'adopted', deviceCleared: true });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_saved_elsewhere_0041');
        await expect(
          lease(target, PERSONAL_ORGANIZATION_ID, MOVED_URL),
        ).resolves.toEqual({ kind: 'missing' });
      } finally {
        target.dispose();
      }
    });

    it("never re-probes a saved key at a URL other than the one it was saved for, by the lease's rule, and leaves the record as it was (CAN-10598)", async () => {
      const t = await setup();
      const c = t.custody;
      t.cloud.record = null;
      expect(
        await seed(
          t,
          'local-model-gateway',
          deviceDocument({
            credentials: {
              [DEVICE_URL]: {
                apiKey: 'dev_saved_elsewhere_0042',
                baseUrlAtSave: MOVED_URL,
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
            },
          }),
        ),
      ).toMatchObject({ kind: 'committed' });
      const probeKey = (
        input: Partial<Parameters<ModelGatewayCustody['probeKey']>[0]> = {},
      ): ReturnType<ModelGatewayCustody['probeKey']> =>
        c.probeKey({
          ...deviceScope,
          ...input,
        });
      for (const baseUrl of [DEVICE_URL, MOVED_URL])
        expect(await probeKey({ baseUrl })).toEqual({
          kind: 'noKey',
        });
      expect(await probeKey({ apiKey: 'dev_candidate_0042' })).toMatchObject({
        kind: 'key',
        apiKey: 'dev_candidate_0042',
      });
      expect(await t.deviceDocument()).toMatchObject({
        credentials: {
          [DEVICE_URL]: {
            apiKey: 'dev_saved_elsewhere_0042',
            baseUrlAtSave: MOVED_URL,
          },
        },
      });
      await storeDeviceKey(t, 'dev_saved_here_0042');
      expect(await probeKey()).toMatchObject({
        kind: 'key',
        apiKey: 'dev_saved_here_0042',
      });
      expect(await probeKey({ apiKey: '' })).toMatchObject({
        kind: 'key',
        apiKey: '',
      });
      t.cloud.record = entry({ role: 'ADMIN' });
      await storeTeamKey(t, 'gw_saved_0042');
      const team = { organizationId: ORGANIZATION_ID, gatewayId: LITELLM_ID };
      expect(await probeKey({ ...team, baseUrl: GATEWAY_URL })).toMatchObject({
        kind: 'key',
        apiKey: 'gw_saved_0042',
      });
      expect(
        await probeKey({ ...team, baseUrl: GATEWAY_URL, apiKey: '' }),
      ).toMatchObject({ kind: 'key', apiKey: '' });
      expect(await probeKey({ ...team, baseUrl: 'not a url' })).toEqual({
        kind: 'noKey',
      });
    });

    it('leases and re-probes an account key at the one endpoint every spelling of its URL resolves to, never at another path on the same origin, and a 401 there records against that key at every spelling (CAN-10598, CAN-10708)', async () => {
      const t = await setup();
      const c = t.custody;

      const routed = GATEWAY_URL + '/prefix',
        typed = routed + '/v1/v1';
      t.cloud.record = entry({
        role: 'ADMIN',
        policies: [{ gatewayId: LITELLM_ID, baseUrl: routed }],
      });
      const apiKey = 'gw_saved_as_stored_0044';
      await c.save({ ...teamKey, baseUrlAtSave: typed, apiKey });
      expect(
        Object.values((await t.accountDocument())?.records ?? {}).map(
          (r) => r.baseUrlAtSave,
        ),
      ).toEqual([routed]);
      const variants = [routed, typed + '/v1/'];
      for (const baseUrl of variants) {
        const scope = { ...approvedTeam, baseUrl };
        expect(value(await c.lease(scope))).toBe(apiKey);
        expect(await c.probeKey(scope)).toMatchObject({ kind: 'key', apiKey });
      }
      for (const baseUrl of [GATEWAY_URL, routed + '/v2']) {
        const scope = { ...approvedTeam, baseUrl };
        expect(await c.lease(scope)).toEqual(missing);
        expect(await c.probeKey(scope)).toEqual({ kind: 'noKey' });
      }
      const { rejection } = await required(c, {
        ...approvedTeam,
        baseUrl: typed,
      });
      expect(rejection.endpoint).toBe(routed);
      expect(await c.reject({ rejection, status: 401 })).toEqual({
        kind: 'recorded',
      });
      for (const baseUrl of variants)
        expect(await c.lease({ ...approvedTeam, baseUrl })).toEqual(missing);
    });

    it('stages a key for a new endpoint beside the active one, and promotes it once the gateway moved and its old URL is cleared', async () => {
      const t = await setup();
      const c = t.custody;

      const admin = entry({ role: 'ADMIN' });
      t.cloud.record = admin;
      const old = 'gw_old_url_0008',
        next = 'gw_new_url_0008';
      const moved = { ...approvedTeam, baseUrl: MOVED_URL };
      await storeTeamKey(t, old);
      t.clock.now += 1000;
      await c.save({ ...teamKey, baseUrlAtSave: MOVED_URL, apiKey: next });
      expect(value(await c.lease(approvedTeam))).toBe(old);
      expect(await c.lease(moved)).toEqual(missing);
      expect(await c.status(moved)).toMatchObject({
        hasKey: true,
        baseUrlAtSave: MOVED_URL,
        keyForOtherUrl: false,
      });
      expect(
        await c.status({ ...moved, baseUrl: 'not a gateway url' }),
      ).toEqual({ kind: 'invalidEndpoint' });
      const clear = {
        ...owner,
        baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
      };
      expect(await c.clearForEndpoint(clear)).toEqual({
        kind: 'ok',
        deleted: false,
      });
      t.cloud.record = entry({ role: 'ADMIN', policies: [] });
      expect(value(await c.lease(approvedTeam))).toBe(old);
      expect(await c.lease(moved)).toEqual(missing);
      expect(await c.lease({ ...teamScope, baseUrl: MOVED_URL })).toEqual(
        missing,
      );
      t.cloud.record = entry({ role: 'MEMBER', policies: [] });
      for (const scope of [approvedTeam, moved])
        expect(await c.lease(scope)).toEqual(missing);
      t.cloud.record = entry({
        role: 'ADMIN',
        policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }],
      });
      expect(value(await c.lease(moved))).toBe(next);
      expect(await c.lease(approvedTeam)).toEqual(missing);
      t.cloud.record = readCloudAccountRecord({
        ...admin.entry,
        organizationModelGatewayConfigs: [
          {
            organizationId: ORGANIZATION_ID,
            enabled: true,
            configured: true,
            baseUrlFingerprint: gatewayUrlFingerprint(MOVED_URL),
          },
        ],
      });
      expect(await c.clearForEndpoint(clear)).toEqual({
        kind: 'ok',
        deleted: true,
      });
      const records = (await t.accountDocument())?.records ?? {};
      const slot = modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID);
      expect(Object.keys(records)).toEqual([slot]);
      expect(records[slot]).toMatchObject({
        apiKey: next,
        baseUrlAtSave: MOVED_URL,
      });
    });

    it('serves create-only seeds through the custody queue: whole documents only, never over a held copy, and never after a family clear', async () => {
      const t = await setup();
      const account = (document: object): ReturnType<typeof seed> =>
        seed(t, 'model-gateway', JSON.stringify(document));
      const device = (text = deviceDocument()): ReturnType<typeof seed> =>
        seed(t, 'local-model-gateway', text);
      const denied = { kind: 'blocked', reason: 'denied' };
      for (const doc of [
        { version: 1, records: {} },
        { version: 2, records: { x: { accountId: ACCOUNT_ID } } },
      ])
        expect(await account(doc)).toEqual(denied);
      expect(await device('{"version":1,"organizationId":"x"}')).toEqual(
        denied,
      );
      expect(await t.accountDocument()).toBeNull();
      const authority = seedOf(t, 'model-gateway');
      expect(await authority.resolve(MODEL_GATEWAY_CUSTODY_PURPOSE)).toEqual(
        denied,
      );
      expect(await authority.clear()).toEqual(denied);
      const key = 'gw_seeded_key_0009';
      const seeded = { version: 2, records: seedRecord(key) };
      const stale = { kind: 'absent', reason: 'stale' };
      t.legacy.account = 'cipher:another file';
      expect(
        await authority.importIfAbsent({
          source: identity,
          legacyGeneration: generation('cipher:main file'),
          material: Buffer.from(JSON.stringify(seeded)),
        }),
      ).toEqual(stale);
      const committed = { kind: 'committed' };
      const unchanged = { kind: 'unchanged' };
      expect(await account(seeded)).toEqual(committed);
      expect(t.changes).toEqual([{ family: 'model-gateway' }]);
      expect(await device()).toEqual(committed);
      expect(await t.accountDocument()).toEqual({
        ...seeded,
        lastCredentialVersion: seededTime,
      });
      expect(
        await account({ version: 2, records: seedRecord('gw_replaced_0009') }),
      ).toEqual(unchanged);
      expect(value(await t.custody.lease(approvedTeam))).toBe(key);
      expect(
        await t.custody.clear({ organizationId: ORGANIZATION_ID }),
      ).toEqual({ kind: 'cleared' });
      const cleared = {
        version: 2,
        records: {},
        lastCredentialVersion: seededTime,
      };
      expect(await t.accountDocument()).toEqual(cleared);
      expect(await account(seeded)).toEqual(unchanged);
      expect(await t.accountDocument()).toEqual(cleared);
      expect(await t.raw.device.clear()).toEqual(committed);
      expect(await device()).toEqual(stale);
      expect(await t.deviceDocument()).toBeNull();
    });

    it('announces a seed whose commit is unconfirmed, as it announces an uncertain put: either family', async () => {
      const fault = { commitThenThrow: false };
      const target = await subject({
        faults: {
          sync: (commit): void => {
            commit();
            if (!fault.commitThenThrow) return;
            fault.commitThenThrow = false;
            throw new Error('Synthetic sync failure after commit');
          },
        },
      });
      try {
        const accountText = JSON.stringify({
          version: 2,
          records: seedRecord('gw_unconfirmed_seed_0042'),
        });
        for (const [family, text] of [
          ['model-gateway', accountText],
          ['local-model-gateway', deviceDocument()],
        ] as const) {
          target.changes.length = 0;
          fault.commitThenThrow = true;
          await expect(seed(target, family, text)).resolves.toEqual({
            kind: 'blocked',
            reason: 'unconfirmed',
          });

          expect(target.changes).toEqual([{ family }]);
        }
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'storageUnavailable' });
        target.changes.length = 0;
        await expect(
          seed(target, 'model-gateway', '{"version":1,"records":{}}'),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
        expect(target.changes).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('lands a save or clear queued behind a parked seed after it, and the seed never overwrites either', async () => {
      for (const after of ['save', 'clear']) {
        const parked = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const t = await setup({
          beforeAccountImport: () => {
            parked.resolve();
            return held.promise;
          },
        });
        const other = 'gw_other_account_0010';
        const key = 'gw_queued_save_0013';
        const text = JSON.stringify({
          version: 2,
          records: {
            ...seedRecord(other, OTHER_ACCOUNT_ID),
            ...seedRecord('gw_parked_seed_0013'),
          },
        });
        const start = (): Promise<unknown> => seed(t, 'model-gateway', text);
        const seeding = start();
        await parked.promise;
        const outcome =
          after === 'save'
            ? storeTeamKey(t, key)
            : t.custody.clear({
                organizationId: ORGANIZATION_ID,
                gatewayId: LITELLM_ID,
              });
        await new Promise((resolve) => setImmediate(resolve));
        held.resolve();
        expect(await seeding).toEqual({ kind: 'committed' });
        expect(await outcome).toEqual({
          kind: after === 'save' ? 'saved' : 'cleared',
        });
        expect(await start()).toEqual({ kind: 'unchanged' });
        expect(
          Object.values((await t.accountDocument())?.records ?? {})
            .map((r) => r.apiKey)
            .sort(),
        ).toEqual(after === 'save' ? [other, key] : [other]);
      }
    });

    it('holds a seed behind a save that already read the document, so the save never overwrites a committed seed', async () => {
      const paused = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const t = await setup({
        afterAccountRead: () => {
          paused.resolve();
          return gate.promise;
        },
      });
      const key = 'gw_paused_save_0012';
      const saving = storeTeamKey(t, key);
      await paused.promise;
      const records = seedRecord('gw_seeded_meanwhile_0012', OTHER_ACCOUNT_ID);
      const seeding = seed(
        t,
        'model-gateway',
        JSON.stringify({ version: 2, records }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      gate.resolve();
      expect(await saving).toEqual(saved);
      expect(await seeding).toEqual({ kind: 'unchanged' });
      expect(
        Object.values((await t.accountDocument())?.records ?? {}).map(
          (r) => r.apiKey,
        ),
      ).toEqual([key]);
    });

    it('writes through its own custody put, never the owned family set: the set is refused, a family clear is written over, and a seed stays out after', async () => {
      const t = await setup();
      const c = t.custody;
      const saved = teamKey;
      expect(await c.save({ ...saved, apiKey: 'gw_custody_put_0014' })).toEqual(
        { kind: 'saved' },
      );
      const before = await t.accountDocument();
      for (const raw of [t.raw.account, t.raw.device])
        expect(
          await raw.set({
            source: identity,
            legacyGeneration: generation('cipher:no main file'),
            material: Buffer.from('{"version":2,"records":{}}'),
          }),
        ).toEqual({ kind: 'absent', reason: 'stale' });
      expect(await t.accountDocument()).toEqual(before);
      expect(await t.raw.account.clear()).toEqual({
        kind: 'committed',
      });
      expect(await t.accountDocument()).toBeNull();
      expect(await c.save({ ...saved, apiKey: 'gw_after_clear_0014' })).toEqual(
        { kind: 'saved' },
      );
      expect(value(await c.lease(approvedTeam))).toBe('gw_after_clear_0014');
      expect(
        await seed(
          t,
          'model-gateway',
          JSON.stringify({ version: 2, records: {} }),
        ),
      ).toEqual({ kind: 'unchanged' });
      expect(value(await c.lease(approvedTeam))).toBe('gw_after_clear_0014');
    });

    it('decides an adoption from the owner read after its vault reads: a sign-out or switch during them answers unauthorized, and neither the account copy nor the device clear commits', async () => {
      const { target, during } = await readRace();
      try {
        target.cloud.record = null;
        const updated = await configureDevice(target);
        if (updated.kind !== 'ok') throw new Error('No device config');
        await storeDeviceKey(target, 'dev_fenced_key_0023');
        const deviceBefore = await target.deviceDocument();
        const adopt = (
          baseUrl: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl,
            deviceRevision: updated.gateway.revision,
          });
        const unauthorized = {
          kind: 'ok',
          key: 'unauthorized',
          deviceCleared: false,
        };
        const switches = [null, entry({ accountId: OTHER_ACCOUNT_ID })];
        for (const next of switches) {
          target.cloud.record = entry();
          during.account = (): void => {
            target.cloud.record = next;
          };
          expect(await adopt(DEVICE_URL)).toEqual(unauthorized);
          expect(during.account).toBeNull();
          expect(await target.accountDocument()).toBeNull();
          expect(await target.deviceDocument()).toEqual(deviceBefore);
        }
        target.cloud.record = entry();
        expect(await adopt(DEVICE_URL)).toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_fenced_key_0023');

        target.cloud.record = null;
        const again = await configureDevice(target);
        if (again.kind !== 'ok') throw new Error('No device config');
        expect(again.gateway.revision).toBe(updated.gateway.revision);
        const keyless = await target.deviceDocument();
        expect(keyless).toMatchObject({ config: { baseUrl: DEVICE_URL } });
        for (const next of switches) {
          target.cloud.record = entry();
          during.device = (): void => {
            target.cloud.record = next;
          };
          expect(await adopt(DEVICE_URL)).toEqual(unauthorized);
          expect(during.device).toBeNull();
          expect(await target.deviceDocument()).toEqual(keyless);
        }
        target.cloud.record = entry();
        expect(await adopt(DEVICE_URL)).toEqual({
          kind: 'ok',
          key: 'no-key',
          deviceCleared: true,
        });
        expect(await target.deviceDocument()).not.toHaveProperty('config');
      } finally {
        target.dispose();
      }
    });

    it('decides every owner-reading operation from the owner read after its vault reads: a change during a read answers exactly as if it had landed before the call', async () => {
      const { base, other, moved, teamSwapped, personalSwapped, teamBRemoved } =
        RACE_STATES;
      type Change = [
        string,
        CloudAccountRecord | null,
        CloudAccountRecord | null,
      ];
      const owners: Change[] = [
        ['out', base, null],
        ['switch', base, other],
        ['in', null, base],
      ];
      const team: Change[] = [
        ['moved', base, moved],
        ['default', base, teamSwapped],
      ];
      const personal: Change[] = [['default', base, personalSwapped]];
      type Read = 'account' | 'device';
      type Row = [
        string,
        Read[],
        readonly Change[],
        (
          c: ModelGatewayCustody,
          revision: string,
          grant?: ModelGatewayAuthorization,
        ) => Promise<unknown>,
        typeof teamScope?,
      ];
      const both: Read[] = ['device', 'account'];
      const candidate = 'gw_race_candidate_0030';
      const apiKey = 'gw_race_saved_0030';
      const baseUrlFingerprint = gatewayUrlFingerprint(GATEWAY_URL);
      if (!baseUrlFingerprint) throw new Error('No fingerprint');
      const writes: Row[] = [
        [
          'save',
          both,
          team,
          (c) =>
            c.save({
              organizationId: ORGANIZATION_ID,
              baseUrlAtSave: GATEWAY_URL,
              apiKey,
            }),
        ],
        [
          'endpoint',
          ['account'],
          [...team, ['restored', moved, base]],
          (c) =>
            c.clearForEndpoint({
              ...owner,
              baseUrlFingerprint,
              gatewayId: LITELLM_ID,
            }),
        ],
        [
          'gateway',
          ['account'],
          [
            ['removed', base, teamBRemoved],
            ['restored', teamBRemoved, base],
          ],
          (c) =>
            c.clearForRemovedGateway({ ...owner, gatewayId: LITELLM_2_ID }),
        ],
        [
          'claim',
          ['account'],
          [...team, ...personal],
          (c) => c.claimLegacy({}),
        ],
        [
          'adopt',
          both,
          personal,
          (c, deviceRevision) =>
            c.adoptDevice({ ...personalOwner, deviceRevision }),
        ],
      ];
      const readers: Row[] = [
        ['named', both, team, (c) => c.lease(approvedTeam)],
        [
          'expected',
          both,
          team,
          (c) => c.lease({ ...approvedTeam, expectedAccountId: ACCOUNT_ID }),
        ],
      ];
      for (const [name, scope, changes] of [
        ['team', teamScope, team],
        ['device', deviceScope, []],
        ['personal', personalScope, personal],
      ] as const) {
        const { organizationId, baseUrl: baseUrlAtSave } = scope;
        const read = (
          action: string,
          run: Row[3],
          families: Read[] = both,
        ): void => {
          readers.push([name + ' ' + action, families, changes, run]);
        };
        read('authorize', (c) => c.authorize(scope), ['device']);
        read('status', (c) => c.status({ organizationId }));
        read('lease', (c) => c.lease(scope));
        read('candidate', (c) => c.probeKey({ ...scope, apiKey: candidate }), [
          'device',
        ]);
        read('probe', (c) => c.probeKey(scope));
        writes.push(
          [
            name + ' grant',
            both,
            changes,
            (c, _, authorized): Promise<unknown> =>
              c.save({
                organizationId,
                baseUrlAtSave,
                apiKey,
                ...(authorized && { authorized }),
              }),
            scope,
          ],
          [
            name + ' clear',
            both,
            changes,
            (c): Promise<unknown> => c.clear({ organizationId }),
          ],
        );
      }
      const outcomes = new Map<string, unknown>();
      const reader = await readRace();
      subjects.push(reader.target);
      const initial = await prepareRace(reader.target);
      const unchanged = await documents(reader.target);

      for (const row of [...writes, ...readers]) {
        const [name, reads, changes, run, scope] = row;
        const readOnly = readers.includes(row);
        for (const [change, before, after] of [...owners, ...changes]) {
          const cell = change + ' ' + name;
          let expected: unknown;
          for (const read of [null, ...reads]) {
            const { target: t, during } = readOnly ? reader : await readRace();
            try {
              const revision = readOnly ? initial : await prepareRace(t);
              t.cloud.record = before;
              const grant = scope && (await t.custody.authorize(scope));
              if (read)
                during[read] = (): void => {
                  t.cloud.record = after;
                };
              else t.cloud.record = after;
              const result = await run(
                t.custody,
                revision,
                grant?.kind === 'authorized'
                  ? {
                      accountId: grant.accountId,
                      slotKey: grant.slotKey,
                      gatewayId: grant.gatewayId,
                    }
                  : undefined,
              );
              if (read) expect(during[read]).toBeNull();
              const state = { cell, result, stored: await documents(t) };
              if (!read) expected = state;
              else expect(state).toEqual(expected);
              outcomes.set(cell, result);
              if (cell === 'default adopt') {
                expect(value(await t.custody.lease(personalScope))).toBe(
                  RACE_DEVICE_KEY,
                );
                expect(
                  value(
                    await t.custody.lease({
                      ...personalScope,
                      gatewayId: PERSONAL_A_ID,
                    }),
                  ),
                ).toBe('gw_race_personal_a_0030');
                expect(await t.deviceDocument()).toHaveProperty(
                  'credentials',
                  {},
                );
              }
            } finally {
              if (!readOnly) t.dispose();
            }
          }
        }
      }
      expect(await documents(reader.target)).toEqual(unchanged);
      const movedOrigins: unknown = expect.arrayContaining([MOVED_URL]);
      const changed = { kind: 'accountChanged' };
      for (const change of ['out', 'switch', 'moved']) {
        expect(outcomes.get(change + ' named')).toEqual(missing);
        expect(outcomes.get(change + ' expected')).toEqual(
          change === 'moved' ? missing : changed,
        );
      }
      expect(outcomes.get('in device lease')).toEqual(missing);
      reader.target.cloud.record = base;
      expect(value(await reader.target.custody.lease(approvedTeam))).toBe(
        'gw_race_team_a_0030',
      );
      reader.target.cloud.record = null;
      expect(value(await reader.target.custody.lease(deviceScope))).toBe(
        RACE_DEVICE_KEY,
      );
      const second = 'gw_race_team_b_0030';
      expect(Object.fromEntries(outcomes)).toMatchObject({
        'out team lease': missing,
        'switch team lease': missing,
        'moved team lease': missing,
        'out team grant': changed,
        'in device grant': changed,
        'default team grant': changed,
        'default save': saved,
        'moved endpoint': { kind: 'ok', deleted: true },
        'restored endpoint': { kind: 'ok', deleted: false },
        'removed gateway': { kind: 'ok', deleted: true },
        'restored gateway': { kind: 'ok', deleted: false },
        'default team lease': { kind: 'available', value: second },
        'default adopt': adopted,
        'in device candidate': outside,
        'in device probe': outside,
        'moved team candidate': {
          kind: 'key',
          apiKey: candidate,
          egress: { accountBaseUrls: movedOrigins },
        },
        'out team candidate': { kind: 'key', egress: { accountBaseUrls: [] } },
        'switch team probe': { kind: 'noKey' },
        'default team probe': {
          kind: 'key',
          apiKey: second,
          egress: ANY_EGRESS,
        },
      });
    }, 600_000);

    it('clears the device after an adoption only while the slot the owner resolves after the account write holds the key: a change during the write keeps the device record', async () => {
      for (const next of [
        RACE_STATES.personalSwapped,
        null,
        RACE_STATES.other,
      ]) {
        const during: { write: (() => void) | null } = { write: null };
        const target = await subject({
          afterAccountWrite: () => {
            const run = during.write;
            during.write = null;
            run?.();
            return Promise.resolve();
          },
        });
        try {
          const revision = await prepareRace(target);
          target.cloud.record = RACE_STATES.base;
          const deviceBefore = await target.deviceDocument();
          during.write = (): void => {
            target.cloud.record = next;
          };
          expect(await adoptPersonalKey(target, revision)).toEqual({
            kind: 'ok',
            key: 'adopted',
            deviceCleared: false,
          });
          expect(during.write).toBeNull();
          expect(await target.deviceDocument()).toEqual(deviceBefore);
          target.cloud.record = RACE_STATES.base;
          expect(
            value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
          ).toBe(RACE_DEVICE_KEY);
          expect(await adoptPersonalKey(target, revision)).toEqual({
            kind: 'ok',
            key: 'exists',
            deviceCleared: true,
          });
        } finally {
          target.dispose();
        }
      }
      const target = await subject();
      try {
        const revision = await prepareRace(target);
        target.cloud.record = RACE_STATES.base;
        expect(await adoptPersonalKey(target, revision)).toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(await target.deviceDocument()).toHaveProperty('credentials', {});
      } finally {
        target.dispose();
      }
    });

    it('reports a committed adoption whose device clear definitely failed as adopted, device kept (CAN-10670): the retry answers exists and clears it; a clear that may have committed stays outcomeUnknown', async () => {
      const fault = { failNextWrite: false, commitThenThrow: false };
      const armed: { next: 'failNextWrite' | 'commitThenThrow' | null } = {
        next: null,
      };
      const t = await setup({
        faults: {
          beforeWrite: (): void => {
            if (!fault.failNextWrite) return;
            fault.failNextWrite = false;
            throw new Error('Synthetic write failure before commit');
          },
          sync: (commit): void => {
            commit();
            if (!fault.commitThenThrow) return;
            fault.commitThenThrow = false;
            throw new Error('Synthetic sync failure after commit');
          },
        },
        afterAccountWrite: () => {
          if (armed.next) {
            fault[armed.next] = true;
            armed.next = null;
          }
          return Promise.resolve();
        },
      });
      const deviceKey = async (apiKey: string): Promise<string> => {
        t.cloud.record = null;
        const read = await t.custody.readDevice();
        if (read.kind !== 'ok') throw new Error('No device record');
        const updated = await t.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: read.revision,
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        expect(await storeDeviceKey(t, apiKey)).toEqual({
          kind: 'saved',
        });
        t.cloud.record = entry();
        t.clock.now += 1000;
        return updated.gateway.revision;
      };
      const adopt = adoptPersonalKey.bind(null, t);
      const personalKey = async (): Promise<string | null> =>
        value(await lease(t, PERSONAL_ORGANIZATION_ID, DEVICE_URL));

      const revision = await deviceKey('dev_cleanup_failed_0061');
      t.changes.length = 0;
      armed.next = 'failNextWrite';
      expect(await adopt(revision)).toEqual({
        kind: 'ok',
        key: 'adopted',
        deviceCleared: false,
      });

      expect(t.changes).toEqual([{ family: 'model-gateway' }]);
      expect(await personalKey()).toBe('dev_cleanup_failed_0061');
      expect(await t.deviceDocument()).toMatchObject({
        config: { baseUrl: DEVICE_URL },
        credentials: {
          [DEVICE_URL]: { apiKey: 'dev_cleanup_failed_0061' },
        },
      });
      expect(await adopt(revision)).toEqual({
        kind: 'ok',
        key: 'exists',
        deviceCleared: true,
      });
      expect(await t.deviceDocument()).not.toHaveProperty('config');

      t.clock.now += 1000;
      const again = await deviceKey('dev_cleanup_uncertain_0061');
      armed.next = 'commitThenThrow';
      expect(await adopt(again)).toEqual({ kind: 'outcomeUnknown' });
    });

    it('routes an organization the account names to the account while the device record cannot be read (CAN-10670): only the device gateway needs it', async () => {
      const fault = { commitThenThrow: false };
      const t = await setup({
        faults: {
          sync: (commit): void => {
            commit();
            if (!fault.commitThenThrow) return;
            fault.commitThenThrow = false;
            throw new Error('Synthetic sync failure after commit');
          },
        },
      });
      const noPersonal = entry({ personal: false });
      t.cloud.record = noPersonal;
      expect(await storeTeamKey(t, 'gw_team_before_0062')).toEqual({
        kind: 'saved',
      });
      fault.commitThenThrow = true;
      expect(await storeDeviceKey(t, 'dev_unconfirmed_0062')).toEqual({
        kind: 'outcomeUnknown',
      });
      expect(await t.custody.readDevice()).toEqual({
        kind: 'storageUnavailable',
      });
      const team = {
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
      };
      expect(
        await t.custody.authorize({ ...team, baseUrl: GATEWAY_URL }),
      ).toMatchObject({ kind: 'authorized', accountId: ACCOUNT_ID });
      expect(
        await t.custody.save({
          ...team,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_team_after_0062',
        }),
      ).toEqual({ kind: 'saved' });
      expect(
        value(await lease(t, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
      ).toBe('gw_team_after_0062');
      expect(await t.custody.status(team)).toMatchObject({
        kind: 'ok',
        hasKey: true,
      });
      expect(await t.custody.clear(team)).toEqual({
        kind: 'cleared',
      });
      expect(await storeDeviceKey(t, 'dev_refused_0062')).toEqual({
        kind: 'storageUnavailable',
      });
      expect(await lease(t, DEVICE_ORGANIZATION_ID, DEVICE_URL)).toEqual({
        kind: 'storageUnavailable',
      });
    });

    it('adopts only into the signed-in account and its Personal organization, checked before either write, key or no key', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = null;
      await configureDevice(t);
      await storeDeviceKey(t, 'dev_kept_key_0017');
      const before = await documents(t);
      const copy = { ...personalOwner, deviceRevision: await revisionOf(c) };
      const unauthorized = {
        kind: 'ok',
        key: 'unauthorized',
        deviceCleared: false,
      };
      for (const baseUrl of [DEVICE_URL, MOVED_URL]) {
        t.cloud.record = null;
        expect(await c.adoptDevice({ ...copy, baseUrl })).toEqual(unauthorized);
        t.cloud.record = entry({ role: 'OWNER' });
        for (const change of [
          { accountId: OTHER_ACCOUNT_ID },
          { organizationId: ORGANIZATION_ID },
        ])
          expect(await c.adoptDevice({ ...copy, baseUrl, ...change })).toEqual(
            unauthorized,
          );
      }
      t.cloud.record = entry({ personal: false });
      expect(await c.adoptDevice(copy)).toEqual(unauthorized);
      t.cloud.record = entry();
      for (const baseUrl of [
        '',
        'not a url',
        'http://device.example.test',
        DEVICE_URL + '?q=1',
        MOVED_URL,
      ])
        expect(await c.adoptDevice({ ...copy, baseUrl })).toEqual({
          kind: 'ok',
          key: 'no-key',
          deviceCleared: false,
        });
      expect(await documents(t)).toEqual(before);
      t.cloud.record = null;
      await c.save({
        ...deviceSlot,
        baseUrlAtSave: MOVED_URL,
        apiKey: 'dev_staged_key_0017',
      });
      t.cloud.record = entry();
      expect(await c.adoptDevice({ ...copy, baseUrl: MOVED_URL })).toEqual(
        staleCopy,
      );
      expect(await t.deviceDocument()).toMatchObject({
        config: { baseUrl: DEVICE_URL },
        credentials: { [DEVICE_URL]: { apiKey: 'dev_kept_key_0017' } },
      });
      t.cloud.record = null;
      await storeDeviceKey(t, '');
      t.cloud.record = entry();
      expect(
        await c.adoptDevice({ ...copy, baseUrl: DEVICE_URL + '/v1' }),
      ).toEqual({ kind: 'ok', key: 'no-key', deviceCleared: true });
      expect(await t.deviceDocument()).toHaveProperty('credentials', {});
      expect(await t.deviceDocument()).not.toHaveProperty('config');
    });

    it('orders an adoption by save time within the slot (CAN-10670): an unrelated account save never makes it answer exists, and the device record clears only once its newest key is in the account', async () => {
      const t = await setup();
      const c = t.custody;

      const start = t.clock.now;
      const at = (seconds: number): void => {
        t.clock.now = start + 1000 * seconds;
      };
      async function device(seconds: number, apiKey: string): Promise<string> {
        at(seconds);
        t.cloud.record = null;
        const expectedRevision = await revisionOf(c);
        const updated = await c.updateDevice({
          ...deviceConfig,
          expectedRevision,
        });
        if (updated.kind !== 'ok') throw new Error(updated.kind);
        await storeDeviceKey(t, apiKey);
        t.cloud.record = entry();
        return updated.gateway.revision;
      }
      const old = 'gw_personal_older_0050',
        key = 'dev_newer_0050';
      at(3600);
      await storeTeamKey(t, 'gw_team_ahead_0050');
      at(60);
      await c.save({ ...personalSlot, apiKey: old });
      const replaced = await required(c, personalScope);
      const first = await device(120, key);
      at(55);
      expect(await adoptPersonalKey(t, 'older')).toEqual(staleCopy);
      const record = Object.values(
        (await t.accountDocument())?.records ?? {},
      ).find((r) => r.apiKey === key);
      expect(record).toMatchObject({ ...personalSlot, accountId: ACCOUNT_ID });
      expect(Date.parse(record?.updatedAt ?? '')).toBeGreaterThan(
        Date.parse(replaced.credentialVersion),
      );
      expect(Date.parse(record?.savedAt ?? '')).toBeGreaterThanOrEqual(
        start + 120000,
      );
      expect(
        await c.reject({ rejection: replaced.rejection, status: 401 }),
      ).toEqual({ kind: 'stale' });
      const adopt = (
        deviceRevision: string,
      ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
        c.adoptDevice({
          ...personalOwner,
          deviceRevision,
          expectedAccountId: ACCOUNT_ID,
        });
      expect(await adopt(first)).toEqual(exists);
      expect(value(await c.lease(personalScope))).toBe(key);
      expect(await t.deviceDocument()).toMatchObject({
        organizationId: DEVICE_ORGANIZATION_ID,
        credentials: {},
      });
      expect(await c.readDevice()).toMatchObject({ kind: 'ok', gateway: null });
      at(7200);
      await storeTeamKey(t, 'gw_team_ahead_again_0050');
      const second = await device(240, 'dev_newest_0050');
      at(300);
      expect(await adopt(second)).toEqual(adopted);
      expect(value(await c.lease(personalScope))).toBe('dev_newest_0050');
      expect(await adopt(second)).toEqual({
        kind: 'ok',
        key: 'no-key',
        deviceCleared: false,
      });
      await device(10800, 'dev_ahead_then_cleared_0050');
      t.cloud.record = null;
      expect(await storeDeviceKey(t, '')).toEqual({ kind: 'cleared' });
      const fourth = await device(480, 'dev_on_time_0050');
      at(540);
      await c.save({
        ...personalSlot,
        apiKey: 'gw_personal_after_device_0050',
      });
      expect(await adopt(fourth)).toEqual(exists);
      expect(value(await c.lease(personalScope))).toBe(
        'gw_personal_after_device_0050',
      );
      expect(value(await c.lease(approvedTeam))).toBe(
        'gw_team_ahead_again_0050',
      );
    });

    it('clears the adopted device key and older ones but keeps a key staged after it, on a fresh, retried or exists adoption, and every key when nothing was copied (CAN-10670)', async () => {
      for (const mode of ['fresh', 'owned', 'empty', 'retry']) {
        const t = await setup();
        const c = t.custody;
        t.cloud.record = null;
        await configureDevice(t);
        const revision = await revisionOf(c);
        async function stage(
          baseUrlAtSave: string,
          apiKey: string,
        ): Promise<void> {
          t.cloud.record = null;
          expect(
            await c.save({ ...deviceSlot, baseUrlAtSave, apiKey }),
          ).toEqual(saved);
          t.clock.now += 1000;
        }
        const key = 'dev_adopted_0060',
          newer = 'gw_personal_newer_0060';
        if (mode !== 'empty') {
          await stage(GATEWAY_URL, 'dev_staged_before_0060');
          await stage(DEVICE_URL, key);
        }
        if (mode === 'retry') {
          t.cloud.record = entry();
          expect(await adoptPersonalKey(t, 'older')).toEqual(staleCopy);
        }
        await stage(MOVED_URL, 'dev_staged_after_0060');
        t.cloud.record = entry();
        if (mode === 'owned') await c.save({ ...personalSlot, apiKey: newer });
        const result = await adoptPersonalKey(t, revision);
        const empty = mode === 'empty';
        expect(result).toEqual(
          empty
            ? { ...adopted, key: 'no-key' }
            : mode === 'fresh'
              ? adopted
              : exists,
        );
        if (!empty)
          expect(value(await c.lease(personalScope))).toBe(
            mode === 'owned' ? newer : key,
          );
        expect(await t.deviceDocument()).not.toHaveProperty('config');
        t.cloud.record = null;
        for (const baseUrl of [GATEWAY_URL, DEVICE_URL, MOVED_URL])
          expect(await c.status({ ...deviceScope, baseUrl })).toMatchObject({
            kind: 'ok',
            hasKey: !empty && baseUrl === MOVED_URL,
          });
      }
    });

    it('recognizes a retried adoption by the device key it copied (CAN-10670): a replacement saved while the clock ran back is adopted, never cleared as copied, and a copy whose device key time never parsed keeps its recorded 401', async () => {
      const t = await setup();
      const c = t.custody;

      const start = t.clock.now;
      t.cloud.record = null;
      await configureDevice(t);
      const revision = await revisionOf(c);
      await storeDeviceKey(t, 'dev_first_0061');
      t.cloud.record = entry();
      t.clock.now = start + 60000;
      expect(await adoptPersonalKey(t, 'older')).toEqual(staleCopy);
      t.cloud.record = null;
      t.clock.now = start - 3600000;
      await storeDeviceKey(t, 'dev_replacement_0061');
      t.cloud.record = entry();
      expect(await adoptPersonalKey(t, revision)).toEqual(adopted);
      expect(value(await c.lease(personalScope))).toBe('dev_replacement_0061');
      const legacy = await setup();
      const port = legacy.custody;
      const record = {
        apiKey: 'dev_legacy_time_0061',
        baseUrlAtSave: DEVICE_URL,
        updatedAt: 'not-a-time',
      };
      await seed(
        legacy,
        'local-model-gateway',
        deviceDocument({ credentials: { [DEVICE_URL]: record } }),
      );
      const original = await revisionOf(port);
      expect(await adoptPersonalKey(legacy, 'older')).toEqual(staleCopy);
      const { rejection } = await required(port, personalScope);
      expect(await port.reject({ rejection, status: 401 })).toEqual({
        kind: 'recorded',
      });
      expect(await adoptPersonalKey(legacy, original)).toEqual(exists);
      expect(await port.status(personalScope)).toMatchObject({
        hasKey: true,
        validated: false,
        lastError: MODEL_GATEWAY_REJECTION_ERROR,
      });
      expect(await port.lease(personalScope)).toEqual(missing);
      legacy.cloud.record = null;
      legacy.clock.now += 60000;
      await configureDevice(legacy);
      await storeDeviceKey(legacy, 'dev_after_legacy_0061');
      legacy.cloud.record = entry();
      expect(await adoptPersonalKey(legacy, await revisionOf(port))).toEqual(
        adopted,
      );
      expect(value(await port.lease(personalScope))).toBe(
        'dev_after_legacy_0061',
      );
    });

    it('resolves a device URL with repeated /v1 segments to one endpoint: every read returns the URL and revision the update returned, a key saved at any spelling is the configured key, the lease and status find it at every spelling, an update, the save probe and a save sent any spelling name that endpoint with config and key kept, and adoption at any spelling copies the key to the account endpoint the account lease reads, replacing an older account key saved at another spelling, before the device record is cleared (CAN-10670, CAN-10708)', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = null;
      const url = DEVICE_URL,
        deep = url + '/v1/v1';
      const patch = { ...deviceConfig, baseUrl: deep };
      const updated = await c.updateDevice({
        ...patch,
        expectedRevision: 'absent',
      });
      if (updated.kind !== 'ok') throw new Error(updated.kind);
      const revision = updated.gateway.revision;
      expect(updated.gateway.baseUrl).toBe(url);
      expect(await c.readDevice()).toMatchObject({
        revision,
        gateway: { baseUrl: url },
      });
      const apiKey = 'dev_repeated_v1_0061';
      await c.save({ ...deviceSlot, baseUrlAtSave: deep + '/v1', apiKey });
      for (const scope of [
        { organizationId: DEVICE_ORGANIZATION_ID },
        deviceScope,
        { ...deviceScope, baseUrl: deep },
      ])
        expect(await c.status(scope)).toMatchObject({
          hasKey: true,
          baseUrlAtSave: url,
          keyForOtherUrl: false,
        });
      expect(value(await c.lease(deviceScope))).toBe(apiKey);
      expect(await c.lease({ ...deviceScope, baseUrl: url + '/v2' })).toEqual(
        missing,
      );
      const on = await c.updateDevice({
        ...patch,
        expectedRevision: revision,
        ...enabledDevice,
      });
      if (on.kind !== 'ok') throw new Error(on.kind);
      const expectedRevision = on.gateway.revision;
      expect(
        await c.updateDevice({
          ...patch,
          expectedRevision,
          baseUrl: url + '/v1/',
        }),
      ).toMatchObject({
        gateway: { baseUrl: url, revision: expectedRevision },
      });
      expect(value(await c.lease({ ...deviceScope, baseUrl: deep }))).toBe(
        apiKey,
      );
      expect(
        await c.authorize({ ...deviceScope, baseUrl: deep + '/' }),
      ).toMatchObject({
        kind: 'authorized',
        accountId: 'device',
        baseUrl: url,
        endpoint: url,
        gatewayKind: 'litellm',
      });
      const personal = entry({ personalGateways: [PERSONAL_A_ID] });
      t.cloud.record = personal;
      t.clock.now += 1000;
      await c.save({
        ...personalSlot,
        baseUrlAtSave: deep,
        apiKey: 'acct_deeper_v1_0061',
      });
      expect(value(await c.lease(personalScope))).toBe('acct_deeper_v1_0061');
      t.cloud.record = null;
      t.clock.now += 1000;
      const rotated = 'dev_rotated_v1_0061';
      await c.save({ ...deviceSlot, baseUrlAtSave: deep, apiKey: rotated });
      expect(value(await c.lease(deviceScope))).toBe(rotated);
      expect(await revisionOf(c)).toBe(expectedRevision);
      t.cloud.record = personal;
      const adopt = (
        deviceRevision: string,
      ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
        c.adoptDevice({ ...personalOwner, baseUrl: deep, deviceRevision });
      expect(await adopt('stale')).toEqual(staleCopy);
      expect(await t.deviceDocument()).toHaveProperty(
        ['credentials', url, 'apiKey'],
        rotated,
      );
      expect(value(await c.lease(personalScope))).toBe(rotated);
      expect(await adopt(expectedRevision)).toEqual(exists);
      expect(
        Object.values((await t.accountDocument())?.records ?? {}),
      ).toMatchObject([{ apiKey: rotated, baseUrlAtSave: url }]);
      expect(await t.deviceDocument()).toHaveProperty('credentials', {});
      expect(value(await c.lease({ ...personalScope, baseUrl: deep }))).toBe(
        rotated,
      );
    });

    it('decides an adoption by the account key the account lease serves, whatever spelling stored either key: an account key the single-strip rule stored at a deeper /v1 path covers a device key saved at repeated /v1 segments, an update sent that deeper path keeps the device key, a save at a URL that only fits the length limit before resolving is refused with the device key kept, and adoption answers exists and clears the device record only while the account lease and status find that account key at every spelling (CAN-10597, CAN-10670, CAN-10708)', async () => {
      const t = await setup();
      const c = t.custody;

      const url = DEVICE_URL,
        single = url + '/v1',
        deep = single + '/v1';
      const accountKey = 'acct_single_strip_0082',
        deviceKey = 'dev_repeated_v1_0082';
      const timestamp = '2026-12-20T00:00:00.000Z';
      const slot = modelGatewayCredentialKey(
        ACCOUNT_ID,
        PERSONAL_ORGANIZATION_ID,
      );
      const record = {
        ...personalSlot,
        accountId: ACCOUNT_ID,
        apiKey: accountKey,
        baseUrlAtSave: single,
        updatedAt: timestamp,
        savedAt: timestamp,
        gatewayId: PERSONAL_A_ID,
      };
      await seed(
        t,
        'model-gateway',
        JSON.stringify({ version: 2, records: { [slot]: record } }),
      );
      t.cloud.record = null;
      const patch = { ...deviceConfig, baseUrl: deep };
      const updated = await c.updateDevice({
        ...patch,
        expectedRevision: 'absent',
      });
      if (updated.kind !== 'ok') throw new Error(updated.kind);
      const revision = updated.gateway.revision;
      await c.save({ ...deviceSlot, baseUrlAtSave: deep, apiKey: deviceKey });
      expect(
        await c.updateDevice({
          ...patch,
          expectedRevision: revision,
          baseUrl: single,
        }),
      ).toMatchObject({ gateway: { baseUrl: url, revision } });
      const expanded = {
        ...deviceSlot,
        baseUrlAtSave: url + '/' + 'é'.repeat(400) + '/v1/v1',
        apiKey: 'dev_expanded_url_0082',
      };
      expect(await c.save(expanded)).toEqual({ kind: 'invalidEndpoint' });
      expect(value(await c.lease(deviceScope))).toBe(deviceKey);
      t.cloud.record = entry({ personalGateways: [PERSONAL_A_ID] });
      for (const baseUrl of [url, deep + '/']) {
        const scope = { ...personalScope, baseUrl };
        expect(value(await c.lease(scope))).toBe(accountKey);
        expect(await c.status(scope)).toMatchObject({
          hasKey: true,
          baseUrlAtSave: single,
        });
      }
      expect(
        await c.adoptDevice({
          ...personalOwner,
          baseUrl: deep,
          deviceRevision: revision,
        }),
      ).toEqual(exists);
      expect(await t.deviceDocument()).toHaveProperty('credentials', {});
      expect(
        Object.values((await t.accountDocument())?.records ?? {}).map(
          (r) => r.apiKey,
        ),
      ).toEqual([accountKey]);
      expect(value(await c.lease(personalScope))).toBe(accountKey);
    });

    it('seeds main device file with each URL resolved to its one endpoint, as main reads it: endpoints that resolve to one keep only the newest key, whole (CAN-10670, CAN-10708)', async () => {
      const t = await setup();
      const c = t.custody;
      t.cloud.record = null;
      const url = `${DEVICE_URL}/prefix`;
      const older = {
        apiKey: 'dev_seed_older_0072',
        baseUrlAtSave: `${url}/v1/v1`,
        updatedAt: '2026-12-18T00:00:00.000Z',
        lastError: 'stale',
      };
      const newer = {
        apiKey: 'dev_seed_newer_0072',
        baseUrlAtSave: `${url}/v1/v1/`,
        updatedAt: '2026-12-19T00:00:00.000Z',
        validated: true,
      };
      const legacy = deviceDocument({
        config: {
          displayName: null,
          baseUrl: `${url}/v1/v1`,
          models: [],
          enabled: true,
          kind: 'litellm',
          onlyThisGateway: false,
          promptCachePassthrough: true,
        },
        credentials: {
          [`${url}/v1/v1/`]: newer,
          [`${url}/v1/v1`]: older,
        },
      });
      await expect(
        seed(t, 'local-model-gateway', legacy),
      ).resolves.toMatchObject({ kind: 'committed' });
      expect(await t.deviceDocument()).toHaveProperty('credentials', {
        [url]: { ...newer, baseUrlAtSave: url },
      });
      const read = await t.custody.readDevice();
      if (read.kind !== 'ok') throw new Error('No device record');
      expect(read.gateway?.baseUrl).toBe(url);
      await expect(
        t.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
      ).resolves.toMatchObject({
        hasKey: true,
        baseUrlAtSave: url,
        validated: true,
      });

      for (const baseUrl of [url, url + '/v1/v1']) {
        const scope = { ...deviceScope, baseUrl };
        expect(await c.probeKey(scope)).toEqual({
          kind: 'key',
          apiKey: newer.apiKey,
          gatewayKind: 'litellm',
          egress: ANY_EGRESS,
        });
        expect(value(await c.lease(scope))).toBe(newer.apiKey);
      }
      expect(await c.probeKey(deviceScope)).toEqual({ kind: 'noKey' });
      expect(await c.lease(deviceScope)).toEqual(missing);
    });

    it('keeps a staged device key at its own endpoint: an active key and one staged at another path stay apart through reads, the lease and the next write, while a key saved one /v1 segment deeper is the active endpoint and replaces only the active key (CAN-10670, CAN-10708)', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = null;
      const update = await c.updateDevice({
        ...deviceConfig,
        expectedRevision: 'absent',
        baseUrl: DEVICE_URL + '/v1',
      });
      if (update.kind !== 'ok') throw new Error(update.kind);
      expect(update.gateway.baseUrl).toBe(DEVICE_URL);
      const staged = DEVICE_URL + '/staged';
      const active = 'dev_active_0071',
        next = 'dev_staged_0071',
        replaced = 'dev_deeper_0071';
      async function save(
        baseUrlAtSave: string,
        apiKey: string,
      ): Promise<void> {
        t.clock.now += 1000;
        expect(await c.save({ ...deviceSlot, baseUrlAtSave, apiKey })).toEqual(
          saved,
        );
      }
      const stored = (apiKey: string): object => ({
        credentials: {
          [DEVICE_URL]: { apiKey, baseUrlAtSave: DEVICE_URL },
          [staged]: { apiKey: next, baseUrlAtSave: staged },
        },
      });
      await save(DEVICE_URL + '/v1', active);
      await save(staged + '/v1/v1', next);
      expect(value(await c.lease(deviceScope))).toBe(active);
      for (const baseUrl of [undefined, staged + '/v1']) {
        expect(
          await c.status({
            organizationId: DEVICE_ORGANIZATION_ID,
            ...(baseUrl && { baseUrl }),
          }),
        ).toMatchObject({
          hasKey: true,
          baseUrlAtSave: baseUrl ? staged : DEVICE_URL,
        });
      }
      expect(
        await c.recordConflictNotice({
          accountId: ACCOUNT_ID,
          revision: update.gateway.revision,
        }),
      ).toEqual({ kind: 'ok', recorded: true });
      expect(await t.deviceDocument()).toMatchObject(stored(active));
      expect(value(await c.lease(deviceScope))).toBe(active);
      await save(DEVICE_URL + '/v1/v1', replaced);
      expect(await t.deviceDocument()).toMatchObject(stored(replaced));
      for (const suffix of ['', '/v1', '/v1/v1'])
        expect(
          value(
            await c.lease({ ...deviceScope, baseUrl: DEVICE_URL + suffix }),
          ),
        ).toBe(replaced);
    });

    it('names the routed gateway preset for the save probe, only at the URL the gateway is routed at', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = entry({
        role: 'ADMIN',
        policies: [{ ...TEAM_A, gatewayKind: 'ibm-bob' }],
      });
      for (const scope of [approvedTeam, teamScope])
        expect(await c.authorize(scope)).toMatchObject({
          kind: 'authorized',
          gatewayId: LITELLM_ID,
          gatewayKind: 'ibm-bob',
        });
      expect(
        await c.authorize({ ...approvedTeam, baseUrl: MOVED_URL }),
      ).not.toHaveProperty('gatewayKind');
      t.cloud.record = null;
      await c.updateDevice({
        ...deviceConfig,
        ...enabledDevice,
        expectedRevision: 'absent',
      });
      expect(await c.authorize(deviceScope)).toMatchObject({
        kind: 'authorized',
        accountId: 'device',
        gatewayKind: 'litellm',
      });
      expect(
        await c.authorize({ ...deviceScope, baseUrl: MOVED_URL }),
      ).not.toHaveProperty('gatewayKind');
    });

    it('never puts a key in a result, event, status or log: only the lease carries it', async () => {
      const t = await setup();
      const c = t.custody;
      t.cloud.record = entry({ role: 'ADMIN' });
      const logged: unknown[] = [];
      const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
      const spies = methods.map((method) =>
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args);
        }),
      );
      const KEY = 'sk-secretvalue0123456789WXYZ';
      try {
        const status = (): Promise<unknown> =>
          c.status({ organizationId: ORGANIZATION_ID, gatewayId: LITELLM_ID });
        const outcomes: unknown[] = [
          await storeTeamKey(t, KEY),
          await c.save({ ...teamKey, apiKey: KEY, baseUrlAtSave: 'not a url' }),
          await status(),
          await c.listGatewayIds(owner),
          await c.claimLegacy({}),
          await c.readDevice(),
        ];
        const leased = await required(c, approvedTeam);
        expect(leased.value).toBe(KEY);
        outcomes.push(
          leased.rejection,
          await c.reject({ rejection: leased.rejection, status: 401 }),
          await c.clear({ organizationId: ORGANIZATION_ID }),
        );
        expect(outcomes[1]).toEqual({ kind: 'invalidEndpoint' });
        expect(outcomes[2]).toMatchObject({
          kind: 'ok',
          hasKey: true,
          maskedSuffix: 'sk-…WXYZ',
        });
        for (const [short, maskedSuffix] of [
          ['ab12', '…'],
          ['sk-ab12', 'sk-…'],
          ['sk-abc123', 'sk-…'],
          ['sk-ab12cd34', 'sk-…cd34'],
        ]) {
          await storeTeamKey(t, short);
          const masked = await status();
          expect(masked).toMatchObject({
            kind: 'ok',
            hasKey: true,
            maskedSuffix,
          });
          outcomes.push(masked);
        }
        const seen = JSON.stringify([outcomes, t.changes, logged]);
        expect(seen).not.toContain(KEY);
        expect(seen).not.toContain('secretvalue');
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  describe('gateway key custody, main to the daemon (CAN-10598 G-2a)', () => {
    afterEach(() => {
      for (const t of subjects.splice(0)) t.dispose();
    });
    const notSeeded = {
      kind: 'notSeeded',
      slot: expect.stringMatching(/^(local-)?model-gateway$/) as string,
    };
    const accountStatus = (
      target: Subject,
    ): ReturnType<ModelGatewayCustody['status']> =>
      target.custody.status({
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
      });

    it('answers notSeeded on every read, write, lease and device read while main still holds a family the vault never took, and an empty-document seed clears it', async () => {
      const t = await setup();
      const c = t.custody;
      t.legacy.account = 'cipher:main account file';
      t.legacy.device = 'cipher:main device file';
      expect(await accountStatus(t)).toEqual(notSeeded);
      expect(
        await c.save({
          expectedAccountId: ACCOUNT_ID,
          ...teamKey,
          apiKey: 'gw_never_stored_0020',
        }),
      ).toEqual(notSeeded);
      expect(await c.clear({ organizationId: ORGANIZATION_ID })).toEqual(
        notSeeded,
      );
      expect(await c.lease(approvedTeam)).toEqual(notSeeded);
      expect(await c.readDevice()).toEqual({
        kind: 'notSeeded',
        slot: 'local-model-gateway',
      });
      expect(await c.probeKey(approvedTeam)).toEqual(notSeeded);
      expect(
        await c.probeKey({
          ...approvedTeam,
          apiKey: 'gw_candidate_0020',
        }),
      ).toEqual({
        kind: 'key',
        apiKey: 'gw_candidate_0020',
        egress: { deviceHosts: notSeeded, accountBaseUrls: [GATEWAY_URL] },
      });
      t.cloud.record = null;
      expect(await c.lease(deviceScope)).toEqual(notSeeded);
      t.cloud.record = entry();
      expect(await t.accountDocument()).toBeNull();
      expect(await t.deviceDocument()).toBeNull();
      expect(t.changes).toEqual([]);
      expect(await seed(t, 'local-model-gateway', deviceDocument())).toEqual({
        kind: 'committed',
      });
      expect(await c.readDevice()).toMatchObject({
        kind: 'ok',
        organizationId: DEVICE_ORGANIZATION_ID,
      });
      expect(await accountStatus(t)).toEqual({
        kind: 'notSeeded',
        slot: 'model-gateway',
      });
      expect(
        await seed(
          t,
          'model-gateway',
          JSON.stringify({ version: 2, records: {} }),
        ),
      ).toEqual({ kind: 'committed' });
      expect(await accountStatus(t)).toMatchObject({
        kind: 'ok',
        hasKey: false,
      });
      expect(
        await c.save({
          expectedAccountId: ACCOUNT_ID,
          ...teamKey,
          apiKey: 'gw_after_seed_0020',
        }),
      ).toEqual({ kind: 'saved' });
      expect(value(await c.lease(approvedTeam))).toBe('gw_after_seed_0020');
    });

    it('raises no guard without a legacy file or for a family the owner cleared, and stays off once seen for the process', async () => {
      const target = await subject();
      const cleared = await subject();
      try {
        expect(await target.custody.readDevice()).toMatchObject({
          kind: 'ok',
          revision: 'absent',
        });
        target.legacy.device = 'cipher:late device file';
        expect(await target.custody.readDevice()).toMatchObject({
          kind: 'ok',
        });
        cleared.legacy.account = 'cipher:main account file';
        expect(await cleared.raw.account.clear()).toEqual({
          kind: 'committed',
        });
        expect(await accountStatus(cleared)).toMatchObject({
          kind: 'ok',
          hasKey: false,
        });
      } finally {
        target.dispose();
        cleared.dispose();
      }
    });

    it('answers storageUnavailable for a legacy file it cannot read, never an empty read, and asks again on the next call', async () => {
      const t = await setup();
      const c = t.custody;
      t.cloud.record = null;
      t.legacy.device = Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
      const unavailable = { kind: 'storageUnavailable' };
      expect(await c.readDevice()).toEqual(unavailable);
      expect(await c.lease(deviceScope)).toEqual(unavailable);
      expect(await storeDeviceKey(t, 'dev_never_stored_0021')).toEqual(
        unavailable,
      );
      expect(await t.deviceDocument()).toBeNull();
      t.legacy.device = 'cipher:readable device file';
      expect(await c.readDevice()).toEqual(notSeeded);
    });

    it("keeps the guard on for a newer writer's file (a version above 2): it is never seeded, so nothing reads as empty", async () => {
      const t = await setup();
      const newer = JSON.stringify({ version: 3, records: {} });
      t.legacy.account = `cipher:${newer}`;
      expect(await accountStatus(t)).toEqual(notSeeded);
      expect(await seed(t, 'model-gateway', newer)).toEqual({
        kind: 'blocked',
        reason: 'denied',
      });
      expect(await accountStatus(t)).toEqual(notSeeded);
      expect(await t.accountDocument()).toBeNull();
    });

    it('picks the re-probe key: a candidate needs no saved slot, a saved key needs the policy of the owner read after the vault, and the device key is refused once a Personal organization exists', async () => {
      const { target: t, during } = await readRace();
      subjects.push(t);
      const c = t.custody;
      t.cloud.record = entry({
        policies: [{ ...TEAM_A, gatewayKind: 'ibm-bob' }],
      });
      const apiKey = 'gw_candidate_0023';
      const candidate = { ...approvedTeam, apiKey };
      const key = { kind: 'key', apiKey, egress: ANY_EGRESS };
      expect(await c.probeKey({ ...candidate, baseUrl: MOVED_URL })).toEqual(
        key,
      );
      expect(await c.probeKey(candidate)).toEqual({
        ...key,
        gatewayKind: 'ibm-bob',
      });
      expect(await c.probeKey({ ...approvedTeam, baseUrl: MOVED_URL })).toEqual(
        outside,
      );
      expect(await c.probeKey(approvedTeam)).toEqual({ kind: 'noKey' });
      await storeTeamKey(t, 'gw_saved_0023');
      expect(await c.probeKey(approvedTeam)).toEqual({
        ...key,
        apiKey: 'gw_saved_0023',
        gatewayKind: 'ibm-bob',
      });
      const changed = { kind: 'accountChanged' };
      expect(
        await c.probeKey({
          ...approvedTeam,
          expectedAccountId: OTHER_ACCOUNT_ID,
        }),
      ).toEqual(changed);
      during.account = (): void => {
        t.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
      };
      expect(
        await c.probeKey({ ...approvedTeam, expectedAccountId: ACCOUNT_ID }),
      ).toEqual(changed);
      expect(await c.probeKey(approvedTeam)).toEqual({ kind: 'noKey' });
      for (const scope of [deviceScope, { ...deviceScope, apiKey }])
        expect(await c.probeKey(scope)).toEqual(outside);
      t.cloud.record = null;
      expect(await c.probeKey(deviceScope)).toEqual({ kind: 'noKey' });
      await c.updateDevice({
        ...deviceConfig,
        ...enabledDevice,
        expectedRevision: 'absent',
      });
      await storeDeviceKey(t, 'dev_saved_0023');
      const deviceHosts = ['device.example.test', 'device.example.test'];
      expect(await c.probeKey(deviceScope)).toEqual({
        kind: 'key',
        apiKey: 'dev_saved_0023',
        gatewayKind: 'litellm',
        egress: { deviceHosts, accountBaseUrls: [] },
      });
      expect(await c.probeKey({ ...deviceScope, apiKey })).toEqual({
        ...key,
        gatewayKind: 'litellm',
      });
      during.device = (): void => {
        t.cloud.record = entry();
      };
      expect(await c.probeKey({ ...teamScope, apiKey })).toEqual({
        ...key,
        egress: { deviceHosts, accountBaseUrls: [GATEWAY_URL] },
      });
    });

    it("authorizes a save only once its target family is seeded, before any probe, while a candidate's validate needs no seed", async () => {
      const t = await setup();
      const c = t.custody;
      t.legacy.account = 'cipher:main account file';
      const authorize = (
        input: Partial<Parameters<ModelGatewayCustody['authorize']>[0]>,
      ): ReturnType<ModelGatewayCustody['authorize']> =>
        c.authorize({
          ...approvedTeam,
          ...input,
        });
      expect(await authorize({ forSave: true })).toEqual(notSeeded);
      expect(await authorize({})).toMatchObject({
        kind: 'authorized',
        accountId: ACCOUNT_ID,
      });
      t.cloud.record = null;
      expect(
        await authorize({
          organizationId: DEVICE_ORGANIZATION_ID,
          gatewayId: undefined,
          baseUrl: DEVICE_URL,
          forSave: true,
        }),
      ).toMatchObject({ kind: 'authorized' });
      t.cloud.record = entry();
      expect(
        await seed(
          t,
          'model-gateway',
          JSON.stringify({ version: 2, records: {} }),
        ),
      ).toEqual({ kind: 'committed' });
      expect(await authorize({ forSave: true })).toMatchObject({
        kind: 'authorized',
        accountId: ACCOUNT_ID,
      });
    });

    it("never classifies an organization the account doesn't name as an account's while the device document is unreadable: a candidate gets that read's failure", async () => {
      const t = await setup();
      const c = t.custody;
      t.legacy.device = 'cipher:main device file';
      const candidate = (
        organizationId: string,
      ): ReturnType<ModelGatewayCustody['probeKey']> =>
        c.probeKey({
          organizationId,
          baseUrl: DEVICE_URL,
          apiKey: 'dev_candidate_0026',
        });
      expect(await candidate(DEVICE_ORGANIZATION_ID)).toEqual(notSeeded);
      expect(await candidate('66666666-6666-4666-8666-666666666666')).toEqual(
        notSeeded,
      );
      expect(await c.probeKey(deviceScope)).toEqual({
        kind: 'outsideAccountPolicy',
      });
      for (const organizationId of [ORGANIZATION_ID, PERSONAL_ORGANIZATION_ID])
        expect(await candidate(organizationId)).toMatchObject({
          kind: 'key',
          apiKey: 'dev_candidate_0026',
        });
    });

    it("keeps a healthy device gateway serving beside an account file it can't read: only a decision needing the account family fails", async () => {
      const t = await setup();
      const c = t.custody;
      t.legacy.account = Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
      expect(await seed(t, 'local-model-gateway', deviceDocument())).toEqual({
        kind: 'committed',
      });
      const device = deviceScope;
      for (const [index, record] of [
        null,
        entry({ personal: false }),
      ].entries()) {
        t.cloud.record = record;
        const key = `dev_saved_beside_eacces_002${index}`;
        expect(await c.authorize({ ...device, forSave: true })).toMatchObject({
          kind: 'authorized',
          accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
        });
        expect(
          await c.save({
            ...device,
            baseUrlAtSave: DEVICE_URL,
            apiKey: key,
          }),
        ).toEqual({ kind: 'saved' });
        expect(value(await c.lease(deviceScope))).toBe(key);
        expect(await c.probeKey(device)).toMatchObject({
          kind: 'key',
          apiKey: key,
        });
        expect(
          await c.status({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).toMatchObject({ kind: 'ok', hasKey: true });
      }
      const unavailable = { kind: 'storageUnavailable' };
      expect(await accountStatus(t)).toEqual(unavailable);
      expect(await c.probeKey(approvedTeam)).toEqual(unavailable);
      expect(
        await c.authorize({
          ...approvedTeam,
          forSave: true,
        }),
      ).toEqual(unavailable);
      expect(await c.lease(approvedTeam)).toEqual(unavailable);
      expect(await t.accountDocument()).toBeNull();
      t.legacy.account = 'cipher:main account file';
      expect(await accountStatus(t)).toEqual(notSeeded);
    });

    it('decides an organization the account names from the account while the device document is unseeded or unreadable: its re-probe, lease, status and save never wait on the device family', async () => {
      const t = await setup();
      const c = t.custody;

      t.cloud.record = entry({ personal: false });
      t.legacy.device = 'cipher:main device file';
      const apiKey = 'gw_team_beside_unseeded_0027';
      const team = approvedTeam;
      await storeTeamKey(t, apiKey);
      for (const failure of [notSeeded, { kind: 'storageUnavailable' }]) {
        expect(await c.probeKey(team)).toEqual({
          kind: 'key',
          apiKey,
          egress: { deviceHosts: failure, accountBaseUrls: [GATEWAY_URL] },
        });
        expect(await c.probeKey({ ...team, baseUrl: MOVED_URL })).toEqual(
          outside,
        );
        expect(value(await c.lease(team))).toBe(apiKey);
        expect(await accountStatus(t)).toMatchObject({
          kind: 'ok',
          hasKey: true,
        });
        expect(await c.authorize({ ...team, forSave: true })).toMatchObject({
          kind: 'authorized',
          accountId: ACCOUNT_ID,
        });
        for (const organizationId of [
          DEVICE_ORGANIZATION_ID,
          '88888888-8888-4888-8888-888888888888',
        ]) {
          const scope = { ...deviceScope, organizationId };
          expect(await c.probeKey(scope)).toEqual(failure);
          expect(await c.probeKey({ ...scope, apiKey })).toEqual(failure);
          expect(await c.lease(scope)).toEqual(failure);
        }
        t.legacy.device = Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
      }
      const replacement = 'gw_team_saved_beside_unread_0027';
      expect(
        await c.save({
          ...teamKey,
          apiKey: replacement,
          expectedAccountId: ACCOUNT_ID,
        }),
      ).toEqual(saved);
      expect(value(await c.lease(team))).toBe(replacement);
      expect(await t.deviceDocument()).toBeNull();
    });

    it("reports the device gateway's hosts and the account's gateway URLs for the egress check, with main's base URL rules", async () => {
      const t = await setup();
      const c = t.custody;

      const extra = 'https://second.example.test:8443';
      t.cloud.record = entry({
        policies: [TEAM_A, { gatewayId: LITELLM_2_ID, baseUrl: extra }],
      });
      await configureDevice(t);
      const probe = { ...teamScope, apiKey: 'gw_candidate_0027' };
      const deviceHosts = ['device.example.test'];
      const egress = { deviceHosts, accountBaseUrls: [GATEWAY_URL, extra] };
      expect(await c.authorize(approvedTeam)).toMatchObject({
        kind: 'authorized',
        egress,
      });
      expect(await c.probeKey(probe)).toMatchObject({ kind: 'key', egress });
      t.cloud.record = null;
      for (const read of [
        { kind: 'inactive' },
        {
          kind: 'ok',
          record: null,
          credentialGeneration: 1,
          sessionExpired: false,
        },
      ] as const) {
        t.cloud.read = read;
        expect(await c.probeKey(probe)).toMatchObject({
          kind: 'key',
          egress: { deviceHosts, accountBaseUrls: [] },
        });
      }
      for (const failure of [
        { kind: 'unavailable', reason: 'busy' },
        new Error('read failed'),
      ] as const) {
        t.cloud.read = failure;
        const unavailable = { kind: 'storageUnavailable' };
        expect(await c.authorize(approvedTeam)).toEqual(unavailable);
        expect(await c.probeKey(probe)).toEqual(unavailable);
      }
      const personal = (
        baseUrl: string,
      ): {
        organizationId: string;
        kind: 'model-gateway';
        baseUrl: string;
        models: [];
        enforced: boolean;
        promptCachePassthrough: boolean;
      } => ({
        organizationId: PERSONAL_ORGANIZATION_ID,
        kind: 'model-gateway',
        baseUrl,
        models: [],
        enforced: false,
        promptCachePassthrough: true,
      });
      expect(accountModelGatewayBaseUrls(null)).toEqual([]);
      expect(
        accountModelGatewayBaseUrls({
          accountId: ACCOUNT_ID,
          capabilities: [],
          personalOrganizationId: PERSONAL_ORGANIZATION_ID,
          organizations: [],
          enforcedSettings: entry().enforcedSettings,
          personalModelGateway: personal('https://personal.example.test'),
          personalModelGateways: [
            personal('https://personal.example.test'),
            personal('https://personal-2.example.test'),
          ],
        }),
      ).toEqual([
        GATEWAY_URL,
        'https://personal.example.test',
        'https://personal.example.test',
        'https://personal-2.example.test',
      ]);
    });

    it("reports main's connection fingerprint for a usable key only, never the key", async () => {
      const t = await setup();
      const c = t.custody;

      const fingerprint = 'connectionFingerprint';
      expect(await accountStatus(t)).not.toHaveProperty(fingerprint);
      for (const validated of [true, undefined]) {
        const apiKey = validated ? 'gw_validated_0024' : 'gw_unchecked_0024';
        await c.save({ ...teamKey, apiKey, ...(validated && { validated }) });
        const status = await accountStatus(t);
        expect(status).toMatchObject({
          connectionFingerprint: generation(
            JSON.stringify([GATEWAY_URL, apiKey]),
          ),
        });
        expect(JSON.stringify(status)).not.toContain(apiKey);
      }
      const apiKey = 'gw_invalid_0024';
      await c.save({ ...teamKey, apiKey, validated: false });
      expect(await accountStatus(t)).not.toHaveProperty(fingerprint);
      const lastError = 'Gateway returned HTTP 500.';
      await c.save({ ...teamKey, apiKey, validated: true, lastError });
      const errored = await accountStatus(t);
      expect(errored).toMatchObject({ kind: 'ok', validated: true, lastError });
      expect(errored).not.toHaveProperty(fingerprint);
      await c.save({ ...teamKey, apiKey: 'gw_rejected_0024', validated: true });
      const { rejection } = await required(c, approvedTeam);
      await c.reject({ rejection, status: 401 });
      const rejected = await accountStatus(t);
      expect(rejected).toMatchObject({
        kind: 'ok',
        lastError: MODEL_GATEWAY_REJECTION_ERROR,
      });
      expect(rejected).not.toHaveProperty(fingerprint);
    });
  });
}
