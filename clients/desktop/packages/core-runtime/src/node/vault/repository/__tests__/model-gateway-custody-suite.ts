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
  VAULT_FAMILY_EXECUTION_PURPOSE,
  vaultFamilyJournalSlot,
  type DaemonVaultFamilyRow,
} from '../../families';
import { vaultFamilySeedServed } from '../../family-seed-module';
import type { VaultFamilyAuthority } from '../../github-credential-authority';
import {
  encodeLocalModelGatewayDocument,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  parseLocalModelGatewayDocument,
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

/*
 * CAN-10597 (G-1): the daemon's gateway key custody over the two reserved
 * owned families, composed active by the test as G-2 will ship them, over a
 * real vault store and journaled authorities. Registered as a fixture of the
 * vault conformance golden, which calls it.
 */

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

export interface Subject {
  readonly custody: ModelGatewayCustody;
  /**
   * The daemon's Cloud account; null when signed out (inactive). `read`,
   * when set, answers the account read instead: a failure, or an Error the
   * read throws.
   */
  readonly cloud: {
    record: CloudAccountRecord | null;
    read?: CloudAccountAuthorityRead | Error;
  };
  /** Main's legacy files: their bytes, null when gone, an Error when unreadable. */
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
    /** Runs after the custody's read of the account document returns. */
    readonly afterAccountRead?: () => Promise<void>;
    /** Runs after the custody's put of the account document returns. */
    readonly afterAccountWrite?: () => Promise<void>;
    /** Runs after the custody's read of the device document returns. */
    readonly afterDeviceRead?: () => Promise<void>;
    /** Runs after the custody's put of the device document returns. */
    readonly afterDeviceWrite?: () => Promise<void>;
    /** Runs inside the account family's import, before its write. */
    readonly beforeAccountImport?: () => Promise<void>;
    /** The vault store's fault hooks. */
    readonly faults?: VaultStoreFaults;
    /** The device gateway id minted before its first write. */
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
  ): ModelGatewayCustodyFamily {
    const journal = reader.openFamilyJournal(row.family);
    if (!journal) throw new Error('No custody journal');
    // Issued once, as the daemon vault issues them: the family shares both.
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
  const { afterDeviceRead, afterDeviceWrite } = options;
  const device = {
    ...composedDevice,
    put: {
      put: async (
        material: Uint8Array,
      ): ReturnType<ModelGatewayCustodyFamily['put']['put']> => {
        const put = await composedDevice.put.put(material);
        await afterDeviceWrite?.();
        return put;
      },
    },
    authority: {
      ...composedDevice.authority,
      resolve: async (
        purpose: string,
      ): ReturnType<VaultFamilyAuthority['resolve']> => {
        const read = await composedDevice.authority.resolve(purpose);
        await afterDeviceRead?.();
        return read;
      },
    },
  };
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

/** Seeds a family from main's legacy file text, as main's seed does. */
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

/*
 * The owner-race goldens' world: a team organization with two gateways at
 * one URL, a Personal organization with two gateways at the device URL, and
 * a device gateway, each holding keys.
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
const RACE_DEVICE_KEY = 'dev_race_device_key_0030';
/** A re-probe key's egress sources, where a test pins only the key. */
const ANY_EGRESS: unknown = expect.anything();

/** Saves the race world's keys; returns the device config revision. */
async function prepareRace(target: Subject): Promise<string> {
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
  // Older than the device key: an adoption into Personal A replaces it.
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
  target.cloud.record = null;
  const updated = await target.custody.updateDevice({
    expectedOrganizationId: DEVICE_ORGANIZATION_ID,
    expectedRevision: 'absent',
    baseUrl: DEVICE_URL,
  });
  if (updated.kind !== 'ok') throw new Error('No device config');
  await saved({
    organizationId: DEVICE_ORGANIZATION_ID,
    baseUrlAtSave: DEVICE_URL,
    apiKey: RACE_DEVICE_KEY,
  });
  return updated.gateway.revision;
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
        await expect(target.custody.readDevice()).resolves.toEqual(notServed);
        await expect(
          target.custody.status({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual(notServed);
        expect(await target.accountDocument()).toBeNull();
        expect(target.changes).toEqual([]);
      } finally {
        target.dispose();
      }
    });

    it('keeps account and device keys apart: each family holds only its own, and the device gateway serves only while the account names no Personal organization', async () => {
      const target = await subject();
      try {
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
        // The device gateway's id is minted, and its key refused, while an
        // account names a Personal organization.
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
          organizationId: DEVICE_ORGANIZATION_ID,
          gateway: null,
          revision: 'absent',
        });
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_device_key_0001',
          }),
        ).resolves.toEqual({ kind: 'outsideAccountPolicy' });
        // Reads write nothing: the device family stays unwritten.
        expect(await target.deviceDocument()).toBeNull();
        // Signed out: the device gateway takes its key.
        target.cloud.record = null;
        await expect(
          target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: 'absent',
            baseUrl: DEVICE_URL,
          }),
        ).resolves.toMatchObject({
          kind: 'ok',
          gateway: { organizationId: DEVICE_ORGANIZATION_ID },
        });
        await expect(
          target.custody.save({
            expectedAccountId: null,
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_device_key_0001',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_device_key_0001');
        // Each document holds only its own keys.
        const accountDocument = await target.accountDocument();
        expect(Object.values(accountDocument?.records ?? {})).toEqual([
          expect.objectContaining({
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            apiKey: 'gw_account_key_0001',
            gatewayId: LITELLM_ID,
          }),
        ]);
        expect(await target.deviceDocument()).toMatchObject({
          organizationId: DEVICE_ORGANIZATION_ID,
          credentials: {
            [DEVICE_URL]: { apiKey: 'dev_device_key_0001' },
          },
        });
        expect(JSON.stringify(accountDocument)).not.toContain('dev_device');
        expect(JSON.stringify(await target.deviceDocument())).not.toContain(
          'gw_account',
        );
        // A device-scoped clear never touches the account's keys.
        await expect(
          target.custody.clear({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).resolves.toEqual({ kind: 'cleared' });
        expect(await target.accountDocument()).toEqual(accountDocument);
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
          endpointHosts: ['device.example.test'],
        });
      } finally {
        target.dispose();
      }
    });

    it('keeps the device record across sign-out and account replacement, and serves it again once signed out', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_device_key_0002',
        });
        await expect(
          target.custody.recordConflictNotice({
            accountId: ACCOUNT_ID,
            revision: 'rev-1',
          }),
        ).resolves.toEqual({ kind: 'ok', recorded: true });
        await expect(
          target.custody.recordConflictNotice({
            accountId: ACCOUNT_ID,
            revision: 'rev-1',
          }),
        ).resolves.toEqual({ kind: 'ok', recorded: false });
        await target.custody.recordKeptAccountChoice({
          accountId: ACCOUNT_ID,
          revision: 'rev-1',
        });
        const before = await target.deviceDocument();
        // Sign in, switch accounts, sign out: nothing touches the device.
        target.cloud.record = entry();
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual({ kind: 'missing' });
        target.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
        await expect(
          target.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).resolves.toMatchObject({ kind: 'ok', hasKey: false });
        target.cloud.record = null;
        expect(await target.deviceDocument()).toEqual(before);
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_device_key_0002');
        await expect(
          target.custody.readKeptAccountChoice({ accountId: ACCOUNT_ID }),
        ).resolves.toEqual({ kind: 'ok', revision: 'rev-1' });
        // A guest account (no Personal organization) uses the device gateway.
        target.cloud.record = entry({ personal: false });
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_device_key_0002');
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
        // The device gateway's rejection is exact the same way.
        target.cloud.record = null;
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_first_key_0004',
        });
        const device = await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL);
        if (device.kind !== 'available') throw new Error('No device lease');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_second_key_0004',
        });
        await expect(
          target.custody.reject({ rejection: device.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'stale' });
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_second_key_0004');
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

    it("names legacy keys by the caller's defaults only for organizations the account's record holds (CAN-10598 G-2c)", async () => {
      const target = await subject();
      const FOREIGN_ORGANIZATION_ID = '99999999-9999-4999-8999-999999999999';
      try {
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
        await expect(
          seed(
            target,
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
        ).resolves.toMatchObject({ kind: 'committed' });
        await expect(
          target.custody.claimLegacy({
            expectedAccountId: ACCOUNT_ID,
            defaults: [ORGANIZATION_ID, FOREIGN_ORGANIZATION_ID].map(
              (organizationId) => ({
                organizationId,
                gatewayId: LITELLM_2_ID,
                baseUrlFingerprint: fingerprint,
              }),
            ),
          }),
        ).resolves.toEqual({ kind: 'ok', changed: true });
        const records = (await target.accountDocument())?.records ?? {};
        // The caller's default, not the record's, for a held organization.
        expect(records[legacyOf(ORGANIZATION_ID)]).toMatchObject({
          gatewayId: LITELLM_2_ID,
        });
        expect(records[legacyOf(FOREIGN_ORGANIZATION_ID)]).not.toHaveProperty(
          'gatewayId',
        );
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
        // The device's clears: its key clear, and the whole-record clear.
        target.cloud.record = null;
        const device = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
        };
        const configure = async (): Promise<string> => {
          const updated = await target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: 'absent',
            baseUrl: DEVICE_URL,
          });
          if (updated.kind !== 'ok') throw new Error('No device config');
          return updated.gateway.revision;
        };
        let revision = await configure();
        for (const clear of [
          (): Promise<unknown> =>
            target.custody.clear({ organizationId: DEVICE_ORGANIZATION_ID }),
          async (): Promise<void> => {
            await target.custody.clearDevice({ expectedRevision: revision });
            revision = await configure();
          },
        ]) {
          await target.custody.save({ ...device, apiKey: 'dev_before_0020' });
          const before = await leased(DEVICE_ORGANIZATION_ID, DEVICE_URL);
          await clear();
          await expect(
            lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
          ).resolves.toEqual({ kind: 'missing' });
          await target.custody.save({ ...device, apiKey: 'dev_after_0020' });
          const after = await leased(DEVICE_ORGANIZATION_ID, DEVICE_URL);
          expect(Date.parse(after.credentialVersion)).toBeGreaterThan(
            Date.parse(before.credentialVersion),
          );
          await expect(
            target.custody.reject({ rejection: before.rejection, status: 401 }),
          ).resolves.toEqual({ kind: 'stale' });
          expect(
            value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
          ).toBe('dev_after_0020');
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
      /** Holds the next device put after it commits, until released. */
      let holdNextDevicePut: (() => Promise<void>) | null = null;
      /** Aborted by the next document read: the abort lands before the put. */
      let abortOnRead: AbortController | null = null;
      const onRead = (): Promise<void> => {
        abortOnRead?.abort();
        abortOnRead = null;
        return Promise.resolve();
      };
      const target = await subject({
        afterAccountRead: onRead,
        afterDeviceRead: onRead,
        afterDeviceWrite: () => {
          const hold = holdNextDevicePut;
          holdNextDevicePut = null;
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
        const deviceRevision = async (): Promise<string> => {
          const read = await target.custody.readDevice();
          if (read.kind !== 'ok') throw new Error('No device record');
          return read.revision;
        };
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
        const deviceKey = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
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
        const signedOut = (): void => {
          target.cloud.record = null;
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
          {
            name: 'device config update',
            method: 'updateDevice',
            prepare: async () => {
              signedOut();
              const expectedRevision = await deviceRevision();
              return (fence) =>
                target.custody.updateDevice(
                  {
                    expectedOrganizationId: DEVICE_ORGANIZATION_ID,
                    expectedRevision,
                    baseUrl: DEVICE_URL,
                  },
                  fence,
                );
            },
            wrote: expect.objectContaining({ kind: 'ok' }),
          },
          {
            name: 'device save',
            method: 'save',
            prepare: () => {
              signedOut();
              return Promise.resolve((fence) =>
                target.custody.save({
                  ...deviceKey,
                  apiKey: 'dev_fence_key_0041',
                  ...fence,
                }),
              );
            },
            wrote: { kind: 'saved' },
          },
          {
            name: 'device 401',
            method: 'reject',
            prepare: async () => {
              signedOut();
              const rejection = await rejectionOf(
                DEVICE_ORGANIZATION_ID,
                DEVICE_URL,
              );
              return (fence) =>
                target.custody.reject({ rejection, status: 401, ...fence });
            },
            wrote: { kind: 'recorded' },
          },
          {
            name: 'device key clear',
            method: 'clear',
            prepare: () => {
              signedOut();
              return Promise.resolve((fence) =>
                target.custody.clear({
                  organizationId: DEVICE_ORGANIZATION_ID,
                  ...fence,
                }),
              );
            },
            wrote: { kind: 'cleared' },
          },
          {
            name: 'conflict notice',
            method: 'recordConflictNotice',
            prepare: async () => {
              const revision = await deviceRevision();
              return (fence) =>
                target.custody.recordConflictNotice({
                  accountId: ACCOUNT_ID,
                  revision,
                  ...fence,
                });
            },
            wrote: { kind: 'ok', recorded: true },
          },
          {
            name: 'kept-account choice',
            method: 'recordKeptAccountChoice',
            prepare: async () => {
              const revision = await deviceRevision();
              return (fence) =>
                target.custody.recordKeptAccountChoice({
                  accountId: ACCOUNT_ID,
                  revision,
                  ...fence,
                });
            },
            wrote: { kind: 'ok' },
          },
          {
            name: 'adoption',
            method: 'adoptDevice',
            prepare: async () => {
              signedOut();
              await saveKey({ ...deviceKey, apiKey: 'dev_fence_adopt_0041' });
              const revision = await deviceRevision();
              signedIn();
              return (fence) =>
                target.custody.adoptDevice({
                  expectedAccountId: ACCOUNT_ID,
                  accountId: ACCOUNT_ID,
                  organizationId: PERSONAL_ORGANIZATION_ID,
                  baseUrl: DEVICE_URL,
                  deviceRevision: revision,
                  ...fence,
                });
            },
            wrote: { kind: 'ok', key: 'adopted', deviceCleared: true },
          },
          {
            name: 'device record clear',
            method: 'clearDevice',
            prepare: async () => {
              signedOut();
              const updated = await target.custody.updateDevice({
                expectedOrganizationId: DEVICE_ORGANIZATION_ID,
                expectedRevision: await deviceRevision(),
                baseUrl: DEVICE_URL,
              });
              if (updated.kind !== 'ok') throw new Error('No device config');
              const expectedRevision = updated.gateway.revision;
              return (fence) =>
                target.custody.clearDevice({ expectedRevision, ...fence });
            },
            wrote: { kind: 'ok', cleared: true },
          },
        ];
        // Every method that isn't a read is a mutation, and is driven here.
        const reads: readonly string[] = [
          'served',
          'authorize',
          'status',
          'lease',
          'listGatewayIds',
          'readDevice',
          'readKeptAccountChoice',
          'onChange',
          'seedFamilies',
          // CAN-10598 (G-2a): the re-probe's key decision stores nothing.
          'probeKey',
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
          holdNextDevicePut = (): Promise<void> => {
            reach();
            return held;
          };
          blockers += 1;
          const blocker = target.custody.recordConflictNotice({
            accountId: 'fence-blocker',
            revision: `blocker-${blockers}`,
          });
          await reached;
          const whileHeld = await documents();
          const queued = new AbortController();
          const waiting = run(fence(queued.signal));
          queued.abort();
          release();
          await expect(blocker).resolves.toEqual({
            kind: 'ok',
            recorded: true,
          });
          await expect(waiting).resolves.toEqual({ kind: 'cancelled' });
          // The blocker announces its own write once its put returns.
          const before = {
            ...whileHeld,
            changes: [
              ...whileHeld.changes,
              { family: 'local-model-gateway' } as const,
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
        // CAN-10598: the re-probe reads the same slot.
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            gatewayId: mixed,
            baseUrl: GATEWAY_URL,
          }),
        ).resolves.toMatchObject({
          kind: 'key',
          apiKey: 'gw_mixed_case_0040',
        });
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
        // The seed takes main's file whole: nothing in it is refused.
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
        // Adoption reads the key by the URL it is filed under, as main's
        // adopt does, and saves the account copy for that URL (CAN-10670,
        // G-4a-1 preview 7 #1 declined): only an edited file holds this.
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
      const target = await subject();
      target.cloud.record = null;
      try {
        await expect(
          seed(
            target,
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
        ).resolves.toMatchObject({ kind: 'committed' });
        const probeKey = (
          input: Partial<Parameters<ModelGatewayCustody['probeKey']>[0]> = {},
        ): ReturnType<ModelGatewayCustody['probeKey']> =>
          target.custody.probeKey({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            ...input,
          });
        for (const baseUrl of [DEVICE_URL, MOVED_URL])
          await expect(probeKey({ baseUrl })).resolves.toEqual({
            kind: 'noKey',
          });
        // A candidate names its own key: the saved record isn't asked.
        await expect(
          probeKey({ apiKey: 'dev_candidate_0042' }),
        ).resolves.toMatchObject({ kind: 'key', apiKey: 'dev_candidate_0042' });
        expect(await target.deviceDocument()).toMatchObject({
          credentials: {
            [DEVICE_URL]: {
              apiKey: 'dev_saved_elsewhere_0042',
              baseUrlAtSave: MOVED_URL,
            },
          },
        });
        // A record saved for the URL still probes.
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_saved_here_0042',
        });
        await expect(probeKey()).resolves.toMatchObject({
          kind: 'key',
          apiKey: 'dev_saved_here_0042',
        });
        // A blank candidate stays blank (the probe's key_required), never
        // the saved key; only an omitted one selects it.
        await expect(probeKey({ apiKey: '' })).resolves.toMatchObject({
          kind: 'key',
          apiKey: '',
        });
        // An account key: never for a URL that names no endpoint, even for
        // an admin, whose slot no URL narrows.
        target.cloud.record = entry({ role: 'ADMIN' });
        await target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_saved_0042',
        });
        const team = { organizationId: ORGANIZATION_ID, gatewayId: LITELLM_ID };
        await expect(
          probeKey({ ...team, baseUrl: GATEWAY_URL }),
        ).resolves.toMatchObject({ kind: 'key', apiKey: 'gw_saved_0042' });
        await expect(
          probeKey({ ...team, baseUrl: GATEWAY_URL, apiKey: '' }),
        ).resolves.toMatchObject({ kind: 'key', apiKey: '' });
        await expect(
          probeKey({ ...team, baseUrl: 'not a url' }),
        ).resolves.toEqual({ kind: 'noKey' });
      } finally {
        target.dispose();
      }
    });

    it('never matches a saved URL by normalizing it again: a key saved at repeated /v1 segments is neither leased nor re-probed at a shorter path on the same origin (CAN-10598)', async () => {
      // The saved URL is already normalized, and normalizing strips one
      // `/v1`: normalized again, `/prefix/v1` reads as `/prefix`.
      const routed = `${GATEWAY_URL}/prefix`;
      const deviceRouted = `${DEVICE_URL}/prefix`;
      const target = await subject();
      target.cloud.record = entry({
        role: 'ADMIN',
        policies: [{ gatewayId: LITELLM_ID, baseUrl: routed }],
      });
      try {
        // The daemon's save hands the custody its once-normalized URL.
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: `${routed}/v1/v1`,
            apiKey: 'gw_saved_deeper_0043',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          Object.values((await target.accountDocument())?.records ?? {}).map(
            (record) => record.baseUrlAtSave,
          ),
        ).toEqual([`${routed}/v1`]);
        const team = { organizationId: ORGANIZATION_ID, gatewayId: LITELLM_ID };
        await expect(
          target.custody.probeKey({ ...team, baseUrl: routed }),
        ).resolves.toEqual({ kind: 'noKey' });
        await expect(
          lease(target, ORGANIZATION_ID, routed, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
        // The device seed normalizes main's URLs once (CAN-10670): a record
        // filed under the shorter path keeps a saved URL one /v1 deeper, and
        // a key filed at the deeper path is found there, as stored.
        target.cloud.record = null;
        const deviceDeeper = `${deviceRouted}/v1`;
        await expect(
          seed(
            target,
            'local-model-gateway',
            deviceDocument({
              config: {
                displayName: null,
                baseUrl: `${deviceDeeper}/v1`,
                kind: 'litellm',
                models: [],
                enabled: true,
                onlyThisGateway: false,
                promptCachePassthrough: true,
              },
              credentials: {
                [deviceRouted]: {
                  apiKey: 'dev_saved_deeper_0043',
                  baseUrlAtSave: `${deviceDeeper}/v1`,
                  updatedAt: '2026-12-18T00:00:00.000Z',
                },
                [`${deviceDeeper}/v1`]: {
                  apiKey: 'dev_saved_as_stored_0043',
                  baseUrlAtSave: `${deviceDeeper}/v1`,
                  updatedAt: '2026-12-18T00:00:00.000Z',
                },
              },
            }),
          ),
        ).resolves.toMatchObject({ kind: 'committed' });
        const seeded = await target.deviceDocument();
        expect(seeded).toMatchObject({
          credentials: {
            [deviceRouted]: { baseUrlAtSave: deviceDeeper },
            [deviceDeeper]: { baseUrlAtSave: deviceDeeper },
          },
        });
        const credentials: unknown =
          typeof seeded === 'object' &&
          seeded !== null &&
          'credentials' in seeded
            ? seeded.credentials
            : null;
        expect(
          typeof credentials === 'object' && credentials !== null
            ? Object.keys(credentials).sort()
            : null,
        ).toEqual([deviceRouted, deviceDeeper].sort());
        const device = { organizationId: DEVICE_ORGANIZATION_ID };
        await expect(
          target.custody.probeKey({ ...device, baseUrl: deviceRouted }),
        ).resolves.toEqual({ kind: 'noKey' });
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, deviceRouted),
        ).resolves.toEqual({ kind: 'missing' });
        // Probed there as stored, with the preset configured there: never
        // at `deviceRouted`, one /v1 shallower.
        await expect(
          target.custody.probeKey({ ...device, baseUrl: deviceDeeper }),
        ).resolves.toMatchObject({
          kind: 'key',
          apiKey: 'dev_saved_as_stored_0043',
          gatewayKind: 'litellm',
          asStored: true,
        });
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, deviceDeeper)),
        ).toBe('dev_saved_as_stored_0043');
      } finally {
        target.dispose();
      }
    });

    it('leases an account key at the URL it was saved for, as stored or as the typed URL normalized once, never re-probes it at the shorter URL the probe would send to, and a 401 there records against that key (CAN-10598)', async () => {
      const routed = `${GATEWAY_URL}/prefix`;
      const target = await subject();
      target.cloud.record = entry({
        role: 'ADMIN',
        policies: [{ gatewayId: LITELLM_ID, baseUrl: routed }],
      });
      try {
        // Typed at `/prefix/v1/v1/v1`: the save handler normalizes it once,
        // the store once more.
        const typedOnce = `${routed}/v1/v1`;
        const stored = `${routed}/v1`;
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: typedOnce,
            apiKey: 'gw_saved_as_stored_0044',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          Object.values((await target.accountDocument())?.records ?? {}).map(
            (record) => record.baseUrlAtSave,
          ),
        ).toEqual([stored]);
        for (const baseUrl of [stored, typedOnce])
          expect(
            value(await lease(target, ORGANIZATION_ID, baseUrl, LITELLM_ID)),
          ).toBe('gw_saved_as_stored_0044');
        // One /v1 fewer or more names another endpoint.
        for (const baseUrl of [routed, `${typedOnce}/v1`])
          await expect(
            lease(target, ORGANIZATION_ID, baseUrl, LITELLM_ID),
          ).resolves.toEqual({ kind: 'missing' });
        // The re-probe sends to its URL normalized once, so `stored` would be
        // probed at `routed`; main's loader never picks the key for
        // `typedOnce`. Neither re-probes it.
        const team = { organizationId: ORGANIZATION_ID, gatewayId: LITELLM_ID };
        for (const baseUrl of [routed, stored, typedOnce])
          await expect(
            target.custody.probeKey({ ...team, baseUrl }),
          ).resolves.toEqual({ kind: 'noKey' });
        const leased = await lease(
          target,
          ORGANIZATION_ID,
          typedOnce,
          LITELLM_ID,
        );
        if (leased.kind !== 'available') throw new Error('No lease');
        await expect(
          target.custody.reject({ rejection: leased.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'recorded' });
        await expect(
          lease(target, ORGANIZATION_ID, stored, LITELLM_ID),
        ).resolves.toEqual({ kind: 'missing' });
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

    it('adopts the device key into the account and clears the device record under one queue, fenced by its revision', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_adopted_key_0011',
        });
        target.cloud.record = entry();
        // Another account than the caller's is unauthorized: nothing moves.
        await expect(
          target.custody.adoptDevice({
            accountId: OTHER_ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: updated.gateway.revision,
          }),
        ).resolves.toEqual({
          kind: 'ok',
          key: 'unauthorized',
          deviceCleared: false,
        });
        // A stale revision moves the key but keeps the newer device edit.
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: 'older',
          }),
        ).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        // The retry answers exists, and clears the device record.
        await expect(
          target.custody.adoptDevice({
            expectedAccountId: ACCOUNT_ID,
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: updated.gateway.revision,
          }),
        ).resolves.toEqual({ kind: 'ok', key: 'exists', deviceCleared: true });
        expect(
          Object.values((await target.accountDocument())?.records ?? {}),
        ).toEqual([
          expect.objectContaining({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            apiKey: 'dev_adopted_key_0011',
            baseUrlAtSave: DEVICE_URL,
          }),
        ]);
        const cleared = await target.deviceDocument();
        expect(cleared).toMatchObject({
          organizationId: DEVICE_ORGANIZATION_ID,
        });
        expect(cleared).toHaveProperty('credentials', {});
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
          gateway: null,
        });
      } finally {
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
      const during: {
        account: (() => void) | null;
        device: (() => void) | null;
      } = { account: null, device: null };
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
          await expect(
            lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
          ).resolves.toEqual(missing);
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
        // A sign-in during the device read moves the device key out of reach.
        target.cloud.record = null;
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_signed_out_key_0016',
        });
        during.device = (): void => {
          target.cloud.record = entry();
        };
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual(missing);
        expect(during.device).toBeNull();
        target.cloud.record = null;
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_signed_out_key_0016');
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

    it('decides an adoption from the owner read after its vault reads: a sign-out or switch during them answers unauthorized, and neither the account copy nor the device clear commits', async () => {
      const during: {
        account: (() => void) | null;
        device: (() => void) | null;
      } = { account: null, device: null };
      const once = (family: 'account' | 'device') => (): Promise<void> => {
        const run = during[family];
        during[family] = null;
        run?.();
        return Promise.resolve();
      };
      const target = await subject({
        afterAccountRead: once('account'),
        afterDeviceRead: once('device'),
      });
      try {
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_fenced_key_0023',
        });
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
          // During the account read, before the copy is written.
          target.cloud.record = entry();
          during.account = (): void => {
            target.cloud.record = next;
          };
          await expect(adopt(DEVICE_URL)).resolves.toEqual(unauthorized);
          expect(during.account).toBeNull();
          expect(await target.accountDocument()).toBeNull();
          expect(await target.deviceDocument()).toEqual(deviceBefore);
        }
        // Undisturbed, the same adoption moves the key and clears the device.
        target.cloud.record = entry();
        await expect(adopt(DEVICE_URL)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_fenced_key_0023');

        // The device gateway again, with no key: an adoption at its own URL
        // would clear it, so only the owner check keeps it.
        target.cloud.record = null;
        const again = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (again.kind !== 'ok') throw new Error('No device config');
        expect(again.gateway.revision).toBe(updated.gateway.revision);
        const keyless = await target.deviceDocument();
        expect(keyless).toMatchObject({ config: { baseUrl: DEVICE_URL } });
        for (const next of switches) {
          // During the device read, before its clear.
          target.cloud.record = entry();
          during.device = (): void => {
            target.cloud.record = next;
          };
          await expect(adopt(DEVICE_URL)).resolves.toEqual(unauthorized);
          expect(during.device).toBeNull();
          expect(await target.deviceDocument()).toEqual(keyless);
        }
        target.cloud.record = entry();
        await expect(adopt(DEVICE_URL)).resolves.toEqual({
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
        readonly revision: string;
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
          readonly reads: readonly ('device' | 'account')[];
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
        calls[`authorize ${where}`] = {
          reads: ['device'],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.authorize({
              organizationId,
              baseUrl: urlOf(organizationId),
            }),
        };
        calls[`save ${where} with its grant`] = {
          reads: ['device', 'account'],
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
          reads: ['device', 'account'],
          writes: true,
          run: (target): Promise<unknown> =>
            target.custody.clear({ organizationId }),
        };
        calls[`status ${where}`] = {
          reads: ['device', 'account'],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.status({ organizationId }),
        };
        calls[`lease ${where}`] = {
          reads: ['device', 'account'],
          writes: false,
          run: (target): Promise<unknown> =>
            lease(target, organizationId, urlOf(organizationId)),
        };
        // CAN-10598 (G-2a): the re-probe key and its egress sources, one
        // decision for a candidate and for a saved key alike.
        calls[`probeKey candidate ${where}`] = {
          reads: ['device'],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.probeKey({
              organizationId,
              baseUrl: urlOf(organizationId),
              apiKey: 'gw_race_candidate_0030',
            }),
        };
        calls[`probeKey saved ${where}`] = {
          reads: ['device', 'account'],
          writes: false,
          run: (target): Promise<unknown> =>
            target.custody.probeKey({
              organizationId,
              baseUrl: urlOf(organizationId),
            }),
        };
      }
      calls['save team without a grant'] = {
        reads: ['device', 'account'],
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
      calls.adoptDevice = {
        reads: ['device', 'account'],
        writes: true,
        run: (target, given): Promise<unknown> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: given.revision,
          }),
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
        readonly revision: string;
        readonly during: {
          device: (() => void) | null;
          account: (() => void) | null;
        };
      }
      /** A prepared subject whose next read of a family runs `during`. */
      async function hooked(): Promise<Hooked> {
        const during: Hooked['during'] = { device: null, account: null };
        const fire = (family: 'device' | 'account') => (): Promise<void> => {
          const run = during[family];
          during[family] = null;
          run?.();
          return Promise.resolve();
        };
        const target = await subject({
          afterDeviceRead: fire('device'),
          afterAccountRead: fire('account'),
        });
        try {
          return { target, revision: await prepareRace(target), during };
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
              const given = { revision: twin.revision, grants };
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
      for (const cell of ['sign-out', 'account switch', 'route moved'])
        expect(outcomes.get(`${cell} / lease team`)).toEqual({
          kind: 'missing',
        });
      expect(outcomes.get('sign-in / lease device')).toEqual({
        kind: 'missing',
      });
      // A grant that lapsed keeps its account answer, whichever gateway it
      // named: the key was already probed under it.
      expect(outcomes.get('sign-out / save team with its grant')).toEqual({
        kind: 'accountChanged',
      });
      expect(outcomes.get('sign-in / save device with its grant')).toEqual({
        kind: 'accountChanged',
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
      expect(outcomes.get('Personal default A to B / adoptDevice')).toEqual({
        kind: 'ok',
        key: 'adopted',
        deviceCleared: true,
      });
      // A sign-in during the device read refuses a candidate for the device
      // gateway as it does the saved key: one device-scope decision.
      for (const kind of ['candidate', 'saved'])
        expect(outcomes.get(`sign-in / probeKey ${kind} device`)).toEqual({
          kind: 'outsideAccountPolicy',
        });
      // The egress sources come from the read the key was decided on: a
      // route moved during the read is the moved route's origin.
      const movedOrigins: unknown = expect.arrayContaining([MOVED_URL]);
      expect(
        outcomes.get('route moved / probeKey candidate team'),
      ).toMatchObject({
        kind: 'key',
        apiKey: 'gw_race_candidate_0030',
        egress: { accountBaseUrls: movedOrigins },
      });
      expect(outcomes.get('sign-out / probeKey candidate team')).toMatchObject({
        kind: 'key',
        egress: { accountBaseUrls: [] },
      });
      // The previous account's saved key is never the one decided on.
      expect(outcomes.get('account switch / probeKey saved team')).toEqual({
        kind: 'noKey',
      });
      expect(outcomes.get('team default A to B / probeKey saved team')).toEqual(
        {
          kind: 'key',
          apiKey: 'gw_race_team_b_0030',
          egress: ANY_EGRESS,
        },
      );
      // The adoption that saw the moved Personal default put the device key
      // in gateway B's slot: B leases it, and A keeps its own key.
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
        const revision = await prepareRace(target);
        target.cloud.record = RACE_STATES.base;
        during.account = (): void => {
          target.cloud.record = RACE_STATES.personalSwapped;
        };
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: revision,
          }),
        ).resolves.toEqual({ kind: 'ok', key: 'adopted', deviceCleared: true });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe(RACE_DEVICE_KEY);
        expect(
          value(
            await lease(
              target,
              PERSONAL_ORGANIZATION_ID,
              DEVICE_URL,
              PERSONAL_A_ID,
            ),
          ),
        ).toBe('gw_race_personal_a_0030');
        expect(await target.deviceDocument()).toHaveProperty('credentials', {});
      } finally {
        target.dispose();
      }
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
          await expect(
            target.custody.adoptDevice({
              accountId: ACCOUNT_ID,
              organizationId: PERSONAL_ORGANIZATION_ID,
              baseUrl: DEVICE_URL,
              deviceRevision: revision,
            }),
          ).resolves.toEqual({
            kind: 'ok',
            key: 'adopted',
            deviceCleared: false,
          });
          expect(during.write).toBeNull();
          expect(await target.deviceDocument()).toEqual(deviceBefore);
          // The copy landed in the slot the adoption resolved: Personal A.
          target.cloud.record = RACE_STATES.base;
          expect(
            value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
          ).toBe(RACE_DEVICE_KEY);
          // Retried for the owner now read, the device record clears.
          await expect(
            target.custody.adoptDevice({
              accountId: ACCOUNT_ID,
              organizationId: PERSONAL_ORGANIZATION_ID,
              baseUrl: DEVICE_URL,
              deviceRevision: revision,
            }),
          ).resolves.toEqual({
            kind: 'ok',
            key: 'exists',
            deviceCleared: true,
          });
        } finally {
          target.dispose();
        }
      }
      // Undisturbed, the same adoption clears the device record.
      const target = await subject();
      try {
        const revision = await prepareRace(target);
        target.cloud.record = RACE_STATES.base;
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: revision,
          }),
        ).resolves.toEqual({ kind: 'ok', key: 'adopted', deviceCleared: true });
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
      const target = await subject({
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
        // Armed once the account copy committed: only the device clear fails.
        afterAccountWrite: () => {
          if (armed.next) {
            fault[armed.next] = true;
            armed.next = null;
          }
          return Promise.resolve();
        },
      });
      try {
        const deviceKey = async (apiKey: string): Promise<string> => {
          target.cloud.record = null;
          const read = await target.custody.readDevice();
          if (read.kind !== 'ok') throw new Error('No device record');
          const updated = await target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: read.revision,
            baseUrl: DEVICE_URL,
          });
          if (updated.kind !== 'ok') throw new Error('No device config');
          await expect(
            target.custody.save({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrlAtSave: DEVICE_URL,
              apiKey,
            }),
          ).resolves.toEqual({ kind: 'saved' });
          target.cloud.record = entry();
          target.clock.now += 1000;
          return updated.gateway.revision;
        };
        const adopt = (
          deviceRevision: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision,
          });
        const personalKey = async (): Promise<string | null> =>
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL));

        const revision = await deviceKey('dev_cleanup_failed_0061');
        target.changes.length = 0;
        armed.next = 'failNextWrite';
        await expect(adopt(revision)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        expect(fault.failNextWrite).toBe(false);
        // The account copy committed and is announced; the device keeps its
        // record, so the next pass sees the copy and clears it.
        expect(target.changes).toEqual([{ family: 'model-gateway' }]);
        expect(await personalKey()).toBe('dev_cleanup_failed_0061');
        expect(await target.deviceDocument()).toMatchObject({
          config: { baseUrl: DEVICE_URL },
          credentials: {
            [DEVICE_URL]: { apiKey: 'dev_cleanup_failed_0061' },
          },
        });
        await expect(adopt(revision)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(await target.deviceDocument()).not.toHaveProperty('config');

        // A clear that may have committed is never reported as kept.
        target.clock.now += 1000;
        const again = await deviceKey('dev_cleanup_uncertain_0061');
        armed.next = 'commitThenThrow';
        await expect(adopt(again)).resolves.toEqual({ kind: 'outcomeUnknown' });
        expect(fault.commitThenThrow).toBe(false);
      } finally {
        target.dispose();
      }
    });

    it('routes an organization the account names to the account while the device record cannot be read (CAN-10670): only the device gateway needs it', async () => {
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
        const noPersonal = entry({ personal: false });
        target.cloud.record = noPersonal;
        await expect(
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_team_before_0062',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        // A device save whose commit is unconfirmed: the vault holds the
        // device entry, and every device read answers storageUnavailable.
        fault.commitThenThrow = true;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_unconfirmed_0062',
          }),
        ).resolves.toEqual({ kind: 'outcomeUnknown' });
        await expect(target.custody.readDevice()).resolves.toEqual({
          kind: 'storageUnavailable',
        });
        const team = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
        };
        await expect(
          target.custody.authorize({ ...team, baseUrl: GATEWAY_URL }),
        ).resolves.toMatchObject({ kind: 'authorized', accountId: ACCOUNT_ID });
        await expect(
          target.custody.save({
            ...team,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_team_after_0062',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_team_after_0062');
        await expect(target.custody.status(team)).resolves.toMatchObject({
          kind: 'ok',
          hasKey: true,
        });
        await expect(target.custody.clear(team)).resolves.toEqual({
          kind: 'cleared',
        });
        // An organization the account doesn't name may be the device's: it
        // still needs the device record, and fails closed.
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_refused_0062',
          }),
        ).resolves.toEqual({ kind: 'storageUnavailable' });
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual({ kind: 'storageUnavailable' });
      } finally {
        target.dispose();
      }
    });

    it('adopts only into the signed-in account and its Personal organization, checked before either write, key or no key', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_kept_key_0017',
        });
        const deviceBefore = await target.deviceDocument();
        const unauthorized = {
          kind: 'ok',
          key: 'unauthorized',
          deviceCleared: false,
        };
        const adopt = (
          input: Partial<Parameters<ModelGatewayCustody['adoptDevice']>[0]>,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: updated.gateway.revision,
            ...input,
          });
        // Signed out: the device record survives, with or without a key.
        await expect(adopt({})).resolves.toEqual(unauthorized);
        await expect(adopt({ baseUrl: MOVED_URL })).resolves.toEqual(
          unauthorized,
        );
        // An organization the account administers is not its Personal one.
        target.cloud.record = entry({ role: 'OWNER' });
        await expect(
          adopt({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual(unauthorized);
        await expect(
          adopt({ organizationId: ORGANIZATION_ID, baseUrl: MOVED_URL }),
        ).resolves.toEqual(unauthorized);
        // Another account, even with no key to move, clears nothing.
        await expect(
          adopt({ accountId: OTHER_ACCOUNT_ID, baseUrl: MOVED_URL }),
        ).resolves.toEqual(unauthorized);
        // An account without a Personal organization yet.
        target.cloud.record = entry({ personal: false });
        await expect(adopt({ baseUrl: MOVED_URL })).resolves.toEqual(
          unauthorized,
        );
        expect(await target.deviceDocument()).toEqual(deviceBefore);
        expect(await target.accountDocument()).toBeNull();
        // A URL no normalization accepts names no key: `no-key`, as main's
        // adopt answers, and neither record is written, the device's kept.
        // Nor does a valid URL other than the device gateway's own (main's
        // pass adopts only that one): its key stays on the device.
        target.cloud.record = entry();
        for (const baseUrl of [
          '',
          '   ',
          'not a url',
          'http://device.example.test',
          `${DEVICE_URL}?q=1`,
          MOVED_URL,
        ])
          await expect(adopt({ baseUrl })).resolves.toEqual({
            kind: 'ok',
            key: 'no-key',
            deviceCleared: false,
          });
        expect(await target.deviceDocument()).toEqual(deviceBefore);
        expect(await target.accountDocument()).toBeNull();
        // A key staged on the device for another URL is adopted, and the
        // device gateway's own key stays.
        target.cloud.record = null;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: MOVED_URL,
            apiKey: 'dev_staged_key_0017',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        target.cloud.record = entry();
        await expect(adopt({ baseUrl: MOVED_URL })).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        expect(await target.deviceDocument()).toMatchObject({
          config: { baseUrl: DEVICE_URL },
          credentials: {
            [DEVICE_URL]: { apiKey: 'dev_kept_key_0017' },
          },
        });
        // The signed-in account's Personal organization with no device key
        // for the device gateway's own URL: main's pass clears the device
        // record.
        target.cloud.record = null;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: '',
          }),
        ).resolves.toEqual({ kind: 'cleared' });
        target.cloud.record = entry();
        await expect(adopt({ baseUrl: `${DEVICE_URL}/v1` })).resolves.toEqual({
          kind: 'ok',
          key: 'no-key',
          deviceCleared: true,
        });
        expect(await target.deviceDocument()).toHaveProperty('credentials', {});
        expect(await target.deviceDocument()).not.toHaveProperty('config');
      } finally {
        target.dispose();
      }
    });

    it('stamps an adopted key with a new version and saves it no earlier than the device key, whatever the clock did', async () => {
      const target = await subject();
      try {
        const start = target.clock.now;
        // The account's own older key for the device endpoint.
        await target.custody.save({
          organizationId: PERSONAL_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'gw_replaced_account_key_0018',
        });
        const replaced = Object.values(
          (await target.accountDocument())?.records ?? {},
        )[0];
        if (!replaced) throw new Error('No account key');
        target.cloud.record = null;
        target.clock.now = start + 2000;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_newer_key_0018',
        });
        // The clock went back before both keys.
        target.clock.now = start - 5000;
        target.cloud.record = entry();
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: 'older',
          }),
        ).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        const records = Object.values(
          (await target.accountDocument())?.records ?? {},
        );
        expect(records).toEqual([
          expect.objectContaining({ apiKey: 'dev_newer_key_0018' }),
        ]);
        // A new credential version, saved no earlier than the device key.
        expect(Date.parse(records[0]?.updatedAt ?? '')).toBeGreaterThan(
          Date.parse(replaced.updatedAt),
        );
        expect(Date.parse(records[0]?.savedAt ?? '')).toBeGreaterThanOrEqual(
          start + 2000,
        );
        // A late 401 for the replaced key never marks the adopted one.
        await expect(
          target.custody.reject({
            rejection: {
              accountId: ACCOUNT_ID,
              organizationId: PERSONAL_ORGANIZATION_ID,
              gatewayId: null,
              endpoint: DEVICE_URL,
              credentialVersion: replaced.updatedAt,
            },
            status: 401,
          }),
        ).resolves.toEqual({ kind: 'stale' });
        // The retry is recognized: `exists`, and the device record clears.
        await expect(
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision: updated.gateway.revision,
          }),
        ).resolves.toEqual({ kind: 'ok', key: 'exists', deviceCleared: true });
      } finally {
        target.dispose();
      }
    });

    it('orders an adoption by save time within the slot (CAN-10670): an unrelated account save never makes it answer exists, and the device record clears only once its newest key is in the account', async () => {
      const target = await subject();
      try {
        const start = target.clock.now;
        const hourAhead = 3_600_000;
        const teamSave = (
          apiKey: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
          });
        const personalSave = (
          apiKey: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey,
          });
        /** Signed out: configures the device gateway and saves its key. */
        const deviceKey = async (apiKey: string): Promise<string> => {
          target.cloud.record = null;
          const read = await target.custody.readDevice();
          if (read.kind !== 'ok') throw new Error('No device record');
          const updated = await target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: read.revision,
            baseUrl: DEVICE_URL,
          });
          if (updated.kind !== 'ok') throw new Error('No device config');
          await expect(
            target.custody.save({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrlAtSave: DEVICE_URL,
              apiKey,
            }),
          ).resolves.toEqual({ kind: 'saved' });
          target.cloud.record = entry();
          return updated.gateway.revision;
        };
        const adopt = (
          deviceRevision: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            expectedAccountId: ACCOUNT_ID,
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision,
          });

        // A team key saved while the clock ran an hour ahead: every later
        // credential version the account document issues comes after it.
        target.clock.now = start + hourAhead;
        await expect(teamSave('gw_team_ahead_0050')).resolves.toEqual({
          kind: 'saved',
        });
        // Back on time: the Personal gateway's key, then a later device key.
        target.clock.now = start + 60_000;
        await expect(personalSave('gw_personal_older_0050')).resolves.toEqual({
          kind: 'saved',
        });
        target.clock.now = start + 120_000;
        const first = await deviceKey('dev_newer_0050');
        // The device key is the later save: it moves, then the device clears.
        target.clock.now = start + 180_000;
        await expect(adopt(first)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_newer_0050');
        expect(await target.deviceDocument()).toHaveProperty('credentials', {});

        // After that adoption, another unrelated save ahead of the clock,
        // then a newer device key: adopted too, never cleared as `exists`.
        target.clock.now = start + 2 * hourAhead;
        await expect(teamSave('gw_team_ahead_again_0050')).resolves.toEqual({
          kind: 'saved',
        });
        target.clock.now = start + 240_000;
        const second = await deviceKey('dev_newest_0050');
        target.clock.now = start + 300_000;
        await expect(adopt(second)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_newest_0050');
        // Retried, the device record is gone: nothing to move or clear.
        await expect(adopt(second)).resolves.toEqual({
          kind: 'ok',
          key: 'no-key',
          deviceCleared: false,
        });

        // An account key saved after the device key still wins, as on main:
        // `exists`, and the older device record clears.
        target.clock.now = start + 360_000;
        const third = await deviceKey('dev_older_than_account_0050');
        target.clock.now = start + 420_000;
        await expect(personalSave('gw_personal_newest_0050')).resolves.toEqual({
          kind: 'saved',
        });
        await expect(adopt(third)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('gw_personal_newest_0050');

        // Nor does the device's own history: a device key saved while the
        // clock ran ahead and then cleared leaves the next device key saved
        // at its own time, so an account key saved after it still wins.
        target.clock.now = start + 3 * hourAhead;
        await deviceKey('dev_ahead_then_cleared_0050');
        target.cloud.record = null;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: '',
          }),
        ).resolves.toEqual({ kind: 'cleared' });
        target.clock.now = start + 480_000;
        const fourth = await deviceKey('dev_on_time_0050');
        target.clock.now = start + 540_000;
        await expect(
          personalSave('gw_personal_after_device_0050'),
        ).resolves.toEqual({ kind: 'saved' });
        await expect(adopt(fourth)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('gw_personal_after_device_0050');
        // The team keys were never touched.
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_team_ahead_again_0050');
      } finally {
        target.dispose();
      }
    });

    it('clears the adopted device key and older ones but keeps a key staged after it, on a fresh, retried or exists adoption, and every key when nothing was copied (CAN-10670)', async () => {
      const keys = async (
        target: Subject,
      ): Promise<Record<string, boolean>> => {
        target.cloud.record = null;
        const found: Record<string, boolean> = {};
        for (const baseUrl of [GATEWAY_URL, DEVICE_URL, MOVED_URL]) {
          const status = await target.custody.status({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrl,
          });
          if (status.kind !== 'ok') throw new Error('No device status');
          found[baseUrl] = status.hasKey;
        }
        return found;
      };
      const configured = async (target: Subject): Promise<string> => {
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        return updated.gateway.revision;
      };
      const deviceSave = async (
        target: Subject,
        baseUrlAtSave: string,
        apiKey: string,
      ): Promise<void> => {
        target.cloud.record = null;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave,
            apiKey,
          }),
        ).resolves.toEqual({ kind: 'saved' });
        target.clock.now += 1000;
      };
      const adopt = (
        target: Subject,
        deviceRevision: string,
      ): ReturnType<ModelGatewayCustody['adoptDevice']> => {
        target.cloud.record = entry();
        return target.custody.adoptDevice({
          accountId: ACCOUNT_ID,
          organizationId: PERSONAL_ORGANIZATION_ID,
          baseUrl: DEVICE_URL,
          deviceRevision,
        });
      };

      // One adoption: a key staged for another endpoint after the copied key
      // stays, as one staged meanwhile may postdate the copy; the copied key
      // and an older staged one clear.
      const fresh = await subject();
      try {
        const revision = await configured(fresh);
        await deviceSave(fresh, GATEWAY_URL, 'dev_staged_before_0060');
        await deviceSave(fresh, DEVICE_URL, 'dev_adopted_0060');
        await deviceSave(fresh, MOVED_URL, 'dev_staged_after_0060');
        // A staged key leaves the config, and so its revision, unchanged.
        await expect(fresh.custody.readDevice()).resolves.toMatchObject({
          revision,
        });
        await expect(keys(fresh)).resolves.toEqual({
          [GATEWAY_URL]: true,
          [DEVICE_URL]: true,
          [MOVED_URL]: true,
        });
        await expect(adopt(fresh, revision)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(fresh, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_adopted_0060');
        expect(await fresh.deviceDocument()).not.toHaveProperty('config');
        await expect(keys(fresh)).resolves.toEqual({
          [GATEWAY_URL]: false,
          [DEVICE_URL]: false,
          [MOVED_URL]: true,
        });
      } finally {
        fresh.dispose();
      }

      // The account's own later key answers `exists`: the same clear.
      const owned = await subject();
      try {
        const revision = await configured(owned);
        await deviceSave(owned, GATEWAY_URL, 'dev_staged_before_0060');
        await deviceSave(owned, DEVICE_URL, 'dev_older_than_account_0060');
        await deviceSave(owned, MOVED_URL, 'dev_staged_after_0060');
        owned.cloud.record = entry();
        await expect(
          owned.custody.save({
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'gw_personal_newer_0060',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        await expect(adopt(owned, revision)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(
          value(await lease(owned, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('gw_personal_newer_0060');
        expect(await owned.deviceDocument()).not.toHaveProperty('config');
        await expect(keys(owned)).resolves.toEqual({
          [GATEWAY_URL]: false,
          [DEVICE_URL]: false,
          [MOVED_URL]: true,
        });
      } finally {
        owned.dispose();
      }

      // Nothing copied: main's clear takes every key.
      const empty = await subject();
      try {
        const revision = await configured(empty);
        await deviceSave(empty, MOVED_URL, 'dev_staged_0060');
        await expect(adopt(empty, revision)).resolves.toEqual({
          kind: 'ok',
          key: 'no-key',
          deviceCleared: true,
        });
        expect(await empty.deviceDocument()).not.toHaveProperty('config');
        await expect(keys(empty)).resolves.toEqual({
          [GATEWAY_URL]: false,
          [DEVICE_URL]: false,
          [MOVED_URL]: false,
        });
      } finally {
        empty.dispose();
      }

      // A copy whose device clear failed, retried after another endpoint's
      // key was staged: that key stays; the copied key and an older staged
      // one clear.
      const retried = await subject();
      try {
        const revision = await configured(retried);
        await deviceSave(retried, GATEWAY_URL, 'dev_staged_before_0060');
        await deviceSave(retried, DEVICE_URL, 'dev_adopted_0060');
        await expect(adopt(retried, 'older')).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        await deviceSave(retried, MOVED_URL, 'dev_staged_after_0060');
        await expect(adopt(retried, revision)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(
          value(await lease(retried, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_adopted_0060');
        expect(await retried.deviceDocument()).not.toHaveProperty('config');
        await expect(keys(retried)).resolves.toEqual({
          [GATEWAY_URL]: false,
          [DEVICE_URL]: false,
          [MOVED_URL]: true,
        });
      } finally {
        retried.dispose();
      }
    });

    it('recognizes a retried adoption by the device key it copied (CAN-10670): a replacement saved while the clock ran back is adopted, never cleared as copied, and a copy whose device key time never parsed keeps its recorded 401', async () => {
      const target = await subject();
      try {
        const start = target.clock.now;
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_first_0061',
        });
        const adopt = (
          deviceRevision: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision,
          });
        // Copied a minute later; a stale revision keeps the device record.
        target.cloud.record = entry();
        target.clock.now = start + 60_000;
        await expect(adopt('older')).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        // The clock runs back an hour, and the device key is replaced.
        target.cloud.record = null;
        target.clock.now = start - 3_600_000;
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_replacement_0061',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        // The retry finds a key it never copied: adopted, then cleared.
        target.cloud.record = entry();
        await expect(adopt(updated.gateway.revision)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_replacement_0061');
      } finally {
        target.dispose();
      }

      const legacy = await subject();
      try {
        // Main's file accepts any string as a key's time.
        await expect(
          seed(
            legacy,
            'local-model-gateway',
            deviceDocument({
              credentials: {
                [DEVICE_URL]: {
                  apiKey: 'dev_legacy_time_0061',
                  baseUrlAtSave: DEVICE_URL,
                  updatedAt: 'not-a-time',
                },
              },
            }),
          ),
        ).resolves.toMatchObject({ kind: 'committed' });
        const read = await legacy.custody.readDevice();
        if (read.kind !== 'ok') throw new Error('No device record');
        const adopt = (
          deviceRevision: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          legacy.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
            deviceRevision,
          });
        await expect(adopt('older')).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        const leased = await lease(
          legacy,
          PERSONAL_ORGANIZATION_ID,
          DEVICE_URL,
        );
        if (leased.kind !== 'available') throw new Error('No adopted key');
        await expect(
          legacy.custody.reject({ rejection: leased.rejection, status: 401 }),
        ).resolves.toEqual({ kind: 'recorded' });
        // The retry is recognized by the copied key: exists, the 401 kept.
        await expect(adopt(read.revision)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        await expect(
          legacy.custody.status({
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
          }),
        ).resolves.toMatchObject({
          hasKey: true,
          validated: false,
          lastError: MODEL_GATEWAY_REJECTION_ERROR,
        });
        expect(
          value(await lease(legacy, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBeNull();
        // A device key saved later is ordered by save time, as on main: the
        // copy's unparsed source never keeps it from moving.
        legacy.cloud.record = null;
        legacy.clock.now += 60_000;
        const updated = await legacy.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await expect(
          legacy.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_after_legacy_0061',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        legacy.cloud.record = entry();
        await expect(adopt(updated.gateway.revision)).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: true,
        });
        expect(
          value(await lease(legacy, PERSONAL_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_after_legacy_0061');
      } finally {
        legacy.dispose();
      }
    });

    it('reads a device URL as it was stored: with repeated /v1 segments, every read returns the URL and revision the update returned, a key saved at the typed URL is the configured key, the lease and status find it at the URL a read returns, that URL sent back names the same endpoint to an update, the save probe and a save, and adoption copies the key at the adopt URL normalized once, covered only by an account key saved at exactly that URL (CAN-10670)', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        const typed = `${DEVICE_URL}/v1/v1/v1/v1`;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: typed,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        // Main's update normalizes twice; nothing normalizes it again.
        const url = `${DEVICE_URL}/v1/v1`;
        expect(updated.gateway.baseUrl).toBe(url);
        for (let read = 0; read < 2; read += 1)
          await expect(target.custody.readDevice()).resolves.toMatchObject({
            gateway: { baseUrl: url },
            revision: updated.gateway.revision,
          });
        // The save handler normalizes the typed URL once before the store
        // does, as main's IPC does: the key lands on the configured URL.
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: `${DEVICE_URL}/v1/v1/v1`,
            apiKey: 'dev_repeated_v1_0061',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        // A caller's URL names a stored endpoint as stored (what a read
        // returns), else is normalized once: the configured URL and the URL
        // as the save received it both find the key; one /v1 shallower is
        // another endpoint.
        for (const baseUrl of [undefined, url, `${DEVICE_URL}/v1/v1/v1`])
          await expect(
            target.custody.status({
              organizationId: DEVICE_ORGANIZATION_ID,
              ...(baseUrl ? { baseUrl } : {}),
            }),
          ).resolves.toMatchObject({
            hasKey: true,
            baseUrlAtSave: url,
            keyForOtherUrl: false,
          });
        for (const baseUrl of [url, `${DEVICE_URL}/v1/v1/v1`])
          expect(
            value(await lease(target, DEVICE_ORGANIZATION_ID, baseUrl)),
          ).toBe('dev_repeated_v1_0061');
        expect(
          value(
            await lease(target, DEVICE_ORGANIZATION_ID, `${DEVICE_URL}/v1`),
          ),
        ).toBeNull();
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          revision: updated.gateway.revision,
        });
        // The URL a read returns, sent back through an update, is the stored
        // endpoint as stored: the config and its key stay where they are.
        const switchedOn = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: updated.gateway.revision,
          baseUrl: url,
          kind: 'litellm',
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
          enabled: true,
        });
        if (switchedOn.kind !== 'ok') throw new Error('No device config');
        expect(switchedOn.gateway.baseUrl).toBe(url);
        expect(value(await lease(target, DEVICE_ORGANIZATION_ID, url))).toBe(
          'dev_repeated_v1_0061',
        );
        // Retyping the URL the config was typed with lands on it again, so
        // it keeps its preset: the revision (which covers it) doesn't move.
        await expect(
          target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: switchedOn.gateway.revision,
            baseUrl: typed,
          }),
        ).resolves.toMatchObject({
          gateway: { baseUrl: url, revision: switchedOn.gateway.revision },
        });
        // The save's URL and the endpoint its key is filed and probed at,
        // with its preset: the stored URL as stored; a typed URL normalized
        // once for the save, which the store files once more.
        for (const [sent, saved] of [
          [url, url],
          [`${url}/v1/v1`, `${url}/v1`],
        ] as const)
          await expect(
            target.custody.authorize({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrl: sent,
            }),
          ).resolves.toMatchObject({
            kind: 'authorized',
            accountId: 'device',
            baseUrl: saved,
            endpoint: url,
            gatewayKind: 'litellm',
          });
        // A key saved at the URL a read returns replaces the configured key.
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: url,
            apiKey: 'dev_rotated_v1_0061',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(value(await lease(target, DEVICE_ORGANIZATION_ID, url))).toBe(
          'dev_rotated_v1_0061',
        );
        // Main's migration adopts at the device URL as read, into the
        // account at main's adopt URL, normalized once (a /v1 segment
        // shallower), where the account lease routes it. An account key
        // saved later at the device URL (the save normalizing the URL it
        // gets once, as written) normalizes onto the copy's URL but isn't
        // saved at it, so no lease serves it there: it covers nothing.
        // Adoption copies the device key; a stale revision keeps the device
        // record, and the retry finds the copy (never a second one) and
        // clears it.
        const copyUrl = `${DEVICE_URL}/v1`;
        target.cloud.record = entry({ personalGateways: [PERSONAL_A_ID] });
        target.clock.now += 1_000;
        await expect(
          target.custody.save({
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrlAtSave: `${url}/v1`,
            apiKey: 'acct_deeper_v1_0061',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          Object.values((await target.accountDocument())?.records ?? {}).map(
            (record) => record.baseUrlAtSave,
          ),
        ).toEqual([url]);
        const adopt = (
          deviceRevision: string,
        ): ReturnType<ModelGatewayCustody['adoptDevice']> =>
          target.custody.adoptDevice({
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            baseUrl: url,
            deviceRevision,
          });
        await expect(adopt('stale')).resolves.toEqual({
          kind: 'ok',
          key: 'adopted',
          deviceCleared: false,
        });
        await expect(adopt(switchedOn.gateway.revision)).resolves.toEqual({
          kind: 'ok',
          key: 'exists',
          deviceCleared: true,
        });
        expect(
          Object.values((await target.accountDocument())?.records ?? {})
            .filter((record) => record.apiKey === 'dev_rotated_v1_0061')
            .map((record) => record.baseUrlAtSave),
        ).toEqual([copyUrl]);
        expect(await target.deviceDocument()).toHaveProperty('credentials', {});
        // The account lease serves the copy at its stored URL. (G-1's lease
        // here also serves it at DEVICE_URL, which normalizes the same; G-2's
        // stored === endpoint lease refuses that.)
        expect(
          value(await lease(target, PERSONAL_ORGANIZATION_ID, copyUrl)),
        ).toBe('dev_rotated_v1_0061');
      } finally {
        target.dispose();
      }
    });

    it('seeds main device file with each URL normalized once, as main reads it: two endpoints that normalize to one keep only the newer key, whole (CAN-10670)', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        const older = {
          apiKey: 'dev_seed_older_0072',
          baseUrlAtSave: `${DEVICE_URL}/v1/v1`,
          updatedAt: '2026-12-18T00:00:00.000Z',
          lastError: 'stale',
        };
        const newer = {
          apiKey: 'dev_seed_newer_0072',
          baseUrlAtSave: `${DEVICE_URL}/v1/v1/`,
          updatedAt: '2026-12-19T00:00:00.000Z',
          validated: true,
        };
        const staged = {
          apiKey: 'dev_seed_staged_0072',
          baseUrlAtSave: `${DEVICE_URL}/v1/v1/v1`,
          updatedAt: '2026-12-17T00:00:00.000Z',
        };
        const legacy = deviceDocument({
          config: {
            displayName: null,
            baseUrl: `${DEVICE_URL}/v1/v1`,
            models: [],
            enabled: false,
            onlyThisGateway: false,
            promptCachePassthrough: true,
          },
          // The newer first: file order never decides which one stays.
          credentials: {
            [`${DEVICE_URL}/v1/v1/`]: newer,
            [`${DEVICE_URL}/v1/v1`]: older,
            [`${DEVICE_URL}/v1/v1/v1`]: staged,
          },
        });
        await expect(
          seed(target, 'local-model-gateway', legacy),
        ).resolves.toMatchObject({ kind: 'committed' });
        const url = `${DEVICE_URL}/v1`;
        expect(await target.deviceDocument()).toHaveProperty('credentials', {
          [url]: { ...newer, baseUrlAtSave: url },
          [`${DEVICE_URL}/v1/v1`]: {
            ...staged,
            baseUrlAtSave: `${DEVICE_URL}/v1/v1`,
          },
        });
        const read = await target.custody.readDevice();
        if (read.kind !== 'ok') throw new Error('No device record');
        expect(read.gateway?.baseUrl).toBe(url);
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          revision: read.revision,
        });
        await expect(
          target.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).resolves.toMatchObject({
          hasKey: true,
          baseUrlAtSave: url,
          validated: true,
        });
      } finally {
        target.dispose();
      }
    });

    it('keeps a staged device key at its own endpoint: an active key and one staged one /v1 segment deeper stay apart through reads, the lease and the next write (CAN-10670)', async () => {
      const target = await subject();
      try {
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: `${DEVICE_URL}/v1`,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        expect(updated.gateway.baseUrl).toBe(DEVICE_URL);
        for (const [baseUrlAtSave, apiKey] of [
          [`${DEVICE_URL}/v1`, 'dev_active_0071'],
          [`${DEVICE_URL}/v1/v1`, 'dev_staged_0071'],
        ] as const) {
          target.clock.now += 1_000;
          await expect(
            target.custody.save({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrlAtSave,
              apiKey,
            }),
          ).resolves.toEqual({ kind: 'saved' });
        }
        // Exactly these two keys, each filed at the endpoint it was saved for.
        const keys = async (): Promise<Record<string, readonly string[]>> =>
          Object.fromEntries(
            Object.entries(
              parseLocalModelGatewayDocument(
                JSON.stringify(await target.deviceDocument()),
              )?.credentials ?? {},
            ).map(([endpoint, record]) => [
              endpoint,
              [record.apiKey, record.baseUrlAtSave],
            ]),
          );
        const both = {
          [DEVICE_URL]: ['dev_active_0071', DEVICE_URL],
          [`${DEVICE_URL}/v1`]: ['dev_staged_0071', `${DEVICE_URL}/v1`],
        };
        expect(await keys()).toEqual(both);
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_active_0071');
        await expect(
          target.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
        ).resolves.toMatchObject({ hasKey: true, baseUrlAtSave: DEVICE_URL });
        await expect(
          target.custody.status({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrl: `${DEVICE_URL}/v1/v1`,
          }),
        ).resolves.toMatchObject({
          hasKey: true,
          baseUrlAtSave: `${DEVICE_URL}/v1`,
        });
        // A write that reads the record first drops neither key.
        await expect(
          target.custody.recordConflictNotice({
            accountId: ACCOUNT_ID,
            revision: updated.gateway.revision,
          }),
        ).resolves.toEqual({ kind: 'ok', recorded: true });
        expect(await keys()).toEqual(both);
        expect(
          value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
        ).toBe('dev_active_0071');
      } finally {
        target.dispose();
      }
    });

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
        // The device gateway's preset, while it is on and at its URL.
        target.cloud.record = null;
        const updated = await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
          kind: 'litellm',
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
          enabled: true,
        });
        if (updated.kind !== 'ok') throw new Error('No device config');
        await expect(
          authorize(DEVICE_URL, DEVICE_ORGANIZATION_ID, null),
        ).resolves.toMatchObject({
          kind: 'authorized',
          accountId: 'device',
          gatewayKind: 'litellm',
        });
        await expect(
          authorize(MOVED_URL, DEVICE_ORGANIZATION_ID, null),
        ).resolves.not.toHaveProperty('gatewayKind');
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
          await target.custody.readDevice(),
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

  describe('gateway key custody, main to the daemon (CAN-10598 G-2a)', () => {
    const notSeeded = { kind: 'notSeeded' };
    const accountStatus = (
      target: Subject,
    ): ReturnType<ModelGatewayCustody['status']> =>
      target.custody.status({
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
      });

    it('answers notSeeded on every read, write, lease and device read while main still holds a family the vault never took, and an empty-document seed clears it', async () => {
      const target = await subject();
      // Both of main's files exist before the custody's first read.
      target.legacy.account = 'cipher:main account file';
      target.legacy.device = 'cipher:main device file';
      try {
        await expect(accountStatus(target)).resolves.toEqual(notSeeded);
        await expect(
          target.custody.save({
            expectedAccountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_never_stored_0020',
          }),
        ).resolves.toEqual(notSeeded);
        await expect(
          target.custody.clear({ organizationId: ORGANIZATION_ID }),
        ).resolves.toEqual(notSeeded);
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual(notSeeded);
        await expect(target.custody.readDevice()).resolves.toEqual(notSeeded);
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
          }),
        ).resolves.toEqual(notSeeded);
        // A candidate's egress sources fail the device source only: the
        // account's origins need no device document.
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            apiKey: 'gw_candidate_0020',
          }),
        ).resolves.toEqual({
          kind: 'key',
          apiKey: 'gw_candidate_0020',
          egress: { deviceHosts: notSeeded, accountBaseUrls: [GATEWAY_URL] },
        });
        // Signed out, the device lease is refused the same way.
        target.cloud.record = null;
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual(notSeeded);
        target.cloud.record = entry();
        // Nothing was written or announced, and no device id was minted.
        expect(await target.accountDocument()).toBeNull();
        expect(await target.deviceDocument()).toBeNull();
        expect(target.changes).toEqual([]);
        // Seeding one family clears its guard only.
        await expect(
          seed(target, 'local-model-gateway', deviceDocument()),
        ).resolves.toEqual({ kind: 'committed' });
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
          organizationId: DEVICE_ORGANIZATION_ID,
        });
        await expect(accountStatus(target)).resolves.toEqual(notSeeded);
        // An empty document is a seed like any other.
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({ version: 2, records: {} }),
          ),
        ).resolves.toEqual({ kind: 'committed' });
        await expect(accountStatus(target)).resolves.toMatchObject({
          kind: 'ok',
          hasKey: false,
        });
        await expect(
          target.custody.save({
            expectedAccountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_after_seed_0020',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_after_seed_0020');
      } finally {
        target.dispose();
      }
    });

    it('raises no guard without a legacy file or for a family the owner cleared, and stays off once seen for the process', async () => {
      const target = await subject();
      const cleared = await subject();
      try {
        // No file: an empty read, as before the guard.
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
          revision: 'absent',
        });
        // Seen without a file: a file that appears later changes nothing
        // for this process (served, nothing writes main's file).
        target.legacy.device = 'cipher:late device file';
        await expect(target.custody.readDevice()).resolves.toMatchObject({
          kind: 'ok',
        });
        // A cleared family is the owner's choice, whatever main's file says.
        cleared.legacy.account = 'cipher:main account file';
        await expect(cleared.raw.account.clear()).resolves.toEqual({
          kind: 'committed',
        });
        await expect(accountStatus(cleared)).resolves.toMatchObject({
          kind: 'ok',
          hasKey: false,
        });
      } finally {
        target.dispose();
        cleared.dispose();
      }
    });

    it('answers storageUnavailable for a legacy file it cannot read, never an empty read, and asks again on the next call', async () => {
      const target = await subject();
      target.cloud.record = null;
      target.legacy.device = Object.assign(
        new Error('EACCES: permission denied'),
        { code: 'EACCES' },
      );
      try {
        const unavailable = { kind: 'storageUnavailable' };
        await expect(target.custody.readDevice()).resolves.toEqual(unavailable);
        await expect(
          lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL),
        ).resolves.toEqual(unavailable);
        await expect(
          target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: DEVICE_URL,
            apiKey: 'dev_never_stored_0021',
          }),
        ).resolves.toEqual(unavailable);
        expect(await target.deviceDocument()).toBeNull();
        // Not remembered: once the file reads, the guard answers.
        target.legacy.device = 'cipher:readable device file';
        await expect(target.custody.readDevice()).resolves.toEqual(notSeeded);
      } finally {
        target.dispose();
      }
    });

    it("keeps the guard on for a newer writer's file (a version above 2): it is never seeded, so nothing reads as empty", async () => {
      const target = await subject();
      const newer = JSON.stringify({ version: 3, records: {} });
      target.legacy.account = `cipher:${newer}`;
      try {
        await expect(accountStatus(target)).resolves.toEqual(notSeeded);
        // Main's seed reader (G-2b) refuses it; so would the custody.
        await expect(seed(target, 'model-gateway', newer)).resolves.toEqual({
          kind: 'blocked',
          reason: 'denied',
        });
        await expect(accountStatus(target)).resolves.toEqual(notSeeded);
        expect(await target.accountDocument()).toBeNull();
      } finally {
        target.dispose();
      }
    });

    it('stays inert while reserved: notServed before the guard, the re-probe key or a save authorization reads anything', async () => {
      const target = await subject({ reserved: true });
      target.legacy.account = 'cipher:main account file';
      target.legacy.device = 'cipher:main device file';
      try {
        const notServed = { kind: 'notServed' };
        await expect(accountStatus(target)).resolves.toEqual(notServed);
        await expect(target.custody.readDevice()).resolves.toEqual(notServed);
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
            apiKey: 'gw_candidate_0022',
          }),
        ).resolves.toEqual(notServed);
        await expect(
          target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
            forSave: true,
          }),
        ).resolves.toEqual(notServed);
      } finally {
        target.dispose();
      }
    });

    it('picks the re-probe key: a candidate needs no saved slot, a saved key needs the policy of the owner read after the vault, and the device key is refused once a Personal organization exists', async () => {
      let switchOnRead = false;
      const target: Subject = await subject({
        afterAccountRead: () => {
          if (switchOnRead)
            target.cloud.record = entry({ accountId: OTHER_ACCOUNT_ID });
          return Promise.resolve();
        },
      });
      target.cloud.record = entry({
        policies: [
          {
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            gatewayKind: 'ibm-bob',
          },
        ],
      });
      try {
        const probeKey = (
          input: Partial<Parameters<ModelGatewayCustody['probeKey']>[0]> = {},
        ): ReturnType<ModelGatewayCustody['probeKey']> =>
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            ...input,
          });
        // A member's candidate for a URL no policy names: no slot is asked
        // for (decision 3), and no preset is named off the routed URL.
        await expect(
          probeKey({ baseUrl: MOVED_URL, apiKey: 'gw_candidate_0023' }),
        ).resolves.toEqual({
          kind: 'key',
          apiKey: 'gw_candidate_0023',
          egress: ANY_EGRESS,
        });
        await expect(
          probeKey({ apiKey: 'gw_candidate_0023' }),
        ).resolves.toEqual({
          kind: 'key',
          apiKey: 'gw_candidate_0023',
          gatewayKind: 'ibm-bob',
          egress: ANY_EGRESS,
        });
        // The saved key: only under the account policy.
        await expect(probeKey({ baseUrl: MOVED_URL })).resolves.toEqual({
          kind: 'outsideAccountPolicy',
        });
        await expect(probeKey()).resolves.toEqual({ kind: 'noKey' });
        await target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_saved_0023',
        });
        await expect(probeKey()).resolves.toEqual({
          kind: 'key',
          apiKey: 'gw_saved_0023',
          gatewayKind: 'ibm-bob',
          egress: ANY_EGRESS,
        });
        // Another account than the caller's.
        await expect(
          probeKey({ expectedAccountId: OTHER_ACCOUNT_ID }),
        ).resolves.toEqual({ kind: 'accountChanged' });
        // An account switch during the vault read answers for the account
        // read after it: the caller's check refuses it, and the other
        // account is never handed the previous account's key.
        switchOnRead = true;
        await expect(
          probeKey({ expectedAccountId: ACCOUNT_ID }),
        ).resolves.toEqual({ kind: 'accountChanged' });
        switchOnRead = true;
        await expect(probeKey()).resolves.toEqual({ kind: 'noKey' });
        switchOnRead = false;
        target.cloud.record = entry();
        // The device gateway is refused, candidate or not, while the
        // account names a Personal organization.
        for (const apiKey of ['dev_candidate_0023', undefined])
          await expect(
            probeKey({
              organizationId: DEVICE_ORGANIZATION_ID,
              baseUrl: DEVICE_URL,
              gatewayId: undefined,
              ...(apiKey ? { apiKey } : {}),
            }),
          ).resolves.toEqual({ kind: 'outsideAccountPolicy' });
        // Signed out, the device gateway's own keys and preset.
        target.cloud.record = null;
        const device = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrl: DEVICE_URL,
          gatewayId: undefined,
        };
        await expect(probeKey(device)).resolves.toEqual({ kind: 'noKey' });
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
          kind: 'litellm',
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
          enabled: true,
        });
        await target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_saved_0023',
        });
        // The configured URL, a stored endpoint: probed as stored.
        await expect(probeKey(device)).resolves.toEqual({
          kind: 'key',
          apiKey: 'dev_saved_0023',
          gatewayKind: 'litellm',
          asStored: true,
          egress: ANY_EGRESS,
        });
        await expect(
          probeKey({ ...device, apiKey: 'dev_candidate_0023' }),
        ).resolves.toEqual({
          kind: 'key',
          apiKey: 'dev_candidate_0023',
          gatewayKind: 'litellm',
          asStored: true,
          egress: ANY_EGRESS,
        });
      } finally {
        target.dispose();
      }
    });

    it('never hands out the saved device key or a device candidate when a sign-in lands during the device read, nor egress sources from before it', async () => {
      let signInOnRead = false;
      const target: Subject = await subject({
        afterDeviceRead: () => {
          if (signInOnRead) target.cloud.record = entry();
          return Promise.resolve();
        },
      });
      target.cloud.record = null;
      try {
        const device = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrl: DEVICE_URL,
        };
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        await target.custody.save({
          ...device,
          baseUrlAtSave: DEVICE_URL,
          apiKey: 'dev_saved_0025',
        });
        await expect(target.custody.probeKey(device)).resolves.toEqual({
          kind: 'key',
          apiKey: 'dev_saved_0025',
          asStored: true,
          // The configured and the keyed endpoint, as main lists them.
          egress: {
            deviceHosts: ['device.example.test', 'device.example.test'],
            accountBaseUrls: [],
          },
        });
        const candidate = { ...device, apiKey: 'dev_candidate_0025' };
        await expect(target.custody.probeKey(candidate)).resolves.toMatchObject(
          {
            kind: 'key',
            apiKey: 'dev_candidate_0025',
          },
        );
        // The device scope is decided from the owner read after the device
        // document: the signed-in account's Personal organization refuses
        // both, as if the sign-in had landed first.
        for (const input of [device, candidate]) {
          target.cloud.record = null;
          signInOnRead = true;
          await expect(target.custody.probeKey(input)).resolves.toEqual({
            kind: 'outsideAccountPolicy',
          });
          expect(target.cloud.record).not.toBeNull();
        }
        // A team candidate decided across the same sign-in carries the
        // signed-in account's origins, never the signed-out empty list.
        target.cloud.record = null;
        signInOnRead = true;
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
            apiKey: 'gw_candidate_0025',
          }),
        ).resolves.toEqual({
          kind: 'key',
          apiKey: 'gw_candidate_0025',
          egress: {
            deviceHosts: ['device.example.test', 'device.example.test'],
            accountBaseUrls: [GATEWAY_URL],
          },
        });
      } finally {
        target.dispose();
      }
    });

    it("authorizes a save only once its target family is seeded, before any probe, while a candidate's validate needs no seed", async () => {
      const target = await subject();
      target.legacy.account = 'cipher:main account file';
      try {
        const authorize = (
          input: Partial<Parameters<ModelGatewayCustody['authorize']>[0]>,
        ): ReturnType<ModelGatewayCustody['authorize']> =>
          target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            ...input,
          });
        await expect(authorize({ forSave: true })).resolves.toEqual(notSeeded);
        // Validate stores nothing, so the account family's seed is not its
        // concern.
        await expect(authorize({})).resolves.toMatchObject({
          kind: 'authorized',
          accountId: ACCOUNT_ID,
        });
        // A device save read its own (seeded) document: authorized.
        target.cloud.record = null;
        await expect(
          authorize({
            organizationId: DEVICE_ORGANIZATION_ID,
            gatewayId: undefined,
            baseUrl: DEVICE_URL,
            forSave: true,
          }),
        ).resolves.toMatchObject({ kind: 'authorized' });
        target.cloud.record = entry();
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({ version: 2, records: {} }),
          ),
        ).resolves.toEqual({ kind: 'committed' });
        await expect(authorize({ forSave: true })).resolves.toMatchObject({
          kind: 'authorized',
          accountId: ACCOUNT_ID,
        });
      } finally {
        target.dispose();
      }
    });

    it("never classifies an organization the account doesn't name as an account's while the device document is unreadable: a candidate gets that read's failure", async () => {
      const target = await subject();
      // A Personal organization exists, and main's device file is unseeded.
      target.legacy.device = 'cipher:main device file';
      try {
        const candidate = (
          organizationId: string,
        ): ReturnType<ModelGatewayCustody['probeKey']> =>
          target.custody.probeKey({
            organizationId,
            baseUrl: DEVICE_URL,
            apiKey: 'dev_candidate_0026',
          });
        await expect(candidate(DEVICE_ORGANIZATION_ID)).resolves.toEqual(
          notSeeded,
        );
        await expect(
          candidate('66666666-6666-4666-8666-666666666666'),
        ).resolves.toEqual(notSeeded);
        // A saved key keeps the slot check's refusal, as before.
        await expect(
          target.custody.probeKey({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrl: DEVICE_URL,
          }),
        ).resolves.toEqual({ kind: 'outsideAccountPolicy' });
        // The account's own organizations still classify without it.
        for (const organizationId of [
          ORGANIZATION_ID,
          PERSONAL_ORGANIZATION_ID,
        ])
          await expect(candidate(organizationId)).resolves.toMatchObject({
            kind: 'key',
            apiKey: 'dev_candidate_0026',
          });
      } finally {
        target.dispose();
      }
    });

    it("keeps a healthy device gateway serving beside an account file it can't read: only a decision needing the account family fails", async () => {
      const target = await subject();
      target.legacy.account = Object.assign(
        new Error('EACCES: permission denied'),
        { code: 'EACCES' },
      );
      try {
        await expect(
          seed(target, 'local-model-gateway', deviceDocument()),
        ).resolves.toEqual({ kind: 'committed' });
        const device = {
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrl: DEVICE_URL,
        };
        // Signed out, and signed in without a Personal organization: both
        // use the device gateway, whose own document is healthy.
        for (const [index, record] of [
          null,
          entry({ personal: false }),
        ].entries()) {
          target.cloud.record = record;
          const key = `dev_saved_beside_eacces_002${index}`;
          await expect(
            target.custody.authorize({ ...device, forSave: true }),
          ).resolves.toMatchObject({
            kind: 'authorized',
            accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
          });
          await expect(
            target.custody.save({
              ...device,
              baseUrlAtSave: DEVICE_URL,
              apiKey: key,
            }),
          ).resolves.toEqual({ kind: 'saved' });
          expect(
            value(await lease(target, DEVICE_ORGANIZATION_ID, DEVICE_URL)),
          ).toBe(key);
          await expect(target.custody.probeKey(device)).resolves.toMatchObject({
            kind: 'key',
            apiKey: key,
          });
          await expect(
            target.custody.status({ organizationId: DEVICE_ORGANIZATION_ID }),
          ).resolves.toMatchObject({ kind: 'ok', hasKey: true });
        }
        // The account family's own decisions still get its failure, never
        // an empty read.
        const unavailable = { kind: 'storageUnavailable' };
        await expect(accountStatus(target)).resolves.toEqual(unavailable);
        await expect(
          target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
          }),
        ).resolves.toEqual(unavailable);
        await expect(
          target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            forSave: true,
          }),
        ).resolves.toEqual(unavailable);
        await expect(
          lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
        ).resolves.toEqual(unavailable);
        expect(await target.accountDocument()).toBeNull();
        // Asked again: once the file reads, the guard answers.
        target.legacy.account = 'cipher:main account file';
        await expect(accountStatus(target)).resolves.toEqual(notSeeded);
      } finally {
        target.dispose();
      }
    });

    it('decides an organization the account names from the account while the device document is unseeded or unreadable: its re-probe, lease, status and save never wait on the device family', async () => {
      const target = await subject();
      // Signed in without a Personal organization: device-scope eligible.
      target.cloud.record = entry({ personal: false });
      target.legacy.device = 'cipher:main device file';
      try {
        await expect(
          seed(
            target,
            'model-gateway',
            JSON.stringify({
              version: 2,
              records: {
                [modelGatewayCredentialKey(ACCOUNT_ID, ORGANIZATION_ID)]: {
                  accountId: ACCOUNT_ID,
                  organizationId: ORGANIZATION_ID,
                  apiKey: 'gw_team_beside_unseeded_0027',
                  baseUrlAtSave: GATEWAY_URL,
                  updatedAt: '2026-12-18T00:00:00.000Z',
                  gatewayId: LITELLM_ID,
                },
              },
            }),
          ),
        ).resolves.toEqual({ kind: 'committed' });
        const team = {
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        };
        for (const deviceFailure of [
          notSeeded,
          { kind: 'storageUnavailable' },
        ]) {
          // The saved Team key reaches its policy checks, with the device
          // source failed and the account's origins for egress.
          await expect(target.custody.probeKey(team)).resolves.toEqual({
            kind: 'key',
            apiKey: 'gw_team_beside_unseeded_0027',
            egress: {
              deviceHosts: deviceFailure,
              accountBaseUrls: [GATEWAY_URL],
            },
          });
          // A URL the policy doesn't name is still refused by the slot check.
          await expect(
            target.custody.probeKey({ ...team, baseUrl: MOVED_URL }),
          ).resolves.toEqual({ kind: 'outsideAccountPolicy' });
          expect(
            value(
              await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID),
            ),
          ).toBe('gw_team_beside_unseeded_0027');
          await expect(accountStatus(target)).resolves.toMatchObject({
            kind: 'ok',
            hasKey: true,
          });
          await expect(
            target.custody.authorize({ ...team, forSave: true }),
          ).resolves.toMatchObject({
            kind: 'authorized',
            accountId: ACCOUNT_ID,
          });
          // An organization the account doesn't name may be the device
          // gateway's: that read's failure, saved key or candidate.
          for (const organizationId of [
            DEVICE_ORGANIZATION_ID,
            '88888888-8888-4888-8888-888888888888',
          ]) {
            await expect(
              target.custody.probeKey({ organizationId, baseUrl: DEVICE_URL }),
            ).resolves.toEqual(deviceFailure);
            await expect(
              target.custody.probeKey({
                organizationId,
                baseUrl: DEVICE_URL,
                apiKey: 'dev_candidate_0027',
              }),
            ).resolves.toEqual(deviceFailure);
            await expect(
              lease(target, organizationId, DEVICE_URL),
            ).resolves.toEqual(deviceFailure);
          }
          target.legacy.device = Object.assign(
            new Error('EACCES: permission denied'),
            { code: 'EACCES' },
          );
        }
        await expect(
          target.custody.save({
            ...team,
            expectedAccountId: ACCOUNT_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey: 'gw_team_saved_beside_unread_0027',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        expect(
          value(await lease(target, ORGANIZATION_ID, GATEWAY_URL, LITELLM_ID)),
        ).toBe('gw_team_saved_beside_unread_0027');
        expect(await target.deviceDocument()).toBeNull();
      } finally {
        target.dispose();
      }
    });

    it("reports the device gateway's hosts and the account's gateway URLs for the egress check, with main's base URL rules", async () => {
      const target = await subject();
      target.cloud.record = entry({
        policies: [
          { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL },
          {
            gatewayId: LITELLM_2_ID,
            baseUrl: 'https://second.example.test:8443',
          },
        ],
      });
      try {
        await target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: 'absent',
          baseUrl: DEVICE_URL,
        });
        // The same sources come with a save's grant and a re-probe's key.
        const egress = async (): Promise<unknown[]> => {
          const authorized = await target.custody.authorize({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
          });
          const key = await target.custody.probeKey({
            organizationId: ORGANIZATION_ID,
            baseUrl: GATEWAY_URL,
            apiKey: 'gw_candidate_0027',
          });
          return [
            authorized.kind === 'authorized' ? authorized.egress : authorized,
            key.kind === 'key' ? key.egress : key,
          ];
        };
        const signedIn = {
          deviceHosts: ['device.example.test'],
          accountBaseUrls: [GATEWAY_URL, 'https://second.example.test:8443'],
        };
        await expect(egress()).resolves.toEqual([signedIn, signedIn]);
        // Signed out: the account names none; the device gateway stays.
        target.cloud.record = null;
        const [, signedOut] = await egress();
        expect(signedOut).toEqual({
          deviceHosts: ['device.example.test'],
          accountBaseUrls: [],
        });
        // The base egress check's account states (G-1's d3d990110bd), now
        // read with the decision: an unprovisioned record names nothing,
        // and an unavailable or throwing read fails the decision itself, so
        // the key is never sent and no account origin is allowed.
        target.cloud.read = {
          kind: 'ok',
          record: null,
          credentialGeneration: 1,
          sessionExpired: false,
        };
        const [, unprovisioned] = await egress();
        expect(unprovisioned).toEqual(signedOut);
        for (const failed of [
          { kind: 'unavailable', reason: 'busy' },
          new Error('read failed'),
        ] as const) {
          target.cloud.read = failed;
          await expect(egress()).resolves.toEqual([
            { kind: 'storageUnavailable' },
            { kind: 'storageUnavailable' },
          ]);
        }
        delete target.cloud.read;
        // Main's rules: every organization policy, then the Personal default
        // and each Personal gateway, duplicates kept; nothing for null.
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
      } finally {
        target.dispose();
      }
    });

    it("reports main's connection fingerprint for a usable key only, never the key", async () => {
      const target = await subject();
      try {
        const fingerprint = (baseUrl: string, apiKey: string): string =>
          createHash('sha256')
            .update(JSON.stringify([baseUrl, apiKey]))
            .digest('hex');
        const save = (
          apiKey: string,
          validated?: boolean,
          lastError?: string,
        ): ReturnType<ModelGatewayCustody['save']> =>
          target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
            ...(validated === undefined ? {} : { validated }),
            ...(lastError === undefined ? {} : { lastError }),
          });
        // No key: no fingerprint.
        await expect(accountStatus(target)).resolves.not.toHaveProperty(
          'connectionFingerprint',
        );
        await save('gw_validated_0024', true);
        const validated = await accountStatus(target);
        if (validated.kind !== 'ok') throw new Error('No status');
        expect(validated.connectionFingerprint).toBe(
          fingerprint(validated.baseUrlAtSave, 'gw_validated_0024'),
        );
        expect(JSON.stringify(validated)).not.toContain('gw_validated_0024');
        // Never validated is not invalid (`validated !== false`).
        await save('gw_unchecked_0024');
        await expect(accountStatus(target)).resolves.toMatchObject({
          connectionFingerprint: fingerprint(GATEWAY_URL, 'gw_unchecked_0024'),
        });
        // A key marked invalid, or with a recorded error even while not
        // marked invalid, or rejected by the gateway, has none.
        await save('gw_invalid_0024', false);
        await expect(accountStatus(target)).resolves.not.toHaveProperty(
          'connectionFingerprint',
        );
        await save('gw_errored_0024', true, 'Gateway returned HTTP 500.');
        const errored = await accountStatus(target);
        expect(errored).toMatchObject({
          kind: 'ok',
          validated: true,
          lastError: 'Gateway returned HTTP 500.',
        });
        expect(errored).not.toHaveProperty('connectionFingerprint');
        await save('gw_rejected_0024', true);
        const leased = await lease(
          target,
          ORGANIZATION_ID,
          GATEWAY_URL,
          LITELLM_ID,
        );
        if (leased.kind !== 'available') throw new Error('No lease');
        await target.custody.reject({
          rejection: leased.rejection,
          status: 401,
        });
        const rejected = await accountStatus(target);
        expect(rejected).toMatchObject({
          kind: 'ok',
          lastError: 'Gateway returned HTTP 401.',
        });
        expect(rejected).not.toHaveProperty('connectionFingerprint');
      } finally {
        target.dispose();
      }
    });
  });
}
