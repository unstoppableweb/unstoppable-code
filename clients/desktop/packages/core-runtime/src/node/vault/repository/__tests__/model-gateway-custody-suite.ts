import { createHash } from 'node:crypto';
import { createFakeSecretProtection } from '../../../../platform/testing/fake-secret-protection';
import type { CloudAccountAuthority } from '../../../cloud-account/authority';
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
  VAULT_FAMILY_EXECUTION_PURPOSE,
  vaultFamilyJournalSlot,
  type DaemonVaultFamilyRow,
} from '../../families';
import { vaultFamilySeedServed } from '../../family-seed-module';
import type { VaultFamilyAuthority } from '../../github-credential-authority';
import {
  encodeLocalModelGatewayDocument,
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
  gatewayUrlFingerprint,
  modelGatewayCredentialKey,
  parseModelGatewayDocument,
  type ModelGatewayDocument,
} from '../../model-gateway-document';
import { openVaultReadRepository } from '../read-repository';
import type { VaultStoreFaults } from '../store';
import { storeFixtureClock, storeFolder } from './store-fixtures';

/*
 * CAN-10597 (G-1): the daemon's gateway key custody over the two reserved
 * owned families, composed active by the test as G-2 will ship them, over a
 * real vault store and journaled authorities. Registered as a fixture of the
 * vault conformance golden, which calls it.
 */

const identity = { brandId: 'canopy', build: 'development' };
const ACCOUNT_ID = 'acct-gateway-10597';
const OTHER_ACCOUNT_ID = 'acct-other-10597';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
const LITELLM_ID = '44444444-4444-4444-8444-444444444444';
const LITELLM_2_ID = '55555555-5555-4555-8555-555555555555';
const PERSONAL_A_ID = '66666666-6666-4666-8666-666666666666';
const PERSONAL_B_ID = '77777777-7777-4777-8777-777777777777';
const GATEWAY_URL = 'https://gateway.example.test';
const MOVED_URL = 'https://moved.example.test';
const DEVICE_URL = 'https://device.example.test';
const generation = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

interface Policy {
  readonly gatewayId?: string;
  readonly baseUrl: string;
  readonly gatewayKind?: 'ibm-bob' | 'litellm';
}

function entry(
  options: {
    readonly accountId?: string;
    readonly personal?: boolean;
    readonly role?: 'OWNER' | 'ADMIN' | 'MEMBER';
    readonly policies?: readonly Policy[];
    /** The Personal gateways routed at the device URL, the default first. */
    readonly personalGateways?: readonly string[];
    /**
     * The team organization's per-gateway URL fingerprints, as a current
     * server reports them (what an ID-scoped endpoint clear reads).
     */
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

interface Subject {
  readonly custody: ModelGatewayCustody;
  /** The daemon's Cloud account; null when signed out (inactive). */
  readonly cloud: { record: CloudAccountRecord | null };
  readonly legacy: { account: string | null; device: string | null };
  readonly raw: {
    readonly account: VaultFamilyAuthority;
    readonly device: VaultFamilyAuthority;
  };
  readonly changes: ModelGatewayCustodyChange[];
  readonly clock: { now: number };
  /** The custody's reads and puts of the device family. */
  readonly deviceTouches: { readonly count: number };
  accountDocument(): Promise<ModelGatewayDocument | null>;
  deviceDocument(): Promise<unknown>;
  dispose(): void;
}

async function subject(
  options: {
    readonly reserved?: boolean;
    /** Runs after the custody's read of the account document returns. */
    readonly afterAccountRead?: () => Promise<void>;
    /** Runs after the custody's put of the account document returns. */
    readonly afterAccountWrite?: () => Promise<void>;
    /** Runs inside the account family's import, before its write. */
    readonly beforeAccountImport?: () => Promise<void>;
    /** The vault store's fault hooks. */
    readonly faults?: VaultStoreFaults;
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
    file: () => string | null,
  ): ModelGatewayCustodyFamily {
    const journal = reader.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    // Issued once, as the daemon vault issues them: the family shares both.
    let writers = 0;
    let journals = 0;
    const legacyGeneration = (): Promise<string | null> => {
      const bytes = file();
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
    return { ...composed, row };
  }
  const shape = (row: DaemonVaultFamilyRow): DaemonVaultFamilyRow =>
    options.reserved ? row : active(row);
  const composed = family(
    shape(MODEL_GATEWAY_FAMILY_ROW),
    () => legacy.account,
  );
  const { afterAccountRead, afterAccountWrite, beforeAccountImport } = options;
  const account = {
    ...composed,
    put: {
      put: async (
        material: Uint8Array,
      ): ReturnType<ModelGatewayCustodyFamily['put']['put']> => {
        const put = await composed.put.put(material);
        await afterAccountWrite?.();
        return put;
      },
    },
    authority: {
      ...composed.authority,
      resolve: async (
        purpose: string,
      ): ReturnType<VaultFamilyAuthority['resolve']> => {
        const read = await composed.authority.resolve(purpose);
        await afterAccountRead?.();
        return read;
      },
      importIfAbsent: async (
        input: Parameters<VaultFamilyAuthority['importIfAbsent']>[0],
      ): ReturnType<VaultFamilyAuthority['importIfAbsent']> => {
        await beforeAccountImport?.();
        return composed.authority.importIfAbsent(input);
      },
    },
  };
  const composedDevice = family(
    shape(LOCAL_MODEL_GATEWAY_FAMILY_ROW),
    () => legacy.device,
  );
  // The custody's own device reads and puts, never the test's: none until G-1b.
  const deviceTouches = { count: 0 };
  const device = {
    ...composedDevice,
    put: {
      put: (
        material: Uint8Array,
      ): ReturnType<ModelGatewayCustodyFamily['put']['put']> => {
        deviceTouches.count += 1;
        return composedDevice.put.put(material);
      },
    },
    authority: {
      ...composedDevice.authority,
      resolve: (
        purpose: string,
      ): ReturnType<VaultFamilyAuthority['resolve']> => {
        deviceTouches.count += 1;
        return composedDevice.authority.resolve(purpose);
      },
    },
  };
  const cloud: Subject['cloud'] = { record: entry() };
  const cloudAccount: Pick<CloudAccountAuthority, 'read'> = {
    read: () =>
      Promise.resolve(
        cloud.record
          ? {
              kind: 'ok',
              record: cloud.record,
              credentialGeneration: 1,
              sessionExpired: false,
            }
          : { kind: 'inactive' },
      ),
  };
  const clock = { now: Date.parse('2026-12-19T10:00:00.000Z') };
  const custody = createModelGatewayCustody({
    account,
    device,
    cloudAccount,
    now: () => new Date(clock.now),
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
    raw: { account: account.authority, device: composedDevice.authority },
    changes,
    clock,
    deviceTouches,
    accountDocument: async () => {
      const read = await text(account.authority);
      return read === null ? null : parseModelGatewayDocument(read);
    },
    deviceDocument: async () => {
      const read = await text(composedDevice.authority);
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

function seed(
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

/*
 * The owner-race goldens' world: a team organization with two gateways at
 * one URL and a Personal organization with two gateways at the device URL,
 * each holding keys.
 */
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
/** Saves the race world's keys. */
async function prepareRace(target: Subject): Promise<void> {
  const saved = async (
    input: Parameters<ModelGatewayCustody['save']>[0],
  ): Promise<void> => {
    const result = await target.custody.save(input);
    if (result.kind !== 'saved') throw new Error(`Setup save: ${result.kind}`);
    target.clock.now += 1000;
  };
  target.cloud.record = RACE_STATES.base;
  await saved({
    organizationId: ORGANIZATION_ID,
    gatewayId: LITELLM_ID,
    baseUrlAtSave: GATEWAY_URL,
    apiKey: 'gw_race_team_a_0030',
  });
  await saved({
    organizationId: ORGANIZATION_ID,
    gatewayId: LITELLM_2_ID,
    baseUrlAtSave: GATEWAY_URL,
    apiKey: 'gw_race_team_b_0030',
  });
  await saved({
    organizationId: PERSONAL_ORGANIZATION_ID,
    gatewayId: PERSONAL_A_ID,
    baseUrlAtSave: DEVICE_URL,
    apiKey: 'gw_race_personal_a_0030',
  });
  target.cloud.record = RACE_STATES.moved;
  await saved({
    organizationId: ORGANIZATION_ID,
    gatewayId: LITELLM_ID,
    baseUrlAtSave: MOVED_URL,
    apiKey: 'gw_race_team_a_moved_0030',
  });
}

export function registerModelGatewayCustodySuite(): void {
  describe('gateway key custody (CAN-10597 G-1)', () => {
    it('reserves both owned families with their journals, the create-only seed and an admitted execution read, and stays inert while reserved', async () => {
      for (const [row, fileName] of [
        [MODEL_GATEWAY_FAMILY_ROW, 'model-gateway-credentials.json'],
        [LOCAL_MODEL_GATEWAY_FAMILY_ROW, 'local-model-gateway.json'],
      ] as const) {
        expect(row).toMatchObject({
          state: 'reserved',
          owner: 'CAN-6998',
          wire: { op: 'family' },
          custody: 'owned',
          seed: 'create-only',
          clear: 'allowed',
          codec: 'document',
          legacy: { fileName },
          readPurposes: [
            VAULT_FAMILY_EXECUTION_PURPOSE,
            MODEL_GATEWAY_CUSTODY_PURPOSE,
          ],
          executionRead: 'debt',
          selection: null,
          journalSlot: row.family,
        });
        expect(row.label).toEqual(expect.any(String));
        expect(row.maxBytes).toBeLessThanOrEqual(900_000);
        expect(DAEMON_VAULT_FAMILY_ROWS).toContain(row);
        expect(vaultFamilyJournalSlot(row)).toBe(row.family);
        expect(servedVaultFamilySeed(row)).toBe('create-only');
        // The custody writes through its own put; the row's family set and
        // seed stay fenced to main's file.
        expect(row).not.toHaveProperty('unfencedSet');
        // Reserved: no seed and no execution read; active, both are served.
        expect(vaultFamilySeedServed(row)).toBe(false);
        expect(vaultFamilyExecutionReadServed(row)).toBe(false);
        expect(vaultFamilySeedServed(active(row))).toBe(true);
        expect(vaultFamilyExecutionReadServed(active(row))).toBe(true);
      }
      const target = await subject({ reserved: true });
      try {
        const notServed = { kind: 'notServed' };
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_never_stored',
          }),
        ).resolves.toEqual(notServed);
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL),
        ).resolves.toEqual(notServed);
        await expect(target.custody.claimLegacy({})).resolves.toEqual(
          notServed,
        );
        await expect(
          target.custody.status({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual(notServed);
        expect(await target.accountDocument()).toBeNull();
        expect(target.changes).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('keeps account and device keys apart: each family holds only its own, and a key the account may route to the device gateway answers notServed, refused as main refuses it otherwise', async () => {
      const target = await subject();
      try {
        const deviceText = deviceDocument();
        await expect(
          seed(target, 'local-model-gateway', deviceText),
        ).resolves.toEqual({ kind: 'committed' });
        // Signed in: an organization key goes to the account family.
        await expect(
          target.custody.save({
            expectedAccountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_account_key_0001',
            validated: true,
          }),
        ).resolves.toEqual({ kind: 'saved' });
        const accountDocument = await target.accountDocument();
        expect(Object.values(accountDocument?.records ?? {})).toEqual([
          expect.objectContaining({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            apiKey: 'gw_account_key_0001',
            gatewayId: LITELLM_ID,
          }),
        ]);
        // While the account names a Personal organization, the device
        // gateway's id is one it doesn't know: refused, as main refuses it.
        const deviceKey = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_device_key_0001',
        };
        await expect(target.custody.save(deviceKey)).resolves.toEqual({
          kind: 'outsideAccountPolicy',
        });
        await expect(
          target.custody.clear({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).resolves.toEqual({ kind: 'unauthorized' });
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual({ kind: 'missing' });
        // Signed out, or a guest without a Personal organization, main routes
        // an organization the account doesn't name to the device gateway,
        // which G-1b serves: notServed, so the caller keeps main's store.
        const notServed = { kind: 'notServed' };
        for (const record of [null, entry({ personal: false })]) {
          target.cloud.record = record;
          await expect(
            target.custody.authorize({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrl: DEVICE_URL,
            }),
          ).resolves.toEqual(notServed);
          await expect(target.custody.save(deviceKey)).resolves.toEqual(
            notServed,
          );
          await expect(
            target.custody.clear({ organizationId: DEVICE_ORGANIZATION_ID }),
          ).resolves.toEqual(notServed);
          await expect(
            target.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
          ).resolves.toEqual(notServed);
          await expect(
            lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
          ).resolves.toEqual(notServed);
        }
        // A guest's own team organization is still the account's.
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_account_key_0001');
        // A device key's 401 is G-1b's too: this core never leased one.
        await expect(
          target.custody.reject({
            rejection: {
              accountId: 'device',
              organizationId: DEVICE_ORGANIZATION_ID,
              gatewayId: null,
              endpoint: DEVICE_URL,
              credentialVersion: '2026-12-18T00:00:00.000Z',
            },
            status: 401,
          }),
        ).resolves.toEqual(notServed);
        // Each family holds only its own: the device record as seeded.
        expect(await target.accountDocument()).toEqual(accountDocument);
        expect(JSON.stringify(accountDocument)).not.toContain('dev_');
        expect(await target.deviceDocument()).toEqual(JSON.parse(deviceText));
        expect(target.deviceTouches.count).toBe(0);
        expect(target.changes).toEqual([
          { family: 'local-model-gateway' },
          { family: 'model-gateway' },
        ]);
      } finally {
        target.dispose();
      }
    });

    it('keeps the device record across sign-out and account replacement: no account operation reads or writes it', async () => {
      const target = await subject();
      try {
        const deviceText = deviceDocument({
          conflictNotices: { [ACCOUNT_ID]: 'rev-1' },
          keptAccountGateway: { [ACCOUNT_ID]: 'rev-1' },
        });
        await expect(
          seed(target, 'local-model-gateway', deviceText),
        ).resolves.toEqual({ kind: 'committed' });
        const team = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
        };
        // Sign in, write, switch accounts, clear, sign out.
        await expect(
          target.custody.save({ ...team, apiKey: 'gw_account_key_0002' }),
        ).resolves.toEqual({ kind: 'saved' });
        await expect(target.custody.claimLegacy({})).resolves.toMatchObject({
          kind: 'ok',
        });
        target.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
        await expect(
          target.custody.save({ ...team, apiKey: 'gw_other_key_0002' }),
        ).resolves.toEqual({ kind: 'saved' });
        await expect(
          target.custody.clear({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual({ kind: 'cleared' });
        target.cloud.record = null;
        await expect(
          target.custody.clear({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual({ kind: 'notServed' });
        expect(await target.deviceDocument()).toEqual(JSON.parse(deviceText));
        // Signed in again, the account's own key is where it left it.
        target.cloud.record = entry();
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_account_key_0002');
        expect(await target.deviceDocument()).toEqual(JSON.parse(deviceText));
        expect(target.deviceTouches.count).toBe(0);
      } finally {
        target.dispose();
      }
    });

    it('answers accountChanged whenever the daemon account differs from the expected one, a signed-out daemon included, and changes nothing', async () => {
      const target = await subject();
      try {
        const changed = { kind: 'accountChanged' };
        const save = (
          expectedAccountId: string | null,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            expectedAccountId,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_account_key_0003',
          });
        await expect(save(OTHER_ACCOUNT_ID)).resolves.toEqual(changed);
        await expect(save(null)).resolves.toEqual(changed);
        target.cloud.record = null;
        await expect(save(ACCOUNT_ID)).resolves.toEqual(changed);
        await expect(
          target.custody.lease({
            expectedAccountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
          }),
        ).resolves.toEqual(changed);
        expect(await target.accountDocument()).toBeNull();
        // A save that authorized before its probe, under an account replaced
        // since, refuses rather than writing to the new account's slot.
        target.cloud.record = entry();
        const authorized = await target.custody.authorize({
          expectedAccountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        });
        expect(authorized).toMatchObject({
          kind: 'authorized',
          accountId: ACCOUNT_ID,
        });
        if (authorized.kind !== 'authorized') throw new Error('unreachable');
        target.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_account_key_0003',
            authorized,
          }),
        ).resolves.toEqual(changed);
        expect(await target.accountDocument()).toBeNull();
        // Outside the policy (another URL than the gateway's) before any write.
        await expect(
          target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: MOVED_URL,
          }),
        ).resolves.toEqual({ kind: 'outsideAccountPolicy' });
      } finally {
        target.dispose();
      }
    });

    it('never lets a late rejection touch a newer key: only a 401 records, only against the exact version it leased', async () => {
      const target = await subject();
      try {
        const save = (
          apiKey: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
            validated: true,
          });
        await save('gw_first_key_0004');
        const first = await lease(
          target,
          ORGANIZATION_ID,
          GATEWAY_URL,
          LITELLM_ID,
        );
        if (first.kind !== 'available') throw new Error('No first lease');
        expect(first).toMatchObject({
          value: 'gw_first_key_0004',
          rejection: {
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            endpoint: GATEWAY_URL,
            credentialVersion: first.credentialVersion,
          },
        });
        // Saved again in the same millisecond: still a newer version.
        await save('gw_second_key_0004');
        const second = await lease(
          target,
          ORGANIZATION_ID,
          GATEWAY_URL,
          LITELLM_ID,
        );
        if (second.kind !== 'available') throw new Error('No second lease');
        expect(second.value).toBe('gw_second_key_0004');
        expect(Date.parse(second.credentialVersion)).toBeGreaterThan(
          Date.parse(first.credentialVersion),
        );
        const before = await target.accountDocument();
        await expect(
          target.custody.reject({ rejection: first.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'stale' });
        // A 403 is a plan or policy refusal, not a bad key.
        await expect(
          target.custody.reject({ rejection: second.rejection, status: 403 }),
        ).resolves.toEqual({ kind: 'ignored' });
        // Another gateway or endpoint never matches.
        for (const rejection of [
          { ...second.rejection, gatewayId: LITELLM_2_ID },
          { ...second.rejection, endpoint: MOVED_URL },
          { ...second.rejection, accountId: OTHER_ACCOUNT_ID },
        ])
          await expect(
            target.custody.reject({ rejection, status: 401 }),
          ).resolves.toEqual({ kind: 'stale' });
        expect(await target.accountDocument()).toEqual(before);
        await expect(
          target.custody.reject({ rejection: second.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'recorded' });
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
        await expect(
          target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
          }),
        ).resolves.toMatchObject({
          kind: 'ok',
          hasKey: true,
          validated: false,
          lastError: 'Gateway returned HTTP 401.',
        });
      } finally {
        target.dispose();
      }
    });

    it('keeps a leased legacy key rejectable across the one-time legacy claim: a late 401 still invalidates it, and only it', async () => {
      const target = await subject();
      try {
        const legacyKey = modelGatewayCredentialKey(
          ACCOUNT_ID,
          ORGANIZATION_ID,
        );
        // A key an earlier build saved into the legacy slot, naming no gateway.
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({
              version: 2,
              records: {
                [legacyKey]: {
                  accountId: ACCOUNT_ID,
                  organizationId: ORGANIZATION_ID,
                  apiKey: 'gw_legacy_untagged_0031',
                  baseUrlAtSave: GATEWAY_URL,
                  updatedAt: '2026-12-18T00:00:00.000Z',
                  validated: true,
                },
              },
            }),
          ),
        ).resolves.toMatchObject({ kind: 'committed' });
        const leased = await lease(target, ORGANIZATION_ID, GATEWAY_URL);
        if (leased.kind !== 'available') throw new Error('No legacy lease');
        expect(leased).toMatchObject({
          value: 'gw_legacy_untagged_0031',
          rejection: { gatewayId: null, endpoint: GATEWAY_URL },
        });
        // The claim tags the record in place: same key, URL and version.
        await expect(target.custody.claimLegacy({})).resolves.toEqual({
          kind: 'ok',
          changed: true,
        });
        const claimed = (await target.accountDocument())?.records[legacyKey];
        expect(claimed).toMatchObject({
          gatewayId: LITELLM_ID,
          updatedAt: leased.credentialVersion,
        });
        const before = await target.accountDocument();
        // Account, organization, endpoint and version still have to match.
        for (const rejection of [
          { ...leased.rejection, gatewayId: LITELLM_2_ID },
          { ...leased.rejection, endpoint: MOVED_URL },
          { ...leased.rejection, accountId: OTHER_ACCOUNT_ID },
          {
            ...leased.rejection,
            credentialVersion: '2026-12-18T00:00:00.001Z',
          },
        ])
          await expect(
            target.custody.reject({ rejection, status: 401 }),
          ).resolves.toEqual({ kind: 'stale' });
        expect(await target.accountDocument()).toEqual(before);
        // The 401 for the key the lease issued lands after the claim.
        await expect(
          target.custody.reject({ rejection: leased.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'recorded' });
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL),
        ).resolves.toEqual({ kind: 'missing' });
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
      } finally {
        target.dispose();
      }
    });

    it("never reissues a cleared key's version: a late 401 for it leaves a key saved after the clear at the same clock", async () => {
      // The subject's clock stands still throughout.
      const target = await subject();
      try {
        const leased = async (
          organizationId: string,
          baseUrl: string,
          gatewayId?: string,
        ): Promise<Extract<ModelGatewayLease, { kind: 'available' }>> => {
          const result = await lease(
            target,
            organizationId,
            baseUrl,
            gatewayId,
          );
          if (result.kind !== 'available') throw new Error('No lease');
          return result;
        };
        const account = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
        };
        // Both of the account's clears: the gateway clear and a blank save.
        for (const clear of [
          (): Promise<unknown> =>
            target.custody.clear({
              organizationId: ORGANIZATION_ID,
              gatewayId: LITELLM_ID,
            }),
          (): Promise<unknown> =>
            target.custody.save({ ...account, apiKey: '' }),
        ]) {
          await target.custody.save({ ...account, apiKey: 'gw_before_0020' });
          const before = await leased(ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID);
          await expect(clear()).resolves.toMatchObject({ kind: 'cleared' });
          // The empty document keeps the cleared key's version.
          expect(await target.accountDocument()).toEqual({
            version: 2,
            records: {},
            lastCredentialVersion: before.credentialVersion,
          });
          await target.custody.save({ ...account, apiKey: 'gw_after_0020' });
          const after = await leased(ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID);
          expect(Date.parse(after.credentialVersion)).toBeGreaterThan(
            Date.parse(before.credentialVersion),
          );
          await expect(
            target.custody.reject({ rejection: before.rejection, status: 401 }),
          ).resolves.toEqual({ kind: 'stale' });
          expect(after.value).toBe('gw_after_0020');
          expect(
            value(
              await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
            ),
          ).toBe('gw_after_0020');
          await target.custody.clear({ organizationId: ORGANIZATION_ID });
        }
      } finally {
        target.dispose();
      }
    });

    it('cancels a save only before its put: an abort past the dispatch mark still commits, and a put that may have committed answers outcomeUnknown', async () => {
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
        const input = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
        };
        // Aborted before the put: cancelled, nothing written, never marked.
        const early = new AbortController();
        early.abort();
        const marks: string[] = [];
        await expect(
          target.custody.save({
            ...input,
            apiKey: 'gw_cancelled_0021',
            signal: early.signal,
            markDispatched: () => marks.push('early'),
          }),
        ).resolves.toEqual({ kind: 'cancelled' });
        expect(marks).toEqual([]);
        expect(await target.accountDocument()).toBeNull();
        // Aborted at the mark, as the put starts: the put commits, and the
        // dispatcher (not the custody) answers the caller outcome-unknown.
        const late = new AbortController();
        await expect(
          target.custody.save({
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
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_dispatched_0021');
        // The store commits, then its sync fails: the put's outcome is
        // unknown, never a definite failure, and announced as a change so a
        // subscriber retires the key it leased.
        target.changes.length = 0;
        fault.commitThenThrow = true;
        await expect(
          target.custody.save({
            ...input,
            apiKey: 'gw_uncertain_0021',
            markDispatched: () => marks.push('uncertain'),
          }),
        ).resolves.toEqual({ kind: 'outcomeUnknown' });
        expect(fault.commitThenThrow).toBe(false);
        expect(marks).toEqual(['late', 'uncertain']);
        expect(target.changes).toEqual([{ family: 'model-gateway' }]);
        // The vault holds the entry unconfirmed: reads fail closed.
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'storageUnavailable' });
      } finally {
        target.dispose();
      }
    });

    it('fences every mutation by its request: one aborted while it waits behind a held put, or after its reads and before its put, writes nothing and is never marked dispatched; unaborted, the same call writes', async () => {
      /** Holds the next account put after it commits, until released. */
      let holdNextAccountPut: (() => Promise<void>) | null = null;
      /** Aborted by the next document read: the abort lands before the put. */
      let abortOnRead: AbortController | null = null;
      const onRead = (): Promise<void> => {
        abortOnRead?.abort();
        abortOnRead = null;
        return Promise.resolve();
      };
      const target = await subject({
        afterAccountRead: onRead,
        afterAccountWrite: () => {
          const hold = holdNextAccountPut;
          holdNextAccountPut = null;
          return hold ? hold() : Promise.resolve();
        },
      });
      try {
        const legacyKey = modelGatewayCredentialKey(
          ACCOUNT_ID,
          ORGANIZATION_ID,
        );
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({
              version: 2,
              records: {
                [legacyKey]: {
                  accountId: ACCOUNT_ID,
                  organizationId: ORGANIZATION_ID,
                  apiKey: 'gw_fence_legacy_0041',
                  baseUrlAtSave: GATEWAY_URL,
                  updatedAt: '2026-12-18T00:00:00.000Z',
                  validated: true,
                },
              },
            }),
          ),
        ).resolves.toMatchObject({ kind: 'committed' });
        const rejectionOf = async (
          organizationId: string,
          baseUrl: string,
          gatewayId?: string,
        ): Promise<
          Extract<ModelGatewayLease, { kind: 'available' }>['rejection']
        > => {
          const leased = await lease(
            target,
            organizationId,
            baseUrl,
            gatewayId,
          );
          if (leased.kind !== 'available') throw new Error('No lease');
          return leased.rejection;
        };
        const saveKey = async (
          input: Parameters<ModelGatewayCustody['save']>[0],
        ): Promise<void> => {
          const saved = await target.custody.save(input);
          if (saved.kind !== 'saved')
            throw new Error(`Setup save: ${saved.kind}`);
        };
        const fingerprint = gatewayUrlFingerprint(GATEWAY_URL);
        if (fingerprint === null) throw new Error('No fingerprint');
        const team = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
        };
        type Run = (fence: ModelGatewayMutationFence) => Promise<unknown>;
        interface Mutation {
          readonly name: string;
          readonly method: keyof ModelGatewayCustody;
          /** Puts the world where the call writes, and returns the call. */
          readonly prepare: () => Promise<Run>;
          /** The unaborted call's result. */
          readonly wrote: unknown;
        }
        const signedIn = (record = entry()): void => {
          target.cloud.record = record;
        };
        // In order: each call's world is the one the calls before it left.
        const mutations: readonly Mutation[] = [
          {
            name: 'legacy claim',
            method: 'claimLegacy',
            prepare: () => {
              signedIn();
              return Promise.resolve((fence) =>
                target.custody.claimLegacy({ ...fence }),
              );
            },
            wrote: { kind: 'ok', changed: true },
          },
          {
            name: 'team save',
            method: 'save',
            prepare: () => {
              signedIn();
              return Promise.resolve((fence) =>
                target.custody.save({
                  ...team,
                  apiKey: 'gw_fence_team_0041',
                  ...fence,
                }),
              );
            },
            wrote: { kind: 'saved' },
          },
          {
            name: 'team 401',
            method: 'reject',
            prepare: async () => {
              signedIn();
              const rejection = await rejectionOf(
                ORGANIZATION_ID,
                GATEWAY_URL,
                LITELLM_ID,
              );
              return (fence) =>
                target.custody.reject({ rejection, status: 401, ...fence });
            },
            wrote: { kind: 'recorded' },
          },
          {
            name: 'team gateway clear',
            method: 'clear',
            prepare: () => {
              signedIn();
              return Promise.resolve((fence) =>
                target.custody.clear({
                  organizationId: ORGANIZATION_ID,
                  gatewayId: LITELLM_ID,
                  ...fence,
                }),
              );
            },
            wrote: { kind: 'cleared' },
          },
          {
            name: 'endpoint clear',
            method: 'clearForEndpoint',
            prepare: async () => {
              signedIn();
              await saveKey({ ...team, apiKey: 'gw_fence_endpoint_0041' });
              signedIn(
                entry({
                  policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }],
                  fingerprints: true,
                }),
              );
              return (fence) =>
                target.custody.clearForEndpoint({
                  accountId: ACCOUNT_ID,
                  organizationId: ORGANIZATION_ID,
                  baseUrlFingerprint: fingerprint,
                  gatewayId: LITELLM_ID,
                  ...fence,
                });
            },
            wrote: { kind: 'ok', deleted: true },
          },
          {
            name: 'removed gateway clear',
            method: 'clearForRemovedGateway',
            prepare: async () => {
              signedIn(entry({ policies: [TEAM_A, TEAM_B] }));
              await saveKey({
                organizationId: ORGANIZATION_ID,
                gatewayId: LITELLM_2_ID,
                baseUrlAtSave: GATEWAY_URL,
                apiKey: 'gw_fence_removed_0041',
              });
              signedIn(entry({ policies: [TEAM_A] }));
              return (fence) =>
                target.custody.clearForRemovedGateway({
                  accountId: ACCOUNT_ID,
                  organizationId: ORGANIZATION_ID,
                  gatewayId: LITELLM_2_ID,
                  ...fence,
                });
            },
            wrote: { kind: 'ok', deleted: true },
          },
        ];
        // Every method that isn't a read is a mutation, and is driven here.
        const reads: readonly string[] = [
          'served',
          'authorize',
          'status',
          'lease',
          'listGatewayIds',
          'onChange',
          'seedFamilies',
        ];
        expect(new Set(mutations.map((mutation) => mutation.method))).toEqual(
          new Set(
            Object.keys(target.custody).filter((key) => !reads.includes(key)),
          ),
        );
        const documents = async (): Promise<{
          readonly account: unknown;
          readonly device: unknown;
          readonly changes: readonly ModelGatewayCustodyChange[];
        }> => ({
          account: await target.accountDocument(),
          device: await target.deviceDocument(),
          changes: [...target.changes],
        });
        const marks: string[] = [];
        let blockers = 0;
        for (const mutation of mutations) {
          const run = await mutation.prepare();
          const fence = (signal: AbortSignal): ModelGatewayMutationFence => ({
            signal,
            markDispatched: () => marks.push(mutation.name),
          });
          // Queued behind a put that holds the queue, aborted while it waits.
          let reach = (): void => undefined;
          const reached = new Promise<void>((resolve) => {
            reach = resolve;
          });
          let release = (): void => undefined;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          holdNextAccountPut = (): Promise<void> => {
            reach();
            return held;
          };
          blockers += 1;
          // A Personal key: no mutation below reads or changes that slot.
          const blocker = target.custody.save({
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: `gw_fence_blocker_${blockers}`,
          });
          await reached;
          const whileHeld = await documents();
          const queued = new AbortController();
          const waiting = run(fence(queued.signal));
          queued.abort();
          release();
          await expect(blocker).resolves.toEqual({ kind: 'saved' });
          await expect(waiting).resolves.toEqual({ kind: 'cancelled' });
          // The blocker announces its own write once its put returns.
          const before = {
            ...whileHeld,
            changes: [
              ...whileHeld.changes,
              { family: 'model-gateway' } as const,
            ],
          };
          expect(await documents()).toEqual(before);
          // Aborted after its reads, just before its put.
          const late = new AbortController();
          abortOnRead = late;
          await expect(run(fence(late.signal))).resolves.toEqual({
            kind: 'cancelled',
          });
          expect(abortOnRead).toBeNull();
          expect(await documents()).toEqual(before);
          expect(marks).toEqual([]);
          // Unaborted, the same call writes, marked once.
          await expect(
            run(fence(new AbortController().signal)),
          ).resolves.toEqual(mutation.wrote);
          expect(marks).toEqual([mutation.name]);
          marks.length = 0;
          expect(await documents()).not.toEqual(before);
        }
      } finally {
        target.dispose();
      }
    }, 120_000);

    it('keeps two gateways at one URL apart: their keys, rejections, a default change and a removal', async () => {
      const target = await subject();
      const both = [
        { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
        { gatewayId: LITELLM_2_ID, baseUrl: GATEWAY_URL },
      ];
      target.cloud.record = entry({ policies: both });
      try {
        const save = (
          gatewayId: string,
          apiKey: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId,
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
          });
        await expect(save(LITELLM_ID, 'gw_litellm_0005')).resolves.toEqual({
          kind: 'saved',
        });
        await expect(save(LITELLM_2_ID, 'gw_litellm2_0005')).resolves.toEqual({
          kind: 'saved',
        });
        // The default keeps the legacy slot, the other its own.
        const slots = async (): Promise<Record<string, string | undefined>> =>
          Object.fromEntries(
            Object.entries((await target.accountDocument())?.records ?? {}).map(
              ([key, record]) => [key, record.gatewayId],
            ),
          );
        expect(await slots()).toEqual({
          [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]: LITELLM_ID,
          [modelGatewayCredentialKey(
            ACCOUNT_ID,
            ORGANIZATION_ID,
            LITELLM_2_ID,
          )]: LITELLM_2_ID,
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_litellm_0005');
        expect(
          value(
            await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_2_ID),
          ),
        ).toBe('gw_litellm2_0005');
        // A rejection marks only its own gateway's key.
        const second = await lease(
          target,
          ORGANIZATION_ID,
          GATEWAY_URL,
          LITELLM_2_ID,
        );
        if (second.kind !== 'available') throw new Error('No lease');
        await expect(
          target.custody.reject({ rejection: second.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'recorded' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_litellm_0005');
        await save(LITELLM_2_ID, 'gw_litellm2_0006');
        // The second gateway becomes the default: a save of its key moves the
        // old default's key to its own slot first, never handing it over.
        target.cloud.record = entry({ policies: [...both].reverse() });
        await save(LITELLM_2_ID, 'gw_litellm2_0007');
        expect(await slots()).toEqual({
          [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]:
            LITELLM_2_ID,
          [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID, LITELLM_ID)]:
            LITELLM_ID,
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_litellm_0005');
        expect(value(await lease(target, ORGANIZATION_ID, GATEWAY_URL))).toBe(
          'gw_litellm2_0007',
        );
        const listed = await target.custody.listGatewayIds({
          accountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
        });
        expect(listed.kind === 'ok' && [...listed.gatewayIds].sort()).toEqual(
          [LITELLM_ID, LITELLM_2_ID].sort(),
        );
        // A gateway the account still routes keeps its keys; once removed,
        // only its keys go.
        await expect(
          target.custody.clearForRemovedGateway({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
          }),
        ).resolves.toEqual({ kind: 'ok', deleted: false });
        target.cloud.record = entry({
          policies: [{ gatewayId: LITELLM_2_ID, baseUrl: GATEWAY_URL }],
        });
        await expect(
          target.custody.clearForRemovedGateway({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
          }),
        ).resolves.toEqual({ kind: 'ok', deleted: true });
        expect(await slots()).toEqual({
          [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]:
            LITELLM_2_ID,
        });
      } finally {
        target.dispose();
      }
    });

    it("reads a gateway UUID in any case as Cloud's lowercase id: a mixed-case save lands in the slot lowercase status, lease, reject and clear use", async () => {
      const target = await subject();
      const lower = 'abcdef01-2345-4abc-8def-0123456789ab';
      const mixed = 'ABCDEF01-2345-4abc-8DEF-0123456789Ab';
      // An admin's save is authorized by role, the finding's orphan case.
      target.cloud.record = entry({
        role: 'ADMIN',
        policies: [
          { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
          { gatewayId: lower, baseUrl: GATEWAY_URL },
        ],
      });
      try {
        const authorized = await target.custody.authorize({
          organizationId: ORGANIZATION_ID,
          gatewayId: mixed,
          baseUrl: GATEWAY_URL,
        });
        expect(authorized).toMatchObject({
          kind: 'authorized',
          gatewayId: lower,
          slotKey: modelGatewayCredentialKey(
            ACCOUNT_ID,
            ORGANIZATION_ID,
            lower,
          ),
        });
        if (authorized.kind !== 'authorized') throw new Error('Refused');
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: mixed,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_mixed_case_0040',
            authorized,
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          Object.keys((await target.accountDocument())?.records ?? {}),
        ).toEqual([
          modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID, lower),
        ]);
        await expect(
          target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: lower,
          }),
        ).resolves.toMatchObject({ kind: 'ok', hasKey: true });
        const leased = await lease(target, ORGANIZATION_ID, GATEWAY_URL, lower);
        expect(value(leased)).toBe('gw_mixed_case_0040');
        if (leased.kind !== 'available') throw new Error('No lease');
        expect(leased.rejection.gatewayId).toBe(lower);
        // A member is authorized by the gateway's own policy, in any case.
        target.cloud.record = entry({
          policies: [
            { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
            { gatewayId: lower, baseUrl: GATEWAY_URL },
          ],
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, mixed)),
        ).toBe('gw_mixed_case_0040');
        await expect(
          target.custody.reject({
            rejection: { ...leased.rejection, gatewayId: mixed },
            status: 401,
          }),
        ).resolves.toEqual({ kind: 'recorded' });
        await expect(
          target.custody.clear({
            organizationId: ORGANIZATION_ID,
            gatewayId: mixed,
          }),
        ).resolves.toEqual({ kind: 'cleared' });
        expect((await target.accountDocument())?.records).toEqual({});
      } finally {
        target.dispose();
      }
    });

    it('stages a key for a new endpoint beside the active one, and promotes it once the gateway moved and its old URL is cleared', async () => {
      const target = await subject();
      // An admin may set up the gateway at a URL its policy doesn't name yet.
      const admin = entry({ role: 'ADMIN' });
      target.cloud.record = admin;
      try {
        const save = (
          baseUrlAtSave: string,
          apiKey: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave,
            apiKey,
          });
        await save(GATEWAY_URL, 'gw_old_url_0008');
        target.clock.now += 1000;
        await save(MOVED_URL, 'gw_new_url_0008');
        const legacyKey = modelGatewayCredentialKey(
          ACCOUNT_ID,
          ORGANIZATION_ID,
        );
        const staged = JSON.stringify([ACCOUNT_ID, ORGANIZATION_ID, MOVED_URL]);
        expect(
          Object.keys((await target.accountDocument())?.records ?? {}).sort(),
        ).toEqual([legacyKey, staged].sort());
        // The policy still routes the old URL: that key is the one leased.
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_old_url_0008');
        await expect(
          target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: MOVED_URL,
          }),
        ).resolves.toMatchObject({
          kind: 'ok',
          hasKey: true,
          baseUrlAtSave: MOVED_URL,
          keyForOtherUrl: false,
        });
        // A malformed URL given never reads as the active slot's key.
        await expect(
          target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: 'not a gateway url',
          }),
        ).resolves.toEqual({ kind: 'invalidEndpoint' });
        // While the account still reports the old URL, its keys stay.
        const oldFingerprint = gatewayUrlFingerprint(GATEWAY_URL) ?? '';
        const clearOld = (): ReturnType<
          ModelGatewayCustody['clearForEndpoint']
        > =>
          target.custody.clearForEndpoint({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            baseUrlFingerprint: oldFingerprint,
          });
        // An older server reports nothing for the organization: keep the key.
        await expect(clearOld()).resolves.toEqual({
          kind: 'ok',
          deleted: false,
        });
        const moved = readCloudAccountRecord({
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
        if (!moved) throw new Error('Invalid moved entry');
        target.cloud.record = moved;
        await expect(clearOld()).resolves.toEqual({
          kind: 'ok',
          deleted: true,
        });
        const records = (await target.accountDocument())?.records ?? {};
        expect(Object.keys(records)).toEqual([legacyKey]);
        expect(records[legacyKey]).toMatchObject({
          apiKey: 'gw_new_url_0008',
          baseUrlAtSave: MOVED_URL,
        });
      } finally {
        target.dispose();
      }
    });

    it('serves create-only seeds through the custody queue: whole documents only, never over a held copy, and never after a family clear', async () => {
      const target = await subject();
      try {
        const seeded: ModelGatewayDocument = {
          version: 2,
          records: {
            [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]: {
              accountId: ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              apiKey: 'gw_seeded_key_0009',
              baseUrlAtSave: GATEWAY_URL,
              updatedAt: '2026-12-18T00:00:00.000Z',
              validated: true,
              gatewayId: LITELLM_ID,
            },
          },
        };
        const denied = { kind: 'blocked', reason: 'denied' };
        // Main's ownerless v1 file is never seeded, even with a well-formed
        // records map: the version alone refuses it.
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({ version: 1, records: {} }),
          ),
        ).resolves.toEqual(denied);
        // Nor is anything not whole: one malformed record refuses the file.
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({
              version: 2,
              records: { x: { accountId: ACCOUNT_ID } },
            }),
          ),
        ).resolves.toEqual(denied);
        await expect(
          seed(
            target,
            'local-model-gateway',
            '{"version":1,"organizationId":"x"}',
          ),
        ).resolves.toEqual(denied);
        expect(await target.accountDocument()).toBeNull();
        // The seed path serves nothing but its import.
        const authority = seedOf(target, 'model-gateway');
        await expect(
          authority.resolve(MODEL_GATEWAY_CUSTODY_PURPOSE),
        ).resolves.toEqual(denied);
        await expect(authority.clear()).resolves.toEqual(denied);
        // A seed fenced to another file is stale; then the import commits.
        target.legacy.account = 'cipher:another file';
        await expect(
          authority.importIfAbsent({
            source: identity,
            legacyGeneration: generation('cipher:main file'),
            material: Buffer.from(JSON.stringify(seeded)),
          }),
        ).resolves.toEqual({ kind: 'absent', reason: 'stale' });
        await expect(
          seed(target, 'model-gateway', JSON.stringify(seeded)),
        ).resolves.toEqual({ kind: 'committed' });
        expect(target.changes).toEqual([{ family: 'model-gateway' }]);
        await expect(
          seed(target, 'local-model-gateway', deviceDocument()),
        ).resolves.toEqual({ kind: 'committed' });
        // Read back as seeded, its newest key's version as the high-water mark.
        const seededVersion = '2026-12-18T00:00:00.000Z';
        expect(await target.accountDocument()).toEqual({
          ...seeded,
          lastCredentialVersion: seededVersion,
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_seeded_key_0009');
        // A held copy is never overwritten, whatever main's file says now.
        const replaced = {
          ...seeded,
          records: Object.fromEntries(
            Object.entries(seeded.records).map(([key, record]) => [
              key,
              { ...record, apiKey: 'gw_replaced_0009' },
            ]),
          ),
        };
        await expect(
          seed(target, 'model-gateway', JSON.stringify(replaced)),
        ).resolves.toEqual({ kind: 'unchanged' });
        // A custody clear of the last key writes an empty document that
        // keeps the cleared key's version: still a held copy, so a later seed
        // changes nothing.
        await expect(
          target.custody.clear({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual({ kind: 'cleared' });
        const cleared = {
          version: 2,
          records: {},
          lastCredentialVersion: seededVersion,
        };
        expect(await target.accountDocument()).toEqual(cleared);
        await expect(
          seed(target, 'model-gateway', JSON.stringify(seeded)),
        ).resolves.toEqual({ kind: 'unchanged' });
        expect(await target.accountDocument()).toEqual(cleared);
        // After a family clear the family stays cleared until a set.
        await expect(target.raw.device.clear()).resolves.toEqual({
          kind: 'committed',
        });
        await expect(
          seed(target, 'local-model-gateway', deviceDocument()),
        ).resolves.toEqual({ kind: 'absent', reason: 'stale' });
        expect(await target.deviceDocument()).toBeNull();
      } finally {
        target.dispose();
      }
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
          records: {
            [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]: {
              accountId: ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              apiKey: 'gw_unconfirmed_seed_0042',
              baseUrlAtSave: GATEWAY_URL,
              updatedAt: '2026-12-18T00:00:00.000Z',
              gatewayId: LITELLM_ID,
            },
          },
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
          expect(fault.commitThenThrow).toBe(false);
          // It may have committed: a subscriber re-reads.
          expect(target.changes).toEqual([{ family }]);
        }
        // The account copy is held unconfirmed: its reads fail closed.
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'storageUnavailable' });
        // A refused seed changed nothing, so it announces nothing.
        target.changes.length = 0;
        await expect(
          seed(target, 'model-gateway', '{"version":1,"records":{}}'),
        ).resolves.toEqual({ kind: 'blocked', reason: 'denied' });
        expect(target.changes).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('queues a seed and a save on one queue: a seed that lands first is kept by the save, never overwritten', async () => {
      const target = await subject();
      try {
        const seeded: ModelGatewayDocument = {
          version: 2,
          records: {
            [modelGatewayCredentialKey(OTHER_ACCOUNT_ID, ORGANIZATION_ID)]: {
              accountId: OTHER_ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              apiKey: 'gw_other_account_0010',
              baseUrlAtSave: GATEWAY_URL,
              updatedAt: '2026-12-18T00:00:00.000Z',
            },
          },
        };
        const seeding = seed(target, 'model-gateway', JSON.stringify(seeded));
        const saving = target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_racing_save_0010',
        });
        await expect(seeding).resolves.toEqual({ kind: 'committed' });
        await expect(saving).resolves.toEqual({ kind: 'saved' });
        const records = (await target.accountDocument())?.records ?? {};
        expect(
          Object.values(records)
            .map((record) => record.apiKey)
            .sort(),
        ).toEqual(['gw_other_account_0010', 'gw_racing_save_0010']);
      } finally {
        target.dispose();
      }
    });

    // The CAN-10593 shape (#14963): a save or clear queued behind a parked
    // seed lands afterwards, and the seed never overwrites it.
    it('lands a save or clear queued behind a parked seed after it, and the seed never overwrites either', async () => {
      for (const after of ['save', 'clear'] as const) {
        let parked = (): void => undefined;
        const atImport = new Promise<void>((resolve) => {
          parked = resolve;
        });
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let imports = 0;
        const target = await subject({
          beforeAccountImport: async () => {
            imports += 1;
            if (imports !== 1) return;
            parked();
            await held;
          },
        });
        try {
          const seededText = JSON.stringify({
            version: 2,
            records: {
              [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]: {
                accountId: ACCOUNT_ID,
                organizationId: ORGANIZATION_ID,
                apiKey: 'gw_parked_seed_0013',
                baseUrlAtSave: GATEWAY_URL,
                updatedAt: '2026-12-18T00:00:00.000Z',
                gatewayId: LITELLM_ID,
              },
            },
          });
          const seeding = seed(target, 'model-gateway', seededText);
          await atImport;
          let settled = false;
          const outcome = (
            after === 'save'
              ? target.custody.save({
                  organizationId: ORGANIZATION_ID,
                  gatewayId: LITELLM_ID,
                  baseUrlAtSave: GATEWAY_URL,
                  apiKey: 'gw_queued_save_0013',
                })
              : target.custody.clear({
                  organizationId: ORGANIZATION_ID,
                  gatewayId: LITELLM_ID,
                })
          ).finally(() => {
            settled = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(settled).toBe(false);
          release();
          await expect(seeding).resolves.toEqual({ kind: 'committed' });
          await expect(outcome).resolves.toEqual({
            kind: after === 'save' ? 'saved' : 'cleared',
          });
          const keys = async (): Promise<string[]> =>
            Object.values((await target.accountDocument())?.records ?? {}).map(
              (record) => record.apiKey,
            );
          expect(await keys()).toEqual(
            after === 'save' ? ['gw_queued_save_0013'] : [],
          );
          // The seed's later retry keeps the save or the clear.
          await expect(
            seed(target, 'model-gateway', seededText),
          ).resolves.toEqual({ kind: 'unchanged' });
          expect(await keys()).toEqual(
            after === 'save' ? ['gw_queued_save_0013'] : [],
          );
        } finally {
          release();
          target.dispose();
        }
      }
    });

    it('holds a seed behind a save that already read the document, so the save never overwrites a committed seed', async () => {
      let paused = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        paused = resolve;
      });
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      const target = await subject({
        afterAccountRead: async () => {
          reads += 1;
          if (reads !== 1) return;
          paused();
          await gate;
        },
      });
      try {
        const saving = target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_paused_save_0012',
        });
        await reached;
        const seeding = seed(
          target,
          'model-gateway',
          JSON.stringify({
            version: 2,
            records: {
              [modelGatewayCredentialKey(OTHER_ACCOUNT_ID, ORGANIZATION_ID)]: {
                accountId: OTHER_ACCOUNT_ID,
                organizationId: ORGANIZATION_ID,
                apiKey: 'gw_seeded_meanwhile_0012',
                baseUrlAtSave: GATEWAY_URL,
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
            },
          }),
        );
        // Give an unqueued seed every chance to commit during the pause.
        await new Promise((resolve) => setTimeout(resolve, 50));
        release();
        await expect(saving).resolves.toEqual({ kind: 'saved' });
        // The save committed first, so the create-only seed changes nothing.
        await expect(seeding).resolves.toEqual({ kind: 'unchanged' });
        expect(
          Object.values((await target.accountDocument())?.records ?? {}).map(
            (record) => record.apiKey,
          ),
        ).toEqual(['gw_paused_save_0012']);
      } finally {
        release();
        target.dispose();
      }
    });

    it('writes through its own custody put, never the owned family set: the set is refused, a family clear is written over, and a seed stays out after', async () => {
      const target = await subject();
      try {
        const saved = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
        };
        // No main file exists, yet the save commits: it never needed the set.
        await expect(
          target.custody.save({ ...saved, apiKey: 'gw_custody_put_0014' }),
        ).resolves.toEqual({ kind: 'saved' });
        const before = await target.accountDocument();
        // The family set is fenced to main's file, so here it's refused.
        for (const raw of [target.raw.account, target.raw.device])
          await expect(
            raw.set({
              source: identity,
              legacyGeneration: generation('cipher:no main file'),
              material: Buffer.from('{"version":2,"records":{}}'),
            }),
          ).resolves.toEqual({ kind: 'absent', reason: 'stale' });
        expect(await target.accountDocument()).toEqual(before);
        // After a family clear, the custody's put still writes the document.
        await expect(target.raw.account.clear()).resolves.toEqual({
          kind: 'committed',
        });
        expect(await target.accountDocument()).toBeNull();
        await expect(
          target.custody.save({ ...saved, apiKey: 'gw_after_clear_0014' }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_after_clear_0014');
        // The custody's copy is held: a create-only seed changes nothing.
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({ version: 2, records: {} }),
          ),
        ).resolves.toEqual({ kind: 'unchanged' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_after_clear_0014');
      } finally {
        target.dispose();
      }
    });

    it("leases an account key as main's send path selects it: a staged key never while another URL is routed", async () => {
      const target = await subject();
      // An admin may save a key for a URL no policy routes.
      target.cloud.record = entry({ role: 'ADMIN' });
      try {
        await target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_routed_key_0015',
        });
        target.clock.now += 1000;
        await target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: MOVED_URL,
          apiKey: 'gw_staged_key_0015',
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_routed_key_0015');
        // The staged key's endpoint has no route.
        await expect(
          lease(target, ORGANIZATION_ID, MOVED_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
        // Without any configured route, main's send path takes the active
        // slot's key, only at the URL it was saved for: the staged key stays
        // out.
        target.cloud.record = entry({ role: 'ADMIN', policies: [] });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_routed_key_0015');
        for (const gatewayId of [LITELLM_ID, undefined])
          await expect(
            lease(target, ORGANIZATION_ID, MOVED_URL, gatewayId),
          ).resolves.toEqual({ kind: 'missing' });
        // A member reaches no slot without a route at all.
        target.cloud.record = entry({ role: 'MEMBER', policies: [] });
        for (const url of [GATEWAY_URL, MOVED_URL])
          await expect(
            lease(target, ORGANIZATION_ID, url, LITELLM_ID),
          ).resolves.toEqual({ kind: 'missing' });
        // Once the gateway routes the new URL, the staged key is the one sent.
        target.cloud.record = entry({
          role: 'ADMIN',
          policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }],
        });
        expect(
          value(await lease(target, ORGANIZATION_ID, MOVED_URL, LITELLM_ID)),
        ).toBe('gw_staged_key_0015');
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
      } finally {
        target.dispose();
      }
    });

    it("never leases the previous account's key when the account switches while a lease reads the vault: it answers for the owner read after the vault", async () => {
      const during: { account: (() => void) | null } = { account: null };
      const target = await subject({
        afterAccountRead: () => {
          const run = during.account;
          during.account = null;
          run?.();
          return Promise.resolve();
        },
      });
      try {
        await target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_previous_account_0016',
        });
        const missing = { kind: 'missing' };
        for (const next of [
          // Signed out, replaced by another account, or the route moved.
          null,
          entry({ accountId: OTHER_ACCOUNT_ID }),
          entry({ policies: [{ gatewayId: LITELLM_ID, baseUrl: MOVED_URL }] }),
        ]) {
          target.cloud.record = entry();
          during.account = (): void => {
            target.cloud.record = next;
          };
          // Signed out, any organization may be the device gateway's: G-1b's.
          await expect(
            lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
          ).resolves.toEqual(next === null ? { kind: 'notServed' } : missing);
          expect(during.account).toBeNull();
          // A caller that names its account learns it changed.
          target.cloud.record = entry();
          during.account = (): void => {
            target.cloud.record = next;
          };
          await expect(
            target.custody.lease({
              expectedAccountId: ACCOUNT_ID,
              organizationId: ORGANIZATION_ID,
              gatewayId: LITELLM_ID,
              baseUrl: GATEWAY_URL,
            }),
          ).resolves.toEqual(
            next?.accountId === ACCOUNT_ID
              ? missing
              : { kind: 'accountChanged' },
          );
        }
        target.cloud.record = entry();
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_previous_account_0016');
      } finally {
        target.dispose();
      }
    });

    it("binds a save to the gateway it was authorized for, and a lease to the default it reads after the vault: a default moved to another gateway at the same URL answers accountChanged to the save and the new default's own key to the lease", async () => {
      const during: { account: (() => void) | null } = { account: null };
      const target = await subject({
        afterAccountRead: () => {
          const run = during.account;
          during.account = null;
          run?.();
          return Promise.resolve();
        },
      });
      const both = [
        { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
        { gatewayId: LITELLM_2_ID, baseUrl: GATEWAY_URL },
      ];
      // Both defaults share the legacy [account, organization] slot key.
      const firstDefault = entry({ policies: both });
      const secondDefault = entry({ policies: [...both].reverse() });
      try {
        target.cloud.record = firstDefault;
        const save = (
          apiKey: string,
          gatewayId?: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            ...(gatewayId ? { gatewayId } : {}),
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
          });
        await expect(save('gw_default_a_0022')).resolves.toEqual({
          kind: 'saved',
        });
        await expect(save('gw_other_b_0022', LITELLM_2_ID)).resolves.toEqual({
          kind: 'saved',
        });
        const authorized = await target.custody.authorize({
          organizationId: ORGANIZATION_ID,
          baseUrl: GATEWAY_URL,
        });
        expect(authorized).toMatchObject({
          kind: 'authorized',
          slotKey: modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID),
          gatewayId: LITELLM_ID,
        });
        if (authorized.kind !== 'authorized') throw new Error('unreachable');
        // The default moves between the authorization and the save.
        const before = await target.accountDocument();
        target.cloud.record = secondDefault;
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_probed_for_a_0022',
            authorized,
          }),
        ).resolves.toEqual({ kind: 'accountChanged' });
        expect(await target.accountDocument()).toEqual(before);
        // The default moves while a lease reads the vault: the lease answers
        // for the default it reads after the vault, never the old one's key.
        target.cloud.record = firstDefault;
        during.account = (): void => {
          target.cloud.record = secondDefault;
        };
        expect(value(await lease(target, ORGANIZATION_ID, GATEWAY_URL))).toBe(
          'gw_other_b_0022',
        );
        expect(during.account).toBeNull();
        // Read again, the new default's own key is the one leased.
        expect(value(await lease(target, ORGANIZATION_ID, GATEWAY_URL))).toBe(
          'gw_other_b_0022',
        );
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_default_a_0022');
      } finally {
        target.dispose();
      }
    });

    it('decides every owner-reading operation from the owner read after its vault read: a change during a read answers exactly as if it had landed before the call', async () => {
      const changes: readonly {
        readonly name: string;
        readonly before: CloudAccountRecord | null;
        readonly after: CloudAccountRecord | null;
      }[] = [
        { name: 'sign-out', before: RACE_STATES.base, after: null },
        {
          name: 'account switch',
          before: RACE_STATES.base,
          after: RACE_STATES.other,
        },
        {
          name: 'route moved',
          before: RACE_STATES.base,
          after: RACE_STATES.moved,
        },
        {
          name: 'route restored',
          before: RACE_STATES.moved,
          after: RACE_STATES.base,
        },
        {
          name: 'team default A to B',
          before: RACE_STATES.base,
          after: RACE_STATES.teamSwapped,
        },
        {
          name: 'team default B to A',
          before: RACE_STATES.teamSwapped,
          after: RACE_STATES.base,
        },
        {
          name: 'Personal default A to B',
          before: RACE_STATES.base,
          after: RACE_STATES.personalSwapped,
        },
        {
          name: 'Personal default B to A',
          before: RACE_STATES.personalSwapped,
          after: RACE_STATES.base,
        },
        {
          name: 'team gateway B removed',
          before: RACE_STATES.base,
          after: RACE_STATES.teamBRemoved,
        },
        {
          name: 'team gateway B restored',
          before: RACE_STATES.teamBRemoved,
          after: RACE_STATES.base,
        },
        { name: 'sign-in', before: null, after: RACE_STATES.base },
      ];
      interface Given {
        /** The grant authorized before the change, as a probe would hold it. */
        readonly grants: ReadonlyMap<string, ModelGatewayAuthorization>;
      }
      const urlOf = (organizationId: string): string =>
        organizationId === ORGANIZATION_ID ? GATEWAY_URL : DEVICE_URL;
      const organizations = [
        ORGANIZATION_ID,
        PERSONAL_ORGANIZATION_ID,
        DEVICE_ORGANIZATION_ID,
      ];
      const endpointFingerprint = gatewayUrlFingerprint(GATEWAY_URL);
      if (endpointFingerprint === null) throw new Error('No fingerprint');
      const calls: Record<
        string,
        {
          /** The documents the operation reads: each is a race point. */
          readonly reads: readonly 'account'[];
          /** False for a read, which changes no document. */
          readonly writes: boolean;
          readonly run: (target: Subject, given: Given) => Promise<unknown>;
        }
      > = {};
      for (const organizationId of organizations) {
        const where =
          organizationId === ORGANIZATION_ID
            ? 'team'
            : organizationId === PERSONAL_ORGANIZATION_ID
              ? 'Personal'
              : 'device';
        // Reads no document: the owner read is its only one.
        calls[`authorize ${where}`] = {
          reads: [],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.authorize({
              organizationId,
              baseUrl: urlOf(organizationId),
            }),
        };
        calls[`save ${where} with its grant`] = {
          reads: ['account'],
          writes: true,
          run: (target, given): Promise<unknown> => {
            const authorized = given.grants.get(organizationId);
            return target.custody.save({
              organizationId,
              baseUrlAtSave: urlOf(organizationId),
              apiKey: 'gw_race_saved_0030',
              ...(authorized && { authorized }),
            });
          },
        };
        calls[`clear ${where}`] = {
          reads: ['account'],
          writes: true,
          run: (target): Promise<unknown> =>
            target.custody.clear({ organizationId }),
        };
        calls[`status ${where}`] = {
          reads: ['account'],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.status({ organizationId }),
        };
        calls[`lease ${where}`] = {
          reads: ['account'],
          writes: false,
          run: (target): Promise<unknown> =>
            lease(target, organizationId, urlOf(organizationId)),
        };
      }
      calls['save team without a grant'] = {
        reads: ['account'],
        writes: true,
        run: (target): Promise<unknown> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_race_saved_0030',
          }),
      };
      calls.clearForEndpoint = {
        reads: ['account'],
        writes: true,
        run: (target): Promise<unknown> =>
          target.custody.clearForEndpoint({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            baseUrlFingerprint: endpointFingerprint,
            gatewayId: LITELLM_ID,
          }),
      };
      calls.clearForRemovedGateway = {
        reads: ['account'],
        writes: true,
        run: (target): Promise<unknown> =>
          target.custody.clearForRemovedGateway({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_2_ID,
          }),
      };
      calls.claimLegacy = {
        reads: ['account'],
        writes: true,
        run: (target): Promise<unknown> => target.custody.claimLegacy({}),
      };
      const outcomes = new Map<string, unknown>();
      const snapshot = async (
        target: Subject,
        cell: string,
        result: unknown,
      ): Promise<unknown> => ({
        cell,
        result,
        account: await target.accountDocument(),
        device: await target.deviceDocument(),
        changes: [...target.changes],
      });
      interface Hooked {
        readonly target: Subject;
        readonly during: { account: (() => void) | null };
      }
      /** A prepared subject whose next account read runs `during`. */
      async function hooked(): Promise<Hooked> {
        const during: Hooked['during'] = { account: null };
        const target = await subject({
          afterAccountRead: () => {
            const run = during.account;
            during.account = null;
            run?.();
            return Promise.resolve();
          },
        });
        try {
          await prepareRace(target);
          return { target, during };
        } catch (error) {
          target.dispose();
          throw error;
        }
      }
      // A read changes no document, so one subject serves every read cell,
      // as the twin and as the raced call; it is checked untouched after.
      const reader = await hooked();
      try {
        const untouched = await snapshot(reader.target, 'reader', null);
        for (const change of changes)
          for (const [name, call] of Object.entries(calls)) {
            // The twin: the same call with the change landed before it.
            const twin = call.writes ? await hooked() : reader;
            try {
              twin.target.cloud.record = change.before;
              const grants = new Map<string, ModelGatewayAuthorization>();
              for (const organizationId of organizations) {
                const authorized = await twin.target.custody.authorize({
                  organizationId,
                  baseUrl: urlOf(organizationId),
                });
                if (authorized.kind === 'authorized')
                  grants.set(organizationId, {
                    accountId: authorized.accountId,
                    slotKey: authorized.slotKey,
                    gatewayId: authorized.gatewayId,
                  });
              }
              const given = { grants };
              twin.target.cloud.record = change.after;
              const cell = `${change.name} / ${name}`;
              const expected = await snapshot(
                twin.target,
                cell,
                await call.run(twin.target, given),
              );
              for (const read of call.reads) {
                const raced = call.writes ? await hooked() : reader;
                try {
                  raced.target.cloud.record = change.before;
                  raced.during[read] = (): void => {
                    raced.target.cloud.record = change.after;
                  };
                  const result = await call.run(raced.target, given);
                  expect(raced.during[read]).toBeNull();
                  expect(await snapshot(raced.target, cell, result)).toEqual(
                    expected,
                  );
                  outcomes.set(cell, result);
                } finally {
                  if (raced !== reader) raced.target.dispose();
                }
              }
            } finally {
              if (twin !== reader) twin.target.dispose();
            }
          }
        expect(await snapshot(reader.target, 'reader', null)).toEqual(
          untouched,
        );
      } finally {
        reader.target.dispose();
      }
      // A few cells, spelled out.
      for (const cell of ['account switch', 'route moved'])
        expect(outcomes.get(`${cell} / lease team`)).toEqual({
          kind: 'missing',
        });
      // Signed out, any organization may be the device gateway's: G-1b's.
      expect(outcomes.get('sign-out / lease team')).toEqual({
        kind: 'notServed',
      });
      // The device gateway's id: refused once a Personal organization is
      // named, and G-1b's (notServed) once signed out.
      expect(outcomes.get('sign-in / lease device')).toEqual({
        kind: 'missing',
      });
      expect(outcomes.get('sign-out / lease device')).toEqual({
        kind: 'notServed',
      });
      // A save the account authorized and probed keeps its account answer.
      expect(outcomes.get('sign-out / save team with its grant')).toEqual({
        kind: 'accountChanged',
      });
      expect(outcomes.get('sign-out / save team without a grant')).toEqual({
        kind: 'notServed',
      });
      // The account reports each gateway's URL fingerprint, so the ID-scoped
      // clears reach their deletion: the owner read after the vault decides.
      expect(outcomes.get('route moved / clearForEndpoint')).toEqual({
        kind: 'ok',
        deleted: true,
      });
      expect(outcomes.get('route restored / clearForEndpoint')).toEqual({
        kind: 'ok',
        deleted: false,
      });
      expect(
        outcomes.get('team gateway B removed / clearForRemovedGateway'),
      ).toEqual({ kind: 'ok', deleted: true });
      expect(
        outcomes.get('team gateway B restored / clearForRemovedGateway'),
      ).toEqual({ kind: 'ok', deleted: false });
      expect(
        outcomes.get('team default A to B / save team with its grant'),
      ).toEqual({ kind: 'accountChanged' });
      expect(
        outcomes.get('team default A to B / save team without a grant'),
      ).toEqual({ kind: 'saved' });
      expect(outcomes.get('team default A to B / lease team')).toMatchObject({
        kind: 'available',
        value: 'gw_race_team_b_0030',
      });
    }, 600_000);

    it('names the routed gateway preset for the save probe, only at the URL the gateway is routed at', async () => {
      const target = await subject();
      target.cloud.record = entry({
        role: 'ADMIN',
        policies: [
          {
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            gatewayKind: 'ibm-bob',
          },
        ],
      });
      try {
        const authorize = (
          baseUrl: string,
          organizationId = ORGANIZATION_ID,
          // Null omits the gateway id (undefined would take the default).
          gatewayId: string | null = LITELLM_ID,
        ): ReturnType<ModelGatewayCustody['authorize']> =>
          target.custody.authorize({
            organizationId,
            baseUrl,
            ...(gatewayId === null ? {} : { gatewayId }),
          });
        await expect(authorize(GATEWAY_URL)).resolves.toMatchObject({
          kind: 'authorized',
          gatewayKind: 'ibm-bob',
        });
        // The default, unnamed, is the same gateway.
        await expect(
          target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
          }),
        ).resolves.toMatchObject({
          kind: 'authorized',
          gatewayId: LITELLM_ID,
          gatewayKind: 'ibm-bob',
        });
        // Another URL than the routed one names no preset.
        await expect(authorize(MOVED_URL)).resolves.not.toHaveProperty(
          'gatewayKind',
        );
        // Signed out, the device gateway's preset is G-1b's to name.
        target.cloud.record = null;
        await expect(
          authorize(DEVICE_URL, DEVICE_ORGANIZATION_ID, null),
        ).resolves.toEqual({ kind: 'notServed' });
      } finally {
        target.dispose();
      }
    });

    it('never puts a key in a result, event, status or log: only the lease carries it', async () => {
      const target = await subject();
      // An admin, so a save reaches the endpoint check.
      target.cloud.record = entry({ role: 'ADMIN' });
      const logged: unknown[] = [];
      const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
      const spies = methods.map((method) =>
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args);
        }),
      );
      const KEY = 'sk-secretvalue0123456789WXYZ';
      try {
        const outcomes: unknown[] = [];
        outcomes.push(
          await target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: KEY,
          }),
          await target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: 'not a url',
            apiKey: KEY,
          }),
          await target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
          }),
          await target.custody.listGatewayIds({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
          }),
          await target.custody.claimLegacy({}),
        );
        const leased = await lease(
          target,
          ORGANIZATION_ID,
          GATEWAY_URL,
          LITELLM_ID,
        );
        if (leased.kind !== 'available') throw new Error('No lease');
        expect(leased.value).toBe(KEY);
        outcomes.push(
          leased.rejection,
          await target.custody.reject({
            rejection: leased.rejection,
            status: 401,
          }),
          await target.custody.clear({ organizationId: ORGANIZATION_ID }),
        );
        expect(outcomes[1]).toEqual({ kind: 'invalidEndpoint' });
        expect(outcomes[2]).toMatchObject({
          kind: 'ok',
          hasKey: true,
          maskedSuffix: 'sk-…WXYZ',
        });
        // A short key's mask keeps at least as much hidden as it shows.
        for (const [short, mask] of [
          ['ab12', '…'],
          ['sk-ab12', 'sk-…'],
          ['sk-abc123', 'sk-…'],
          ['sk-ab12cd34', 'sk-…cd34'],
        ] as const) {
          await target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: short,
          });
          const status = await target.custody.status({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
          });
          expect(status).toMatchObject({
            kind: 'ok',
            hasKey: true,
            maskedSuffix: mask,
          });
          outcomes.push(status);
        }
        const seen = JSON.stringify([outcomes, target.changes, logged]);
        expect(seen).not.toContain(KEY);
        expect(seen).not.toContain('secretvalue');
        expect(logged).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
        target.dispose();
      }
    });
  });
}
