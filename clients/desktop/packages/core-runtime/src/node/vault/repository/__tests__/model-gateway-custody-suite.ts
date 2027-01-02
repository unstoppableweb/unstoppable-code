import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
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
import { parseLocalModelGatewayDocument } from '../../local-model-gateway-document';
import {
  createModelGatewayCustody,
  type ModelGatewayCustody,
  type ModelGatewayCustodyChange,
  type ModelGatewayMutationFence,
} from '../../model-gateway-custody';
import {
  createModelGatewayCustodyFamily,
  type ModelGatewayCustodyFamily,
} from '../../model-gateway-family';
import {
  gatewayUrlFingerprint,
  modelGatewayCredentialKey,
  parseModelGatewayDocument,
  type ModelGatewayDocument,
  type ModelGatewayRejectionIdentity,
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
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';
export const GATEWAY_URL = 'https://gateway.example.test';
const MOVED_URL = 'https://moved.example.test';
export const DEVICE_URL = 'https://device.example.test';
const EARLIER = '2026-12-18T00:00:00.000Z';
const sha256 = (value: string): string =>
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
  const route = { models: [], enforced: false, promptCachePassthrough: true };
  const at = { createdAt: EARLIER, updatedAt: EARLIER };
  const personal = options.personalGateways?.map((gatewayId) => ({
    ...route,
    kind: 'model-gateway',
    organizationId: PERSONAL_ORGANIZATION_ID,
    gatewayId,
    baseUrl: DEVICE_URL,
  }));
  const policies = options.policies ?? [
    { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
  ];
  const reported = policies.map(({ gatewayId, baseUrl }) => ({
    gatewayId,
    enabled: true,
    baseUrlFingerprint: gatewayUrlFingerprint(baseUrl),
  }));
  const record = readCloudAccountRecord({
    ...at,
    apiKey: 'csk_account_credential',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    account: {
      id: options.accountId ?? ACCOUNT_ID,
      name: 'Gateway account',
      email: 'gateway@example.test',
      role: 'DEVELOPER',
    },
    ...(options.personal !== false && {
      personalOrganizationId: PERSONAL_ORGANIZATION_ID,
    }),
    ...(personal && {
      personalModelGateway: personal[0],
      personalModelGateways: personal,
    }),
    organizations: [
      {
        ...at,
        id: ORGANIZATION_ID,
        name: 'Gateway org',
        role: options.role ?? 'MEMBER',
      },
    ],
    ...(options.fingerprints && {
      organizationModelGatewayConfigs: [
        {
          organizationId: ORGANIZATION_ID,
          enabled: true,
          configured: true,
          baseUrlFingerprint: reported[0]?.baseUrlFingerprint,
          gateways: reported,
        },
      ],
    }),
    enforcedSettings: [
      {
        organizationId: ORGANIZATION_ID,
        organizationName: 'Gateway org',
        policies: policies.map((policy) => ({
          ...route,
          kind: 'model-gateway',
          ...policy,
        })),
      },
    ],
  });
  if (!record) throw new Error('Invalid test account entry');
  return record;
}

type Point = `${'account' | 'device'} ${'read' | 'write' | 'import'}`;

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
  readonly during: Partial<Record<Point, () => unknown>>;
  readonly changes: ModelGatewayCustodyChange[];
  readonly clock: { now: number };
  accountDocument(): Promise<ModelGatewayDocument | null>;
  deviceDocument(): Promise<unknown>;
  dispose(): void;
}

export async function subject(
  options: {
    readonly reserved?: boolean;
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
  const during: Subject['during'] = {};
  const fire = async (point: Point): Promise<void> => {
    const run = during[point];
    delete during[point];
    await run?.();
  };
  function family(
    row: DaemonVaultFamilyRow,
    name: 'account' | 'device',
  ): ModelGatewayCustodyFamily {
    const journal = reader.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    const composed = createModelGatewayCustodyFamily({
      row: { ...row, state: 'active' },
      identity,
      repository: () => Promise.resolve(reader.repository),
      probeKeyIfDue: () => reader.probeKeyIfDue(),
      writer: () => Promise.resolve(reader.writer(row.family)),
      journal: () => Promise.resolve(journal),
      legacyGeneration: () => {
        const file = legacy[name];
        return file instanceof Error
          ? Promise.reject(file)
          : Promise.resolve(file === null ? null : sha256(file));
      },
    });
    const { authority, put } = composed;
    return {
      ...composed,
      row: { ...row, state: options.reserved ? 'reserved' : 'active' },
      put: {
        put: async (material) => {
          const result = await put.put(material);
          await fire(`${name} write`);
          return result;
        },
      },
      authority: {
        ...authority,
        resolve: async (purpose) => {
          const read = await authority.resolve(purpose);
          await fire(`${name} read`);
          return read;
        },
        importIfAbsent: async (input) => {
          await fire(`${name} import`);
          return authority.importIfAbsent(input);
        },
      },
    };
  }
  const account = family(MODEL_GATEWAY_FAMILY_ROW, 'account');
  const device = family(LOCAL_MODEL_GATEWAY_FAMILY_ROW, 'device');
  const cloud: Subject['cloud'] = { record: entry() };
  const cloudAccount: Pick<CloudAccountAuthority, 'read'> = {
    read: () => {
      const { read, record } = cloud;
      if (read instanceof Error) return Promise.reject(read);
      if (read) return Promise.resolve(read);
      return Promise.resolve(
        record
          ? {
              kind: 'ok',
              record,
              credentialGeneration: 1,
              sessionExpired: false,
            }
          : { kind: 'inactive' },
      );
    },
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
    return resolved.kind === 'available'
      ? Buffer.from(resolved.material).toString('utf8')
      : null;
  }
  return {
    custody,
    cloud,
    legacy,
    raw: { account: account.authority, device: device.authority },
    during,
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

type Family = ModelGatewayCustodyChange['family'];

export function seed(
  target: Subject,
  family: Family,
  text: string,
): ReturnType<VaultFamilyAuthority['importIfAbsent']> {
  target.legacy[family === 'model-gateway' ? 'account' : 'device'] =
    `cipher:${text}`;
  const found = target.custody
    .seedFamilies()
    .find((candidate) => candidate.row.family === family);
  if (!found) throw new Error('No seed family');
  return found.authority.importIfAbsent({
    source: identity,
    legacyGeneration: sha256(`cipher:${text}`),
    material: Buffer.from(text, 'utf8'),
  });
}

interface Where {
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrl: string;
}
interface Extra {
  readonly expectedAccountId?: string | null;
  readonly signal?: AbortSignal;
}

const TEAM: Where = {
  organizationId: ORGANIZATION_ID,
  gatewayId: LITELLM_ID,
  baseUrl: GATEWAY_URL,
};
const TEAM_2: Where = { ...TEAM, gatewayId: LITELLM_2_ID };
const TEAM_DEFAULT: Where = {
  organizationId: ORGANIZATION_ID,
  baseUrl: GATEWAY_URL,
};
const PERSONAL: Where = {
  organizationId: PERSONAL_ORGANIZATION_ID,
  baseUrl: DEVICE_URL,
};
const DEVICE: Where = {
  organizationId: DEVICE_ORGANIZATION_ID,
  baseUrl: DEVICE_URL,
};
const UNNAMED: Where = { ...DEVICE, organizationId: UNKNOWN_ID };
const at = (where: Where, baseUrl: string): Where => ({ ...where, baseUrl });

const A: Policy = { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL };
const B: Policy = { gatewayId: LITELLM_2_ID, baseUrl: GATEWAY_URL };
const A_MOVED: Policy = { gatewayId: LITELLM_ID, baseUrl: MOVED_URL };
const OTHER = entry({ accountId: OTHER_ACCOUNT_ID });
const SLOT = modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID);
const slotOf = (gatewayId: string): string =>
  modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID, gatewayId);
const DEVICE_PRESET = {
  kind: 'litellm',
  enabled: true,
  models: [
    {
      id: 'device-model',
      gatewayId: 'device-model',
      label: 'Device model',
      harness: 'claude',
      contextWindow: 200_000,
      supportedThinkingLevels: [],
      toolSchemaProfile: 'standard',
    },
  ],
};

const teamRecord = (apiKey: string, fields: object = {}): object => ({
  accountId: ACCOUNT_ID,
  organizationId: ORGANIZATION_ID,
  apiKey,
  baseUrlAtSave: GATEWAY_URL,
  updatedAt: EARLIER,
  ...fields,
});
const accountFile = (records: Record<string, object>, version = 2): string =>
  JSON.stringify({ version, records });
const deviceFile = (
  credentials: Record<string, object>,
  baseUrl = DEVICE_URL,
): string =>
  JSON.stringify({
    version: 1,
    organizationId: DEVICE_ORGANIZATION_ID,
    config: {
      displayName: null,
      baseUrl,
      models: [],
      enabled: false,
      onlyThisGateway: false,
      promptCachePassthrough: true,
    },
    credentials,
  });

const FOR_ACCOUNT = [
  'authorize',
  'status',
  'lease',
  'probeKey',
  'save',
  'clear',
  'claimLegacy',
  'adoptDevice',
] as const;
const WRITES = [
  'save',
  'clear',
  'claimLegacy',
  'adoptDevice',
  'clearForEndpoint',
  'clearForRemovedGateway',
  'reject',
  'updateDevice',
  'clearDevice',
  'recordConflictNotice',
  'recordKeptAccountChoice',
] as const;
const DEVICE_READS = ['readDevice', 'readKeptAccountChoice'] as const;
type Operation =
  | (typeof FOR_ACCOUNT)[number]
  | (typeof WRITES)[number]
  | (typeof DEVICE_READS)[number]
  | 'listGatewayIds';
const EVERY: readonly Operation[] = [
  ...new Set<Operation>([...FOR_ACCOUNT, ...WRITES, ...DEVICE_READS]),
  'listGatewayIds',
];

export function registerModelGatewayCustodySuite(): void {
  describe('gateway key custody', () => {
    let t: Subject;
    let fault: 'before commit' | 'after commit' | null;
    const fail = (when: typeof fault): void => {
      if (fault !== when) return;
      fault = null;
      throw new Error(`Synthetic failure ${when}`);
    };
    beforeEach(async () => {
      fault = null;
      t = await subject({
        faults: {
          beforeWrite: () => fail('before commit'),
          sync: (commit) => {
            commit();
            fail('after commit');
          },
        },
      });
    });
    afterEach(() => t.dispose());

    const save = async (
      apiKey: string,
      where = TEAM,
      extra: Partial<Parameters<ModelGatewayCustody['save']>[0]> = {},
    ): Promise<string> =>
      (
        await t.custody.save({
          ...where,
          baseUrlAtSave: where.baseUrl,
          apiKey,
          ...extra,
        })
      ).kind;
    const key = async (where = TEAM): Promise<string> => {
      const leased = await t.custody.lease(where);
      return leased.kind === 'available' ? leased.value : leased.kind;
    };
    const probed = async (where = TEAM): Promise<string> => {
      const found = await t.custody.probeKey(where);
      return found.kind === 'key' ? found.apiKey : found.kind;
    };
    const leasedAs = async (
      where = TEAM,
    ): Promise<ModelGatewayRejectionIdentity> => {
      const leased = await t.custody.lease(where);
      if (leased.kind !== 'available') throw new Error(leased.kind);
      return leased.rejection;
    };
    const reject = async (
      rejection: ModelGatewayRejectionIdentity,
      status = 401,
    ): Promise<string> => (await t.custody.reject({ rejection, status })).kind;
    const clear = async (where = TEAM): Promise<string> =>
      (await t.custody.clear(where)).kind;
    const authorized = async (
      where = TEAM,
    ): Promise<
      Extract<
        Awaited<ReturnType<ModelGatewayCustody['authorize']>>,
        { kind: 'authorized' }
      >
    > => {
      const grant = await t.custody.authorize(where);
      if (grant.kind !== 'authorized') throw new Error(grant.kind);
      return grant;
    };
    const configure = async (
      baseUrl = DEVICE_URL,
      patch: object = {},
    ): Promise<string> => {
      const read = await t.custody.readDevice();
      if (read.kind !== 'ok') throw new Error(read.kind);
      const updated = await t.custody.updateDevice({
        expectedOrganizationId: DEVICE_ORGANIZATION_ID,
        expectedRevision: read.revision,
        baseUrl,
        ...patch,
      });
      if (updated.kind !== 'ok') throw new Error(updated.kind);
      return updated.gateway.revision;
    };
    const adopt = async (
      deviceRevision: string,
      input: Partial<Parameters<ModelGatewayCustody['adoptDevice']>[0]> = {},
    ): Promise<string | readonly [string, boolean]> => {
      const result = await t.custody.adoptDevice({
        ...PERSONAL,
        accountId: ACCOUNT_ID,
        deviceRevision,
        ...input,
      });
      return result.kind === 'ok'
        ? [result.key, result.deviceCleared]
        : result.kind;
    };
    const signedOut = (): void => {
      t.cloud.record = null;
    };
    const signedIn = (options: Parameters<typeof entry>[0] = {}): void => {
      t.cloud.record = entry(options);
    };
    const records = async (): Promise<ModelGatewayDocument['records']> =>
      (await t.accountDocument())?.records ?? {};
    const keys = async (): Promise<string[]> =>
      Object.values(await records())
        .map((record) => record.apiKey)
        .sort();
    const slots = async (): Promise<Record<string, string | undefined>> =>
      Object.fromEntries(
        Object.entries(await records()).map(([slot, record]) => [
          slot,
          record.gatewayId,
        ]),
      );
    const deviceKeys = async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        Object.entries(
          parseLocalModelGatewayDocument(
            JSON.stringify(await t.deviceDocument()),
          )?.credentials ?? {},
        ).map(([url, record]) => [url, record.apiKey]),
      );
    const stored = async (): Promise<unknown> => [
      await t.accountDocument(),
      await t.deviceDocument(),
    ];
    const run = async (name: Operation, extra: Extra = {}): Promise<string> => {
      const { custody } = t;
      const who = { ...TEAM_2, accountId: ACCOUNT_ID, ...extra };
      const revision = { ...who, revision: 'r', expectedRevision: 'r' };
      const calls: Record<Operation, () => Promise<{ kind: string }>> = {
        authorize: () =>
          custody.authorize({ ...TEAM, forSave: true, ...extra }),
        status: () => custody.status({ ...TEAM, ...extra }),
        lease: () => custody.lease({ ...TEAM, ...extra }),
        probeKey: () => custody.probeKey({ ...TEAM, ...extra }),
        save: () =>
          custody.save({
            ...TEAM,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_never_stored',
            ...extra,
          }),
        clear: () => custody.clear({ ...TEAM, ...extra }),
        claimLegacy: () => custody.claimLegacy(extra),
        adoptDevice: () =>
          custody.adoptDevice({ ...who, ...PERSONAL, deviceRevision: 'r' }),
        clearForEndpoint: () =>
          custody.clearForEndpoint({ ...who, baseUrlFingerprint: 'other' }),
        clearForRemovedGateway: () =>
          custody.clearForRemovedGateway({ ...who, gatewayId: LITELLM_2_ID }),
        reject: () =>
          custody.reject({
            rejection: {
              ...who,
              gatewayId: LITELLM_ID,
              endpoint: GATEWAY_URL,
              credentialVersion: EARLIER,
            },
            status: 401,
            ...extra,
          }),
        updateDevice: () => custody.updateDevice({}, extra),
        clearDevice: () => custody.clearDevice(revision),
        recordConflictNotice: () => custody.recordConflictNotice(revision),
        recordKeptAccountChoice: () =>
          custody.recordKeptAccountChoice(revision),
        readDevice: () => custody.readDevice(),
        readKeptAccountChoice: () => custody.readKeptAccountChoice(who),
        listGatewayIds: () => custody.listGatewayIds(who),
      };
      return (await calls[name]()).kind;
    };
    const answers = async (
      names: readonly Operation[],
      extra?: Extra,
    ): Promise<Record<string, string>> => {
      const found: Record<string, string> = {};
      for (const name of names) found[name] = await run(name, extra);
      return found;
    };
    const all = (
      names: readonly Operation[],
      answer: string,
    ): Record<string, string> =>
      Object.fromEntries(names.map((name) => [name, answer]));

    it('keeps account keys and the device key apart, and uses the device key only while no account has a Personal organization', async () => {
      expect(await save('gw_account')).toBe('saved');
      expect(await save('dev_refused', DEVICE)).toBe('outsideAccountPolicy');
      signedOut();
      const revision = await configure();
      expect(await save('dev_key', DEVICE)).toBe('saved');
      const choice = { accountId: ACCOUNT_ID, revision };
      for (const recorded of [true, false])
        expect(await t.custody.recordConflictNotice(choice)).toEqual({
          kind: 'ok',
          recorded,
        });
      await t.custody.recordKeptAccountChoice(choice);
      for (const [record, held] of [
        [entry(), 'missing'],
        [OTHER, 'missing'],
        [entry({ personal: false }), 'dev_key'],
        [null, 'dev_key'],
      ] as const) {
        t.cloud.record = record;
        expect(await key(DEVICE)).toBe(held);
        expect(await t.custody.status(DEVICE)).toMatchObject({
          hasKey: held === 'dev_key',
        });
      }
      expect(await t.custody.readKeptAccountChoice(choice)).toEqual({
        kind: 'ok',
        revision,
      });
      expect(await t.custody.readDevice(choice)).toMatchObject({
        organizationId: DEVICE_ORGANIZATION_ID,
        gateway: { baseUrl: DEVICE_URL },
        keptAccountRevision: revision,
      });
      expect(await keys()).toEqual(['gw_account']);
      expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_key' });
      expect(await clear(DEVICE)).toBe('cleared');
      expect(await clear(DEVICE)).toBe('nothing-to-clear');
      expect(await deviceKeys()).toEqual({});
      expect(await keys()).toEqual(['gw_account']);
      for (const expectedRevision of ['older', revision])
        expect(await t.custody.clearDevice({ expectedRevision })).toEqual({
          kind: 'ok',
          cleared: expectedRevision === revision,
        });
      expect(await t.custody.readDevice()).toMatchObject({ gateway: null });
    });

    it('answers nothing for an account the daemon is no longer signed into', async () => {
      await save('gw_kept');
      const before = await stored();
      for (const [record, expectedAccountId] of [
        [entry(), OTHER_ACCOUNT_ID],
        [entry(), null],
        [null, ACCOUNT_ID],
      ] as const) {
        t.cloud.record = record;
        expect(await answers(FOR_ACCOUNT, { expectedAccountId })).toEqual(
          all(FOR_ACCOUNT, 'accountChanged'),
        );
      }
      expect(await stored()).toEqual(before);
    });

    it('saves a checked key only to the gateway it was checked for', async () => {
      signedIn({ policies: [A, B] });
      const grant = await authorized(TEAM_DEFAULT);
      expect(grant).toMatchObject({ gatewayId: LITELLM_ID, slotKey: SLOT });
      for (const record of [entry({ policies: [B, A] }), OTHER, null]) {
        t.cloud.record = record;
        expect(
          await save('gw_checked', TEAM_DEFAULT, { authorized: grant }),
        ).toBe('accountChanged');
      }
      expect(await t.accountDocument()).toBeNull();
      signedIn({ policies: [B, A] });
      expect(await save('gw_unchecked', TEAM_DEFAULT)).toBe('saved');
      expect(await slots()).toEqual({ [SLOT]: LITELLM_2_ID });
      for (const refused of [at(TEAM, MOVED_URL), UNNAMED]) {
        expect(await t.custody.authorize(refused)).toEqual({
          kind: 'outsideAccountPolicy',
        });
        expect(await save('gw_elsewhere', refused)).toBe(
          'outsideAccountPolicy',
        );
      }
      signedOut();
      await configure();
      const device = await authorized(DEVICE);
      await save('dev_saved_since', DEVICE);
      expect(await save('dev_checked', DEVICE, { authorized: device })).toBe(
        'accountChanged',
      );
      signedIn();
      expect(await save('dev_checked', DEVICE, { authorized: device })).toBe(
        'accountChanged',
      );
      expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_saved_since' });
    });

    it('marks only the exact key a gateway refused with a 401, never one saved since', async () => {
      await save('gw_first', TEAM, { validated: true });
      const first = await leasedAs();
      expect(first).toEqual({
        accountId: ACCOUNT_ID,
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
        endpoint: GATEWAY_URL,
        credentialVersion: new Date(t.clock.now).toISOString(),
      });
      await save('gw_second', TEAM, { validated: true });
      const second = await leasedAs();
      expect(await reject(second, 403)).toBe('ignored');
      for (const stale of [
        first,
        { ...second, gatewayId: LITELLM_2_ID },
        { ...second, endpoint: MOVED_URL },
        { ...second, accountId: OTHER_ACCOUNT_ID },
        { ...second, organizationId: PERSONAL_ORGANIZATION_ID },
      ])
        expect(await reject(stale)).toBe('stale');
      expect(await key()).toBe('gw_second');
      expect(await reject(second)).toBe('recorded');
      expect(await key()).toBe('missing');
      expect(await t.custody.status(TEAM)).toMatchObject({
        hasKey: true,
        validated: false,
        lastError: 'Gateway returned HTTP 401.',
      });

      const replacedAfter = async (
        where: Where,
        clearing: () => Promise<unknown>,
      ): Promise<void> => {
        await save('before', where);
        const before = await leasedAs(where);
        await clearing();
        expect(await key(where)).toBe('missing');
        if (where === TEAM)
          expect(await t.accountDocument()).toEqual({
            version: 2,
            records: {},
            lastCredentialVersion: before.credentialVersion,
          });
        await save('before', where);
        expect(
          Date.parse((await leasedAs(where)).credentialVersion),
        ).toBeGreaterThan(Date.parse(before.credentialVersion));
        expect(await reject(before)).toBe('stale');
        expect(await key(where)).toBe('before');
        await save('after', where);
        expect(await reject(before)).toBe('stale');
        expect(await key(where)).toBe('after');
      };
      await replacedAfter(TEAM, () => clear());
      await replacedAfter(TEAM, () => save(''));
      signedOut();
      const expectedRevision = await configure();
      await replacedAfter(DEVICE, () => clear(DEVICE));
      await replacedAfter(DEVICE, async () => {
        await t.custody.clearDevice({ expectedRevision });
        await configure();
      });
      expect(
        await reject({
          ...(await leasedAs(DEVICE)),
          organizationId: UNKNOWN_ID,
        }),
      ).toBe('stale');
      expect(await reject(await leasedAs(DEVICE))).toBe('recorded');
      expect(await key(DEVICE)).toBe('missing');
    });

    it.each([
      ["the account's default gateway", undefined, LITELLM_ID],
      ['the gateway the caller names', LITELLM_2_ID, LITELLM_2_ID],
    ])(
      "files keys from before gateways had ids under %s, only for the account's organizations, and a late 401 still finds them",
      async (_case, gatewayId, named) => {
        const foreign = modelGatewayCredentialKey(ACCOUNT_ID, UNKNOWN_ID);
        await seed(
          t,
          'model-gateway',
          accountFile({
            [SLOT]: teamRecord('gw_old'),
            [foreign]: teamRecord('gw_foreign', { organizationId: UNKNOWN_ID }),
          }),
        );
        const leased = await leasedAs(TEAM_DEFAULT);
        expect(leased.gatewayId).toBeNull();
        const claim = {
          ...(gatewayId && {
            defaults: [ORGANIZATION_ID, UNKNOWN_ID].map((organizationId) => ({
              organizationId,
              gatewayId,
              baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
            })),
          }),
        };
        for (const changed of [true, false])
          expect(await t.custody.claimLegacy(claim)).toEqual({
            kind: 'ok',
            changed,
          });
        expect(await slots()).toEqual({ [SLOT]: named, [foreign]: undefined });
        for (const stale of [
          { ...leased, gatewayId: UNKNOWN_ID },
          { ...leased, credentialVersion: '2026-12-18T00:00:00.001Z' },
        ])
          expect(await reject(stale)).toBe('stale');
        expect(await reject(leased)).toBe('recorded');
        expect((await records())[SLOT]).toHaveProperty('lastError');
        expect((await records())[foreign]).not.toHaveProperty('lastError');
      },
    );

    it('cancels every queued or partially read mutation before dispatch', async (): Promise<void> => {
      const c = t.custody;
      let id = 0;
      const check = async (
        write: (f: ModelGatewayMutationFence) => Promise<unknown>,
        expected: object,
      ): Promise<void> => {
        const reached = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        let blocked = false;
        t.during['device write'] = (): Promise<void> => {
          blocked = true;
          reached.resolve();
          return held.promise;
        };
        const blocker = c.recordConflictNotice({
          accountId: 'blocker',
          revision: String(++id),
        });
        const markDispatched = jest.fn();
        const queued = new AbortController();
        const before = async (): Promise<unknown> => [
          await stored(),
          [...t.changes],
        ];
        let state: unknown;
        let pending: Promise<unknown>;
        const changes = [...t.changes, { family: 'local-model-gateway' }];
        try {
          await Promise.race([reached.promise, blocker]);
          expect(blocked).toBe(true);
          state = await stored();
          pending = write({ signal: queued.signal, markDispatched });
          queued.abort();
        } finally {
          held.resolve();
          await expect(blocker).resolves.toEqual({
            kind: 'ok',
            recorded: true,
          });
        }
        await expect(pending).resolves.toEqual({ kind: 'cancelled' });
        expect(await before()).toEqual([state, changes]);
        const reading = new AbortController();
        const abort = (): void => reading.abort();
        t.during['account read'] = t.during['device read'] = abort;
        expect(await write({ signal: reading.signal, markDispatched })).toEqual(
          { kind: 'cancelled' },
        );
        expect(reading.signal.aborted).toBe(true);
        delete t.during['account read'];
        delete t.during['device read'];
        expect(await before()).toEqual([state, changes]);
        expect(markDispatched).not.toHaveBeenCalled();
        expect(await write({ markDispatched })).toMatchObject(expected);
        expect(markDispatched).toHaveBeenCalledTimes(1);
        expect(await stored()).not.toEqual(state);
      };
      const apiKey = 'gw_next';
      const owner = { accountId: ACCOUNT_ID, organizationId: ORGANIZATION_ID };
      const keyWrites = async (where: Where): Promise<void> => {
        await check(
          (f): Promise<unknown> =>
            c.save({ ...where, apiKey, baseUrlAtSave: where.baseUrl, ...f }),
          { kind: 'saved' },
        );
        const rejection = await leasedAs(where);
        await check(
          (f): Promise<unknown> => c.reject({ rejection, status: 401, ...f }),
          { kind: 'recorded' },
        );
        await check((f): Promise<unknown> => c.clear({ ...where, ...f }), {
          kind: 'cleared',
        });
      };
      expect(
        await seed(
          t,
          'model-gateway',
          accountFile({ [SLOT]: teamRecord('gw_old', { validated: true }) }),
        ),
      ).toEqual({ kind: 'committed' });
      await check((f): Promise<unknown> => c.claimLegacy(f), {
        kind: 'ok',
        changed: true,
      });
      await keyWrites(TEAM);
      await save(apiKey);
      signedIn({ policies: [A_MOVED], fingerprints: true });
      await check(
        (f): Promise<unknown> =>
          c.clearForEndpoint({
            ...owner,
            gatewayId: LITELLM_ID,
            baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
            ...f,
          }),
        { kind: 'ok', deleted: true },
      );
      signedIn({ policies: [A, B] });
      await save(apiKey, TEAM_2);
      signedIn();
      await check(
        (f): Promise<unknown> =>
          c.clearForRemovedGateway({ ...owner, gatewayId: LITELLM_2_ID, ...f }),
        { kind: 'ok', deleted: true },
      );
      signedOut();
      await check(
        (f): Promise<unknown> =>
          c.updateDevice(
            {
              expectedOrganizationId: DEVICE_ORGANIZATION_ID,
              baseUrl: DEVICE_URL,
              expectedRevision: 'absent',
            },
            f,
          ),
        { kind: 'ok' },
      );
      await keyWrites(DEVICE);
      const device = await c.readDevice();
      if (device.kind !== 'ok') throw new Error(device.kind);
      const notice = { accountId: ACCOUNT_ID, revision: device.revision };
      await check(
        (f): Promise<unknown> => c.recordConflictNotice({ ...notice, ...f }),
        { kind: 'ok', recorded: true },
      );
      await check(
        (f): Promise<unknown> => c.recordKeptAccountChoice({ ...notice, ...f }),
        { kind: 'ok' },
      );
      await save(apiKey, DEVICE);
      signedIn();
      await check(
        (f): Promise<unknown> =>
          c.adoptDevice({
            ...PERSONAL,
            accountId: ACCOUNT_ID,
            deviceRevision: device.revision,
            ...f,
          }),
        { kind: 'ok', key: 'adopted', deviceCleared: true },
      );
      signedOut();
      const expectedRevision = await configure();
      await check(
        (f): Promise<unknown> => c.clearDevice({ expectedRevision, ...f }),
        { kind: 'ok', cleared: true },
      );
    }, 120_000);

    it('cancels a write until it is sent, then reports what was stored or that it is unknown', async () => {
      const aborted = AbortSignal.abort();
      expect(await answers(WRITES, { signal: aborted })).toEqual(
        all(WRITES, 'cancelled'),
      );
      const marks: string[] = [];
      const late = new AbortController();
      t.during['account read'] = (): void => late.abort();
      expect(
        await save('gw_cancelled', TEAM, {
          signal: late.signal,
          markDispatched: () => marks.push('cancelled'),
        }),
      ).toBe('cancelled');
      expect(marks).toEqual([]);
      expect(await stored()).toEqual([null, null]);
      const sent = new AbortController();
      expect(
        await save('gw_sent', TEAM, {
          signal: sent.signal,
          markDispatched: () => sent.abort(),
        }),
      ).toBe('saved');
      expect(await key()).toBe('gw_sent');
      t.changes.length = 0;
      fault = 'after commit';
      expect(await save('gw_uncertain')).toBe('outcomeUnknown');
      expect(t.changes).toEqual([{ family: 'model-gateway' }]);
      expect(await key()).toBe('storageUnavailable');
    });

    it('keeps two gateways at one URL apart through saves, a 401, a new default and a removal', async () => {
      signedIn({ policies: [A, B] });
      await save('gw_a');
      await save('gw_b', TEAM_2);
      expect(await slots()).toEqual({
        [SLOT]: LITELLM_ID,
        [slotOf(LITELLM_2_ID)]: LITELLM_2_ID,
      });
      expect([await key(), await key(TEAM_2)]).toEqual(['gw_a', 'gw_b']);
      expect(await reject(await leasedAs(TEAM_2))).toBe('recorded');
      expect([await key(), await key(TEAM_2)]).toEqual(['gw_a', 'missing']);
      expect(await clear(TEAM_2)).toBe('cleared');
      expect(await keys()).toEqual(['gw_a']);
      await save('gw_b', TEAM_2);
      signedIn({ policies: [B, A] });
      await save('gw_b2', TEAM_2);
      expect(await slots()).toEqual({
        [SLOT]: LITELLM_2_ID,
        [slotOf(LITELLM_ID)]: LITELLM_ID,
      });
      expect([await key(), await key(TEAM_DEFAULT)]).toEqual(['gw_a', 'gw_b2']);
      const removed = { ...TEAM, accountId: ACCOUNT_ID, gatewayId: LITELLM_ID };
      const listed = await t.custody.listGatewayIds(removed);
      expect(listed.kind === 'ok' && [...listed.gatewayIds].sort()).toEqual([
        LITELLM_ID,
        LITELLM_2_ID,
      ]);
      for (const deleted of [false, true]) {
        expect(await t.custody.clearForRemovedGateway(removed)).toEqual({
          kind: 'ok',
          deleted,
        });
        signedIn({ policies: [B] });
      }
      expect(await keys()).toEqual(['gw_b2']);
    });

    it('treats a gateway id in any letter case as the same gateway', async () => {
      const lower = 'abcdef01-2345-4abc-8def-0123456789ab';
      const mixed = {
        ...TEAM,
        gatewayId: 'ABCDEF01-2345-4abc-8DEF-0123456789Ab',
      };
      signedIn({ policies: [A, { ...A, gatewayId: lower }] });
      const grant = await authorized(mixed);
      expect(await save('gw_mixed', mixed, { authorized: grant })).toBe(
        'saved',
      );
      expect(await slots()).toEqual({ [slotOf(lower)]: lower });
      expect(await t.custody.status(mixed)).toMatchObject({ hasKey: true });
      expect([
        await key({ ...TEAM, gatewayId: lower }),
        await key(mixed),
        await probed(mixed),
      ]).toEqual(['gw_mixed', 'gw_mixed', 'gw_mixed']);
      const rejection = { ...(await leasedAs(mixed)), ...mixed };
      expect(await reject(rejection)).toBe('recorded');
      expect(await clear(mixed)).toBe('cleared');
      expect(await keys()).toEqual([]);
    });

    it.each([
      ['an account', TEAM, GATEWAY_URL],
      ['the device', DEVICE, DEVICE_URL],
    ])(
      'sends %s key to its own endpoint however the URL is written, and to no other path',
      async (_case, where, origin) => {
        const base = `${origin}/prefix`;
        const spellings = [base, `${base}/`, `${base}/v1`, `${base}/v1/v1/v1/`];
        signedIn({ role: 'ADMIN', policies: [{ ...A, baseUrl: base }] });
        if (where === DEVICE) {
          signedOut();
          const revision = await configure(`${base}/v1/v1`);
          for (const spelling of spellings)
            expect(await configure(spelling)).toBe(revision);
          expect(await t.custody.readDevice()).toMatchObject({
            gateway: { baseUrl: base },
          });
        }
        expect(await save('spelled', at(where, `${base}/v1/v1`))).toBe('saved');
        for (const baseUrl of spellings) {
          const spelled = at(where, baseUrl);
          expect([await key(spelled), await probed(spelled)]).toEqual([
            'spelled',
            'spelled',
          ]);
          expect(await t.custody.status(spelled)).toMatchObject({
            hasKey: true,
            baseUrlAtSave: base,
            keyForOtherUrl: false,
          });
          expect(await authorized(spelled)).toMatchObject({ baseUrl: base });
        }
        for (const baseUrl of [origin, `${base}/v2`]) {
          const elsewhere = at(where, baseUrl);
          expect([await key(elsewhere), await probed(elsewhere)]).toEqual([
            'missing',
            'noKey',
          ]);
          expect(await t.custody.status(elsewhere)).toMatchObject({
            hasKey: false,
            keyForOtherUrl: true,
          });
        }
        const invalid = [
          'not a url',
          `${origin}/${'é'.repeat(400)}/v1/v1`,
          'http://gateway.example.test',
        ];
        for (const baseUrl of invalid) {
          expect(await save('invalid', at(where, baseUrl))).toBe(
            'invalidEndpoint',
          );
          expect(await key(at(where, baseUrl))).toBe('missing');
          expect(await t.custody.status(at(where, baseUrl))).toEqual({
            kind: 'invalidEndpoint',
          });
        }
        expect(await reject(await leasedAs(at(where, `${base}/v1`)))).toBe(
          'recorded',
        );
        for (const baseUrl of spellings)
          expect(await key(at(where, baseUrl))).toBe('missing');
      },
    );

    it('adopts an older device key only at its indexed URL', async (): Promise<void> => {
      signedOut();
      const record = {
        apiKey: 'dev_elsewhere',
        baseUrlAtSave: MOVED_URL,
        updatedAt: EARLIER,
      };
      expect(
        await seed(
          t,
          'local-model-gateway',
          deviceFile({ [DEVICE_URL]: record }),
        ),
      ).toEqual({ kind: 'committed' });
      signedIn();
      const read = await t.custody.readDevice();
      if (read.kind !== 'ok') throw new Error(read.kind);
      expect(await adopt(read.revision)).toEqual(['adopted', true]);
      expect(await key(PERSONAL)).toBe(record.apiKey);
      expect(await key(at(PERSONAL, MOVED_URL))).toBe('missing');
    });

    it('never uses a device key at a URL other than the one it was saved for', async () => {
      signedOut();
      const elsewhere = {
        apiKey: 'dev_elsewhere',
        baseUrlAtSave: MOVED_URL,
        updatedAt: EARLIER,
      };
      await seed(
        t,
        'local-model-gateway',
        deviceFile({ [DEVICE_URL]: elsewhere }),
      );
      for (const where of [DEVICE, at(DEVICE, MOVED_URL)])
        expect([await key(where), await probed(where)]).toEqual([
          'missing',
          'noKey',
        ]);
      expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_elsewhere' });
      await save('dev_here', DEVICE);
      expect([await key(DEVICE), await probed(DEVICE)]).toEqual([
        'dev_here',
        'dev_here',
      ]);
      expect(await t.custody.probeKey({ ...DEVICE, apiKey: '' })).toMatchObject(
        { kind: 'key', apiKey: '' },
      );
      signedIn({ role: 'ADMIN' });
      await save('gw_saved');
      expect(await t.custody.probeKey({ ...TEAM, apiKey: '' })).toMatchObject({
        kind: 'key',
        apiKey: '',
      });
    });

    it('holds a key for a new URL until the gateway moves there, then drops the old one', async () => {
      const moved = at(TEAM, MOVED_URL);
      signedIn({ role: 'ADMIN' });
      await save('gw_old');
      t.clock.now += 1000;
      await save('gw_new', moved);
      expect(await t.custody.status(moved)).toMatchObject({
        hasKey: true,
        baseUrlAtSave: MOVED_URL,
      });
      const old = {
        accountId: ACCOUNT_ID,
        organizationId: ORGANIZATION_ID,
        baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
      };
      for (const [options, routed, staged, deleted] of [
        [{ role: 'ADMIN', fingerprints: true }, 'gw_old', 'missing', false],
        [{ role: 'ADMIN', policies: [] }, 'gw_old', 'missing', false],
        [{ role: 'MEMBER', policies: [] }, 'missing', 'missing', false],
        [{ policies: [A_MOVED] }, 'missing', 'gw_new', false],
        [
          { policies: [A_MOVED], fingerprints: true },
          'missing',
          'gw_new',
          true,
        ],
      ] as const) {
        signedIn(options);
        expect([await key(), await key(moved)]).toEqual([routed, staged]);
        expect(await t.custody.clearForEndpoint(old)).toEqual({
          kind: 'ok',
          deleted,
        });
      }
      expect(await keys()).toEqual(['gw_new']);
      expect(await slots()).toEqual({ [SLOT]: LITELLM_ID });
    });

    it("clears a moved gateway's old key and leaves the other gateway's", async () => {
      signedIn({ policies: [B, A] });
      await save('gw_a');
      await save('gw_b', TEAM_2);
      signedIn({ policies: [B, A_MOVED], fingerprints: true });
      const old = {
        ...TEAM,
        accountId: ACCOUNT_ID,
        baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
      };
      for (const [gatewayId, deleted] of [
        [LITELLM_2_ID, false],
        [LITELLM_ID, true],
      ] as const)
        expect(await t.custody.clearForEndpoint({ ...old, gatewayId })).toEqual(
          { kind: 'ok', deleted },
        );
      expect(await keys()).toEqual(['gw_b']);
    });

    it('imports the key files of older versions once: whole files only, never over a newer copy or after a clear', async () => {
      for (const [row, fileName] of [
        [MODEL_GATEWAY_FAMILY_ROW, 'model-gateway-credentials.json'],
        [LOCAL_MODEL_GATEWAY_FAMILY_ROW, 'local-model-gateway.json'],
      ] as const) {
        expect(row).toMatchObject({
          state: 'active',
          custody: 'owned',
          legacy: { fileName },
        });
        expect(row.maxBytes).toBeLessThanOrEqual(900_000);
        expect(DAEMON_VAULT_FAMILY_ROWS).toContain(row);

        expect(vaultFamilyJournalSlot(row)).toBe(row.family);
        expect(servedVaultFamilySeed(row)).toBe('create-only');
        expect(row).not.toHaveProperty('unfencedSet');
        expect(vaultFamilySeedServed(row)).toBe(true);
        expect(vaultFamilyExecutionReadServed(row)).toBe(true);
        const reserved = { ...row, state: 'reserved' as const };
        expect(vaultFamilySeedServed(reserved)).toBe(false);
        expect(vaultFamilyExecutionReadServed(reserved)).toBe(false);
      }
      const denied = { kind: 'blocked', reason: 'denied' };
      const families = t.custody.seedFamilies();
      expect(families).toHaveLength(2);
      for (const { authority } of families) {
        expect(await authority.resolve(MODEL_GATEWAY_CUSTODY_PURPOSE)).toEqual(
          denied,
        );
        expect(await authority.clear()).toEqual(denied);
      }
      for (const [family, text] of [
        ['model-gateway', accountFile({}, 1)],
        ['model-gateway', accountFile({}, 3)],
        ['model-gateway', accountFile({ x: { accountId: ACCOUNT_ID } })],
        ['local-model-gateway', '{"version":1,"organizationId":"x"}'],
      ] as const)
        expect(await seed(t, family, text)).toEqual(denied);
      expect(await stored()).toEqual([null, null]);
      expect(t.changes).toEqual([]);

      const file = accountFile({
        [SLOT]: teamRecord('gw_seeded', { gatewayId: LITELLM_ID }),
      });
      const seeding = seed(t, 'model-gateway', file);
      t.legacy.account = 'cipher:changed since it was read';
      const stale = { kind: 'absent', reason: 'stale' };
      expect(await seeding).toEqual(stale);
      expect(await seed(t, 'model-gateway', file)).toEqual({
        kind: 'committed',
      });
      expect(t.changes).toEqual([{ family: 'model-gateway' }]);
      expect(await key()).toBe('gw_seeded');
      const kept = { kind: 'unchanged' };
      expect(await seed(t, 'model-gateway', accountFile({}))).toEqual(kept);
      expect(await clear()).toBe('cleared');
      expect(await seed(t, 'model-gateway', file)).toEqual(kept);
      expect(await keys()).toEqual([]);

      const direct = {
        source: identity,
        legacyGeneration: sha256('no such file'),
        material: Buffer.from(accountFile({})),
      };
      await save('gw_saved');
      for (const raw of [t.raw.account, t.raw.device])
        expect(await raw.set(direct)).toEqual(stale);
      expect(await key()).toBe('gw_saved');
      await t.raw.account.clear();
      expect(await save('gw_after_reset')).toBe('saved');
      expect(await seed(t, 'model-gateway', file)).toEqual(kept);
      await t.raw.device.clear();
      expect(await seed(t, 'local-model-gateway', deviceFile({}))).toEqual(
        stale,
      );
      expect(await keys()).toEqual(['gw_after_reset']);
    });

    it('keeps the newest device key when an older file lists one endpoint several ways', async () => {
      const held = (apiKey: string, day: number): object => ({
        apiKey,
        baseUrlAtSave: `${DEVICE_URL}/v1/v1`,
        updatedAt: `2026-12-${day}T00:00:00.000Z`,
      });
      signedOut();
      await seed(
        t,
        'local-model-gateway',
        deviceFile(
          {
            [DEVICE_URL]: held('dev_older', 17),
            [`${DEVICE_URL}/v1/v1/`]: held('dev_newest', 19),
            [`${DEVICE_URL}/v1/v1/v1`]: held('dev_old', 18),
          },
          `${DEVICE_URL}/v1/v1`,
        ),
      );
      expect(await t.deviceDocument()).toMatchObject({
        config: { baseUrl: DEVICE_URL },
      });
      expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_newest' });
      expect([await key(DEVICE), await probed(DEVICE)]).toEqual([
        'dev_newest',
        'dev_newest',
      ]);
    });

    it.each(['model-gateway', 'local-model-gateway'] as const)(
      'announces an import of %s it cannot confirm',
      async (family) => {
        fault = 'after commit';
        const text =
          family === 'model-gateway' ? accountFile({}) : deviceFile({});
        expect(await seed(t, family, text)).toEqual({
          kind: 'blocked',
          reason: 'unconfirmed',
        });
        expect(t.changes).toEqual([{ family }]);
      },
    );

    it('loses no key when an import and a save happen at once', async () => {
      const other = modelGatewayCredentialKey(
        OTHER_ACCOUNT_ID,
        ORGANIZATION_ID,
      );
      const file = accountFile({
        [other]: teamRecord('gw_imported', { accountId: OTHER_ACCOUNT_ID }),
      });
      let saving: Promise<string> | undefined;
      t.during['account import'] = (): Promise<void> => {
        saving = save('gw_saved');
        return pause(20);
      };
      expect(await seed(t, 'model-gateway', file)).toEqual({
        kind: 'committed',
      });
      expect(await saving).toBe('saved');
      expect(await keys()).toEqual(['gw_imported', 'gw_saved']);

      t.dispose();
      t = await subject();
      let seeding: ReturnType<typeof seed> | undefined;
      t.during['account read'] = (): Promise<void> => {
        seeding = seed(t, 'model-gateway', file);
        return pause(20);
      };
      expect(await save('gw_saved')).toBe('saved');
      expect(await seeding).toEqual({ kind: 'unchanged' });
      expect(await keys()).toEqual(['gw_saved']);
    });

    it('keeps a key cleared that is cleared during its import', async () => {
      let clearing: Promise<string> | undefined;
      t.during['account import'] = (): Promise<void> => {
        clearing = clear();
        return pause(20);
      };
      const file = accountFile({
        [SLOT]: teamRecord('gw_imported', { gatewayId: LITELLM_ID }),
      });
      expect(await seed(t, 'model-gateway', file)).toEqual({
        kind: 'committed',
      });
      expect(await clearing).toBe('cleared');
      expect(await seed(t, 'model-gateway', file)).toEqual({
        kind: 'unchanged',
      });
      expect(await keys()).toEqual([]);
    });

    it('answers for the account signed in after the vault is read, never the one before', async () => {
      const base = entry({ policies: [A, B] });
      t.cloud.record = base;
      await save('gw_a');
      await save('gw_b', TEAM_2);
      const grant = await authorized();
      signedOut();
      const revision = await configure();
      await save('dev_key', DEVICE);
      const moved = entry({ policies: [A_MOVED, B] });
      const before = await stored();
      const saveChecked = (): Promise<string> =>
        save('gw_checked', TEAM, { authorized: grant });
      const candidate = async (): Promise<string> =>
        (await t.custody.probeKey({ ...DEVICE, apiKey: 'dev_candidate' })).kind;
      const cases: readonly (readonly [
        Point,
        CloudAccountRecord | null,
        CloudAccountRecord | null,
        () => Promise<unknown>,
        unknown,
      ])[] = [
        ['account read', base, null, key, 'missing'],
        [
          'account read',
          entry({ policies: [A_MOVED, B], fingerprints: true }),
          entry({ policies: [A, B], fingerprints: true }),
          (): Promise<unknown> =>
            t.custody.clearForEndpoint({
              accountId: ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              gatewayId: LITELLM_ID,
              baseUrlFingerprint: gatewayUrlFingerprint(GATEWAY_URL) ?? '',
            }),
          { kind: 'ok', deleted: false },
        ],
        [
          'account read',
          entry({ policies: [A] }),
          base,
          (): Promise<unknown> =>
            t.custody.clearForRemovedGateway({
              accountId: ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              gatewayId: LITELLM_2_ID,
            }),
          { kind: 'ok', deleted: false },
        ],
        ['account read', base, OTHER, key, 'missing'],
        ['account read', base, moved, key, 'missing'],
        [
          'account read',
          base,
          entry({ policies: [B, A] }),
          () => key(TEAM_DEFAULT),
          'gw_b',
        ],
        ['account read', base, null, probed, 'outsideAccountPolicy'],
        ['account read', base, OTHER, probed, 'noKey'],
        ['account read', base, null, saveChecked, 'accountChanged'],
        ['account read', base, OTHER, saveChecked, 'accountChanged'],
        ['account read', base, null, clear, 'unauthorized'],
        ['account read', base, OTHER, clear, 'nothing-to-clear'],
        ...([null, OTHER] as const).map(
          (after) =>
            [
              'account read',
              base,
              after,
              () => adopt(revision),
              ['unauthorized', false],
            ] as const,
        ),
        ['device read', null, base, () => key(DEVICE), 'missing'],
        ['device read', null, base, candidate, 'outsideAccountPolicy'],
        [
          'device read',
          null,
          base,
          () => probed(DEVICE),
          'outsideAccountPolicy',
        ],
        [
          'device read',
          null,
          base,
          () => save('dev_late', DEVICE),
          'outsideAccountPolicy',
        ],
      ];
      for (const [point, from, to, call, expected] of cases) {
        t.cloud.record = from;
        t.during[point] = (): void => {
          t.cloud.record = to;
        };
        expect(await call()).toEqual(expected);
        expect(t.during).toEqual({});
      }
      expect(await stored()).toEqual(before);
    });

    it("moves the device key only into the signed-in account's own Personal organization", async () => {
      signedOut();
      const revision = await configure();
      await save('dev_key', DEVICE);
      const before = await stored();
      const unauthorized = ['unauthorized', false];
      for (const baseUrl of [DEVICE_URL, MOVED_URL]) {
        for (const record of [null, OTHER, entry({ personal: false })]) {
          t.cloud.record = record;
          expect(await adopt(revision, { baseUrl })).toEqual(unauthorized);
        }
        signedIn({ role: 'OWNER' });
        expect(
          await adopt(revision, { baseUrl, organizationId: ORGANIZATION_ID }),
        ).toEqual(unauthorized);
      }
      for (const baseUrl of ['', 'not a url', `${DEVICE_URL}?q=1`, MOVED_URL])
        expect(await adopt(revision, { baseUrl })).toEqual(['no-key', false]);
      expect(await stored()).toEqual(before);
      signedOut();
      await save('dev_staged', at(DEVICE, MOVED_URL));
      signedIn();
      expect(await adopt(revision, { baseUrl: MOVED_URL })).toEqual([
        'adopted',
        false,
      ]);
      expect(await deviceKeys()).toHaveProperty([DEVICE_URL], 'dev_key');
    });

    it('moves the device key when it is the newer one, whatever the clock did, and clears the device only then', async () => {
      const start = t.clock.now;
      const minute = 60_000;
      t.clock.now = start + 60 * minute;
      await save('gw_team');
      t.clock.now = start + minute;
      await save('gw_personal_old', PERSONAL);
      const old = await leasedAs(PERSONAL);
      signedOut();
      t.clock.now = start + 2 * minute;
      let revision = await configure();
      await save('dev_newer', DEVICE);
      signedIn();
      t.clock.now = start - minute;
      expect(await adopt('older')).toEqual(['adopted', false]);
      expect(await key(PERSONAL)).toBe('dev_newer');
      expect(await reject(old)).toBe('stale');
      expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_newer' });
      signedOut();
      await save('dev_replacement', DEVICE);
      signedIn();
      expect(await adopt(revision)).toEqual(['adopted', true]);
      expect(await key(PERSONAL)).toBe('dev_replacement');
      expect(await deviceKeys()).toEqual({});

      signedOut();
      t.clock.now = start + 180 * minute;
      revision = await configure();
      await save('dev_ahead', DEVICE);
      await save('', DEVICE);
      t.clock.now = start + 4 * minute;
      await save('dev_older', DEVICE);
      signedIn();
      t.clock.now = start + 5 * minute;
      await save('gw_personal_new', PERSONAL);
      expect(await adopt(revision)).toEqual(['exists', true]);
      expect(await key(PERSONAL)).toBe('gw_personal_new');
      expect(await deviceKeys()).toEqual({});
      expect(await key()).toBe('gw_team');
      expect(await adopt(revision)).toEqual(['no-key', false]);
    });

    it('keeps a key staged on the device after the one that moved, and drops the rest', async () => {
      signedOut();
      let revision = await configure();
      for (const [apiKey, baseUrl] of [
        ['dev_before', GATEWAY_URL],
        ['dev_moved', DEVICE_URL],
        ['dev_after', MOVED_URL],
      ] as const) {
        await save(apiKey, at(DEVICE, baseUrl));
        t.clock.now += 1000;
      }
      signedIn();
      expect(await adopt(revision)).toEqual(['adopted', true]);
      expect(await key(PERSONAL)).toBe('dev_moved');
      expect(await deviceKeys()).toEqual({ [MOVED_URL]: 'dev_after' });
      expect(await t.custody.readDevice()).toMatchObject({ gateway: null });
      signedOut();
      revision = await configure();
      await save('dev_staged', at(DEVICE, MOVED_URL));
      signedIn();
      expect(await adopt(revision)).toEqual(['no-key', true]);
      expect(await deviceKeys()).toEqual({});
    });

    it('counts an account key stored under a longer URL as the same endpoint when the device key moves', async () => {
      signedIn({ personalGateways: [PERSONAL_A_ID] });
      await seed(
        t,
        'model-gateway',
        accountFile({
          [modelGatewayCredentialKey(ACCOUNT_ID, PERSONAL_ORGANIZATION_ID)]:
            teamRecord('gw_longer', {
              organizationId: PERSONAL_ORGANIZATION_ID,
              baseUrlAtSave: `${DEVICE_URL}/v1`,
              updatedAt: '2026-12-20T00:00:00.000Z',
              gatewayId: PERSONAL_A_ID,
            }),
        }),
      );
      signedOut();
      const revision = await configure();
      await save('dev_key', DEVICE);
      signedIn({ personalGateways: [PERSONAL_A_ID] });
      const baseUrl = `${DEVICE_URL}/v1/v1`;
      expect(await adopt(revision, { baseUrl })).toEqual(['exists', true]);
      expect(await keys()).toEqual(['gw_longer']);
      expect(await key(at(PERSONAL, baseUrl))).toBe('gw_longer');
    });

    it('does not revive a refused key when its move is retried', async () => {
      await seed(
        t,
        'local-model-gateway',
        deviceFile({
          [DEVICE_URL]: {
            apiKey: 'dev_undated',
            baseUrlAtSave: DEVICE_URL,
            updatedAt: 'not-a-time',
          },
        }),
      );
      const read = await t.custody.readDevice();
      if (read.kind !== 'ok') throw new Error(read.kind);
      expect(await adopt('older')).toEqual(['adopted', false]);
      expect(await reject(await leasedAs(PERSONAL))).toBe('recorded');
      expect(await adopt(read.revision)).toEqual(['exists', true]);
      expect(await key(PERSONAL)).toBe('missing');
    });

    it.each([
      ['a sign-out', null],
      ['another account', OTHER],
      [
        'another default gateway',
        entry({ personalGateways: [PERSONAL_B_ID, PERSONAL_A_ID] }),
      ],
      ['a failed write', 'before commit'],
    ] as const)(
      'keeps the device key when %s interrupts its move, and the retry finishes it',
      async (_case, interruption) => {
        const account = entry({
          personalGateways: [PERSONAL_A_ID, PERSONAL_B_ID],
        });
        signedOut();
        const revision = await configure();
        await save('dev_key', DEVICE);
        t.cloud.record = account;
        t.during['account write'] = (): void => {
          if (interruption === 'before commit') fault = interruption;
          else t.cloud.record = interruption;
        };
        expect(await adopt(revision)).toEqual(['adopted', false]);
        expect(await deviceKeys()).toEqual({ [DEVICE_URL]: 'dev_key' });
        t.cloud.record = account;
        expect(await key(PERSONAL)).toBe('dev_key');
        expect(await adopt(revision)).toEqual(['exists', true]);
        expect(await deviceKeys()).toEqual({});
      },
    );

    it('says a move is unknown when clearing the device may have happened', async () => {
      signedOut();
      const revision = await configure();
      await save('dev_key', DEVICE);
      signedIn();
      t.during['account write'] = (): void => {
        fault = 'after commit';
      };
      expect(await adopt(revision)).toBe('outcomeUnknown');
    });

    it('never reads as empty while an older key file is waiting to be imported or cannot be read', async () => {
      for (const [file, answer] of [
        [new Error('EACCES: permission denied'), 'storageUnavailable'],
        ['cipher:older file', 'notSeeded'],
      ] as const) {
        t.legacy.account = file;
        t.legacy.device = file;
        expect(await answers(EVERY)).toEqual(all(EVERY, answer));
        signedOut();
        expect(await key(DEVICE)).toBe(answer);
        signedIn();
        expect(await authorized()).toMatchObject({ accountId: ACCOUNT_ID });
      }
      expect(await stored()).toEqual([null, null]);
      expect(await t.custody.status(TEAM)).toEqual({
        kind: 'notSeeded',
        slot: 'model-gateway',
      });
      expect(await t.custody.readDevice()).toEqual({
        kind: 'notSeeded',
        slot: 'local-model-gateway',
      });
      await seed(t, 'model-gateway', accountFile({}));
      expect(await t.custody.status(TEAM)).toMatchObject({ hasKey: false });
      expect(await run('readDevice')).toBe('notSeeded');
      await t.raw.device.clear();
      expect(await run('readDevice')).toBe('ok');
    });

    it('answers nothing while its storage is not in service', async () => {
      t.dispose();
      t = await subject({ reserved: true });
      expect(await answers(EVERY)).toEqual(all(EVERY, 'notServed'));
      expect(await stored()).toEqual([null, null]);
    });

    it.each([
      ['waiting to be imported', 'cipher:older file', 'notSeeded'],
      ['unreadable', new Error('EACCES'), 'storageUnavailable'],
    ])(
      'keeps one kind of key working while the other kind is %s',
      async (_case, file, failure) => {
        t.legacy.device = file;
        signedIn({ personal: false });
        expect(await save('gw_team')).toBe('saved');
        expect([await key(), await probed()]).toEqual(['gw_team', 'gw_team']);
        expect(await run('status')).toBe('ok');
        expect(await run('authorize')).toBe('authorized');
        for (const where of [DEVICE, UNNAMED]) {
          expect([await key(where), await probed(where)]).toEqual([
            failure,
            failure,
          ]);
          expect(await save('dev_refused', where)).toBe(failure);
        }
        signedIn();
        for (const [where, kind] of [
          [DEVICE, failure],
          [UNNAMED, failure],
          [PERSONAL, 'key'],
        ] as const)
          expect(
            await t.custody.probeKey({ ...where, apiKey: 'candidate' }),
          ).toMatchObject({ kind });

        t.dispose();
        t = await subject();
        t.legacy.account = file;
        for (const record of [null, entry({ personal: false })]) {
          t.cloud.record = record;
          await configure();
          expect(
            await t.custody.authorize({ ...DEVICE, forSave: true }),
          ).toMatchObject({ kind: 'authorized' });
          expect(await save('dev_key', DEVICE)).toBe('saved');
          expect([await key(DEVICE), await probed(DEVICE)]).toEqual([
            'dev_key',
            'dev_key',
          ]);
        }
        expect([await key(), await probed()]).toEqual([failure, failure]);
        expect(await run('authorize')).toBe(failure);
      },
    );

    it('checks a typed key without a saved one, and names the preset only at the URL it is routed at', async () => {
      const typed = async (where: Where): Promise<unknown> => {
        const found = await t.custody.probeKey({ ...where, apiKey: 'typed' });
        return found.kind === 'key'
          ? [found.apiKey, found.gatewayKind]
          : found.kind;
      };
      const preset = async (where: Where): Promise<string | undefined> =>
        (await authorized(where)).gatewayKind;
      signedIn({ role: 'ADMIN', policies: [{ ...A, gatewayKind: 'ibm-bob' }] });
      const moved = at(TEAM, MOVED_URL);
      expect(await probed()).toBe('noKey');
      expect([await typed(TEAM), await typed(moved)]).toEqual([
        ['typed', 'ibm-bob'],
        ['typed', undefined],
      ]);
      expect([
        await preset(TEAM),
        await preset(TEAM_DEFAULT),
        await preset(moved),
      ]).toEqual(['ibm-bob', 'ibm-bob', undefined]);
      signedIn();
      expect(await probed(moved)).toBe('outsideAccountPolicy');
      expect(await typed(DEVICE)).toBe('outsideAccountPolicy');
      signedOut();
      await configure(DEVICE_URL, DEVICE_PRESET);
      const elsewhere = at(DEVICE, MOVED_URL);
      expect([await typed(DEVICE), await typed(elsewhere)]).toEqual([
        ['typed', 'litellm'],
        ['typed', undefined],
      ]);
      expect([await preset(DEVICE), await preset(elsewhere)]).toEqual([
        'litellm',
        undefined,
      ]);
    });

    it('allows a key check to reach only the gateways the device and the account name', async () => {
      await configure();
      const candidate = { ...TEAM, apiKey: 'typed' };
      const deviceHosts = ['device.example.test'];
      for (const [record, accountBaseUrls] of [
        [entry({ policies: [A, A_MOVED] }), [GATEWAY_URL, MOVED_URL]],
        [
          entry({ personalGateways: [PERSONAL_A_ID] }),
          [GATEWAY_URL, DEVICE_URL, DEVICE_URL],
        ],
        [null, []],
      ] as const) {
        t.cloud.record = record;
        const egress = { deviceHosts, accountBaseUrls };
        expect(await t.custody.probeKey(candidate)).toMatchObject({ egress });
        if (record) expect(await authorized()).toMatchObject({ egress });
      }
      for (const read of [
        { kind: 'unavailable', reason: 'busy' },
        new Error('read failed'),
      ] as const) {
        t.cloud.read = read;
        expect(await t.custody.probeKey(candidate)).toEqual({
          kind: 'storageUnavailable',
        });
        expect(await run('authorize')).toBe('storageUnavailable');
      }
    });

    it('shows a key only to the request that uses it', async () => {
      signedIn({ role: 'ADMIN' });
      const secret = 'sk-secretvalue0123456789WXYZ';
      const logged: unknown[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
        (method) =>
          jest
            .spyOn(console, method)
            .mockImplementation((...args: unknown[]) => logged.push(args)),
      );
      const { custody } = t;
      try {
        const seen: unknown[] = [
          await custody.save({
            ...TEAM,
            apiKey: secret,
            baseUrlAtSave: GATEWAY_URL,
          }),
          await custody.save({
            ...TEAM,
            apiKey: secret,
            baseUrlAtSave: 'not a url',
          }),
          await custody.status(TEAM),
          await custody.authorize(TEAM),
          await custody.readDevice(),
          await leasedAs(),
          await custody.reject({ rejection: await leasedAs(), status: 401 }),
          await custody.status(TEAM),
          await custody.listGatewayIds({
            organizationId: ORGANIZATION_ID,
            accountId: ACCOUNT_ID,
          }),
          await custody.claimLegacy({}),
          await custody.clear(TEAM),
          t.changes,
          logged,
        ];
        expect(JSON.stringify(seen)).not.toContain('secretvalue');
        expect(seen[1]).toEqual({ kind: 'invalidEndpoint' });
        expect(seen[2]).toMatchObject({
          maskedSuffix: 'sk-…WXYZ',
          connectionFingerprint: sha256(JSON.stringify([GATEWAY_URL, secret])),
        });
        expect(seen[7]).not.toHaveProperty('connectionFingerprint');
        expect(logged).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      for (const [short, maskedSuffix] of [
        ['ab12', '…'],
        ['sk-ab12', 'sk-…'],
        ['sk-ab12cd34', 'sk-…cd34'],
      ] as const) {
        await save(short);
        expect(await custody.status(TEAM)).toMatchObject({ maskedSuffix });
      }
      for (const unusable of [
        { validated: false },
        { validated: true, lastError: 'Gateway returned HTTP 500.' },
      ]) {
        await save('gw_unusable', TEAM, unusable);
        const status = await custody.status(TEAM);
        expect(status).toMatchObject(unusable);
        expect(status).not.toHaveProperty('connectionFingerprint');
      }
    });
  });
}
