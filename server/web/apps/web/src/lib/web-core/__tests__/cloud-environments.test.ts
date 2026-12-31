const mockFindUser = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: (query: unknown) => mockFindUser(query) } },
}));
const mockVariation = jest.fn();
jest.mock('@/lib/feature-flags/server', () => ({
  variation: (key: string, context: unknown) => mockVariation(key, context),
}));
jest.mock('@/lib/web-core/chat', () => ({ WEB_CORE_CHAT_HANDLERS: {} }));
jest.mock('@/lib/feature-flags/cloud-pipelines', () => ({
  isCloudPipelinesEnabledFor: () => Promise.resolve(true),
}));
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/config'),
  isAgenticCoreConfigured: () => true,
}));
const mockJiraOffered = jest.fn(() => Promise.resolve(true));
jest.mock('@/lib/feature-flags/issue-tracker-choice', () => ({
  isIssueTrackerChoiceEnabledForBrowserUser: () => mockJiraOffered(),
}));
const mockReceipts: unknown[] = [];
jest.mock('@/lib/web-core/idempotency', () => ({
  withTransactionalIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: string,
    params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    mockReceipts.push(params);
    return run(mockTransaction);
  },
}));
const mockTransaction = { kind: 'receipt-transaction' };

import { randomUUID } from 'node:crypto';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  encodeJiraConnections,
  type CloudEnvironmentScope,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunnerActivationSchema,
  cloudRunnerActivationRecordOf,
} from '@canopy/protocol/pipeline-relay';
import { decryptSecret } from '@/lib/crypto/envelope-encryption';
import {
  cloudEnvironmentSecretRef,
  getCloudEnvironment,
  saveCloudEnvironment,
  type CloudEnvironmentCaller,
} from '../cloud-environments';
import { WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS } from '../cloud-environment-operations';
import {
  readCloudIntegrationCredential,
  saveCloudIntegrationCredential,
} from '../cloud-integration-credentials';
import {
  CloudRunSecretsError,
  cloudRunSecretFingerprint,
  cloudRunnerActivationDigest,
  resolveCloudRunSecrets,
  stageCloudRunSecrets,
  type ResolveCloudRunSecretsInput,
  type StageCloudRunSecretsInput,
} from '../cloud-run-secrets';
import {
  CLOUD_INTEGRATION_CREDENTIAL_DEPS,
  WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS,
} from '../integration-credentials';
import type { WebCoreAuth } from '../connections';
import { WebCoreStaleLeaseEpochError } from '../run-records';
import {
  ACME_TOKEN,
  ALICE,
  BOB,
  CAROL,
  FENCE,
  JIRA_CONNECTION,
  JIRA_KEY,
  JIRA_TOKEN,
  LINEAR_KEY,
  MemoryAudit,
  MemoryCredentialStore,
  MemoryEnvironmentStore,
  ORG,
  ORG_PROJECT,
  ORG_TOKEN,
  OTHER_PROJECT,
  PERSONAL_PROJECT,
  PROJECT_TOKEN,
  PUBLIC_VALUE,
  credential,
  directory,
  useTestEncryptionKey,
} from './cloud-environment-fixtures';
import { outcome, webCoreTestSession } from './outcome';

let store: MemoryEnvironmentStore;
let credentials: MemoryCredentialStore;
let audit: MemoryAudit;
const deps = () => ({ store, directory });

beforeAll(useTestEncryptionKey);

beforeEach(() => {
  store = new MemoryEnvironmentStore();
  credentials = new MemoryCredentialStore();
  audit = new MemoryAudit();
  mockReceipts.length = 0;
  mockJiraOffered.mockReset().mockResolvedValue(true);
  mockFindUser.mockReset();
  mockVariation.mockReset();
  CLOUD_INTEGRATION_CREDENTIAL_DEPS.store = credentials;
});

async function save(
  caller: CloudEnvironmentCaller,
  scope: CloudEnvironmentScope,
  variables: Array<{
    key: string;
    secret: boolean;
    value: string | { kind: 'stored-secret'; ref: string };
  }>,
  expectedRevision?: number,
) {
  const current = await getCloudEnvironment(caller, scope, deps());
  return saveCloudEnvironment(
    caller,
    {
      scope,
      expectedRevision: expectedRevision ?? current.revision,
      variables,
    },
    deps(),
  );
}

describe('cloud Environments', () => {
  it('stores every value encrypted, bound to its scope, and shows secrets only by reference', async () => {
    const saved = await save(ALICE, { kind: 'user' }, [
      { key: 'REGION', secret: false, value: PUBLIC_VALUE },
      { key: 'ACME_TOKEN', secret: true, value: ACME_TOKEN },
      { key: 'EMPTY_SECRET', secret: true, value: '' },
    ]);
    expect(saved).toMatchObject({ revision: 1 });
    expect(saved.variables).toEqual([
      { key: 'REGION', secret: false, value: PUBLIC_VALUE },
      {
        key: 'ACME_TOKEN',
        secret: true,
        value: {
          kind: 'stored-secret',
          ref: cloudEnvironmentSecretRef('user:u-1', 'ACME_TOKEN'),
        },
      },
      { key: 'EMPTY_SECRET', secret: true, value: '' },
    ]);
    expect(store.dump()).not.toContain(ACME_TOKEN);
    expect(store.dump()).not.toContain(PUBLIC_VALUE);
    const row = store.rows.get('user:u-1');
    if (!row) throw new Error('not stored');
    expect(() =>
      decryptSecret(
        row.variablesEnc,
        row.keyVersion,
        ['cloud-environment', 'user:u-2', '1'].join('\u001f'),
      ),
    ).toThrow();
    store.rows.set('user:u-2', { ...row, scopeKey: 'user:u-2' });
    await expect(
      outcome(getCloudEnvironment(BOB, { kind: 'user' }, deps())),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'core.cloudEnvironment.storageUnavailable' },
    });
    store.rows.set('user:u-1', { ...row, revision: 2 });
    await expect(
      outcome(getCloudEnvironment(ALICE, { kind: 'user' }, deps())),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'core.cloudEnvironment.storageUnavailable' },
    });
  });

  it('keeps a secret saved back by its reference, and refuses a reference it does not hold', async () => {
    const first = await save(ALICE, { kind: 'user' }, [
      { key: 'ACME_TOKEN', secret: true, value: ACME_TOKEN },
    ]);
    const ref = first.variables[0]?.value;
    if (typeof ref === 'string' || ref === undefined) throw new Error('no ref');
    const kept = await save(ALICE, { kind: 'user' }, [
      { key: 'ACME_TOKEN', secret: true, value: ref },
      { key: 'REGION', secret: false, value: PUBLIC_VALUE },
    ]);
    expect(kept.revision).toBe(2);
    const staged = await stage({ owner: personal('u-1') });
    expect(staged.activation.secrets?.entries).toEqual([
      expect.objectContaining({ value: ACME_TOKEN }),
    ]);
    for (const variables of [
      [{ key: 'OTHER', secret: true, value: ref }],
      [{ key: 'ACME_TOKEN', secret: false, value: ref }],
    ])
      await expect(
        outcome(save(ALICE, { kind: 'user' }, variables)),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'core.cloudEnvironment.unknownSecretRef' },
      });
  });

  it('refuses a save from a stale revision, and answers a resend whose save already landed', async () => {
    const variables = [{ key: 'ACME_TOKEN', secret: true, value: ACME_TOKEN }];
    const params = { scope: { kind: 'user' as const }, expectedRevision: 0 };
    await saveCloudEnvironment(ALICE, { ...params, variables }, deps());
    await expect(
      saveCloudEnvironment(ALICE, { ...params, variables }, deps()),
    ).resolves.toMatchObject({ revision: 1 });
    await expect(
      outcome(
        saveCloudEnvironment(
          ALICE,
          {
            ...params,
            variables: [{ key: 'ACME_TOKEN', secret: true, value: 'changed' }],
          },
          deps(),
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'core.cloudEnvironment.revisionConflict' },
    });
  });

  it("lets members read an organization's or its project's variables and only owners and admins change them", async () => {
    for (const scope of [
      { kind: 'organization', organizationId: ORG },
      { kind: 'project', projectId: ORG_PROJECT },
    ] as const) {
      await expect(
        save(ALICE, scope, [{ key: 'T', secret: true, value: ORG_TOKEN }]),
      ).resolves.toMatchObject({ revision: 1 });
      await expect(
        getCloudEnvironment(BOB, scope, deps()),
      ).resolves.toMatchObject({ revision: 1 });
      await expect(
        outcome(save(BOB, scope, [{ key: 'T', secret: false, value: 'x' }])),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'core.cloudEnvironment.forbidden' },
      });
      await expect(
        outcome(getCloudEnvironment(CAROL, scope, deps())),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'core.cloudEnvironment.scopeNotFound' },
      });
    }
    await expect(
      save(ALICE, { kind: 'project', projectId: PERSONAL_PROJECT }, []),
    ).resolves.toMatchObject({ revision: 0 });
    for (const [caller, projectId] of [
      [BOB, PERSONAL_PROJECT],
      [ALICE, OTHER_PROJECT],
    ] as const)
      await expect(
        outcome(
          getCloudEnvironment(caller, { kind: 'project', projectId }, deps()),
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'core.cloudEnvironment.scopeNotFound' },
      });
  });

  it('refuses what a run could not carry: a NUL in a value, or an environment over the launch limits', async () => {
    await expect(
      WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS[
        'core.cloudEnvironment.save'
      ].handle({
        session: webCoreTestSession(1),
        params: {
          scope: { kind: 'user' },
          expectedRevision: 0,
          variables: [{ key: 'BAD', secret: true, value: 'a\0b' }],
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    await expect(
      outcome(
        save(
          ALICE,
          { kind: 'user' },
          Array.from({ length: 17 }, (_, index) => ({
            key: `PUBLIC_${String(index)}`,
            secret: false,
            value: 'x'.repeat(16_384),
          })),
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'core.cloudEnvironment.tooLarge' },
    });
    expect(store.rows.size).toBe(0);
  });

  it('is served by the web core only, behind the cloud pipelines flag', async () => {
    for (const name of Object.keys(WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS)) {
      expect(Object.keys(CORE_QUERY_DEFINITIONS)).not.toContain(name);
      expect(Object.keys(CORE_INSTRUCTION_DEFINITIONS)).not.toContain(name);
    }
    const { WEB_CORE_HANDLERS, webCoreGrants } = await import('../manifest');
    const session = webCoreTestSession(1);
    for (const [name, operation] of Object.entries(
      WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS,
    )) {
      expect(WEB_CORE_HANDLERS[name]).toBe(operation);
      await expect(operation.available?.(session)).resolves.toBe(true);
      for (const grant of operation.definition.requiredGrants)
        expect(webCoreGrants(session.principalId).has(grant)).toBe(true);
    }
  });
});

describe("a person's Linear key for cloud runs", () => {
  const session = webCoreTestSession(1);
  const { handle: set } =
    WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
      'core.integration.credential.set'
    ];
  const { handle: clear } =
    WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
      'core.integration.credential.clear'
    ];

  it('stores it encrypted, keeps no plain hash of it in the receipt, and clears it', async () => {
    await expect(
      set({
        session,
        params: {
          credentialKind: 'linear.apiToken',
          secret: LINEAR_KEY,
          _meta: { idempotencyKey: 'linear-1' },
        },
      }),
    ).resolves.toEqual({ credentialKind: 'linear.apiToken', configured: true });
    expect(JSON.stringify([...credentials.rows.values()])).not.toContain(
      LINEAR_KEY,
    );
    await expect(
      readCloudIntegrationCredential(credentials, 'u-1', 'linear.apiToken'),
    ).resolves.toBe(LINEAR_KEY);
    expect(credentials.transactions).toEqual([mockTransaction]);
    expect(JSON.stringify(mockReceipts)).not.toContain(LINEAR_KEY);
    expect(mockReceipts).toEqual([
      {
        credentialKind: 'linear.apiToken',
        secret: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    await expect(
      clear({ session, params: { credentialKind: 'linear.apiToken' } }),
    ).resolves.toEqual({
      credentialKind: 'linear.apiToken',
      configured: false,
    });
    expect(credentials.rows.size).toBe(0);
  });

  it('refuses a create-if-absent set without storing anything', async () => {
    await expect(
      set({
        session,
        params: {
          credentialKind: 'linear.apiToken',
          secret: LINEAR_KEY,
          ifAbsent: true,
          _meta: { idempotencyKey: 'linear-if-absent' },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(credentials.rows.size).toBe(0);
  });

  it('accepts a whitespace-only key and stores it as entered, untrimmed', async () => {
    await expect(
      set({
        session,
        params: {
          credentialKind: 'linear.apiToken',
          secret: '   ',
          _meta: { idempotencyKey: 'linear-blank' },
        },
      }),
    ).resolves.toEqual({ credentialKind: 'linear.apiToken', configured: true });
    await expect(
      readCloudIntegrationCredential(credentials, 'u-1', 'linear.apiToken'),
    ).resolves.toBe('   ');
  });

  it('digests the same receipt for a retry across a master key rotation', async () => {
    const params = {
      credentialKind: 'linear.apiToken' as const,
      secret: LINEAR_KEY,
      _meta: { idempotencyKey: 'linear-rotation' },
    };
    await set({ session, params });
    process.env.SECRET_ENCRYPTION_KEY_V2 = Buffer.alloc(32, 9).toString(
      'base64',
    );
    process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '2';
    try {
      await set({ session, params });
    } finally {
      delete process.env.SECRET_ENCRYPTION_KEY_V2;
      delete process.env.SECRET_ENCRYPTION_ACTIVE_VERSION;
    }
    expect(mockReceipts).toHaveLength(2);
    expect(mockReceipts[1]).toEqual(mockReceipts[0]);
  });

  it('still refuses GitHub tokens, which stay local', async () => {
    await expect(
      outcome(
        set({
          session,
          params: {
            credentialKind: 'github.pat',
            secret: 'ghp_synthetic_6215',
            _meta: { idempotencyKey: 'gh-1' },
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(credentials.rows.size).toBe(0);
  });
});

async function saveJira(
  secret: string,
  providerId = 'jira',
  idempotencyKey: string = randomUUID(),
): Promise<unknown> {
  return WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
    'core.integration.issueTracker.credential.save'
  ].handle({
    session: webCoreTestSession(1),
    params: { providerId, secret, _meta: { idempotencyKey } },
  });
}

describe("a person's Jira connections for cloud runs (CAN-11062)", () => {
  const saved = (): Promise<string | null> =>
    readCloudIntegrationCredential(credentials, 'u-1', 'jira.apiToken');

  it('stores them encrypted beside the Linear key, and removes only them, even once Jira is off', async () => {
    await WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
      'core.integration.credential.set'
    ].handle({
      session: webCoreTestSession(1),
      params: {
        credentialKind: 'linear.apiToken',
        secret: LINEAR_KEY,
        _meta: { idempotencyKey: 'linear' },
      },
    });
    mockReceipts.length = 0;
    await expect(saveJira(JIRA_KEY)).resolves.toEqual({ configured: true });
    await expect(saved()).resolves.toBe(JIRA_KEY);
    expect(mockReceipts).toEqual([
      { providerId: 'jira', secret: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    const kept = JSON.stringify([...credentials.rows.values()]);
    for (const value of [JIRA_TOKEN, 'ada@acme.example', LINEAR_KEY])
      expect(kept).not.toContain(value);
    mockJiraOffered.mockResolvedValue(false);
    await expect(saveJira('  ')).resolves.toEqual({ configured: false });
    expect(mockReceipts.at(-1)).toEqual({ providerId: 'jira', secret: null });
    expect(credentials.transactions).toEqual(
      Array.from({ length: 3 }, () => mockTransaction),
    );
    await expect(saved()).resolves.toBeNull();
    await expect(
      readCloudIntegrationCredential(credentials, 'u-1', 'linear.apiToken'),
    ).resolves.toBe(LINEAR_KEY);
  });

  it('refuses a save while Jira is off, a value that is no list of sites, and another tracker', async () => {
    mockJiraOffered.mockResolvedValue(false);
    await expect(outcome(saveJira(JIRA_KEY))).resolves.toMatchObject({
      error: { kind: 'capability_unavailable' },
    });
    mockJiraOffered.mockResolvedValue(true);
    for (const secret of [
      JIRA_TOKEN,
      '{"version":2,"connections":[]}',
      ...['jira.acme.example', 'acme.atlassian.net.example'].map((site) =>
        JIRA_KEY.replaceAll(JIRA_CONNECTION.site, site),
      ),
      ...[
        { token: 'short' },
        { token: 'mock-jira-token-\ud800' },
        { email: 'ada' },
      ].map((change) =>
        encodeJiraConnections([
          JIRA_CONNECTION,
          { ...JIRA_CONNECTION, site: 'other.atlassian.net', ...change },
        ]),
      ),
    ]) {
      const refused = await outcome(saveJira(secret));
      expect(refused).toMatchObject({ error: { kind: 'invalid_argument' } });
      expect(JSON.stringify(refused)).not.toContain(JIRA_TOKEN);
    }
    for (const providerId of ['linear', 'acme-tracker'])
      await expect(
        outcome(saveJira(LINEAR_KEY, providerId)),
      ).resolves.toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(credentials.rows.size).toBe(0);
    expect(mockReceipts).toEqual([]);
  });

  it('lets only a signed-in person’s own app save them', async () => {
    const { webCoreGrants } = await import('../manifest');
    const { definition } =
      WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
        'core.integration.issueTracker.credential.save'
      ];
    const allowed = (auth?: WebCoreAuth): boolean =>
      definition.requiredGrants.every((grant) =>
        webCoreGrants('user:u-1', auth).has(grant),
      );
    expect(allowed({ kind: 'browser', sessionId: 1 })).toBe(true);
    expect(allowed({ kind: 'desktop-key', userApiKeyId: 3 })).toBe(true);
    for (const auth of [
      undefined,
      { kind: 'agent-chat', chatId: 'c-1' },
      { kind: 'agent-connection', agentConnectionId: 1 },
      { kind: 'cloud-run', executionId: 'e-1' },
    ] satisfies (WebCoreAuth | undefined)[])
      expect(allowed(auth)).toBe(false);
  });

  it('hands them to the person’s runs as their own secret, recorded as Jira, with every form of each token masked', async () => {
    await saveJira(JIRA_KEY);
    const staged = await stage();
    expect(staged.bindings).toEqual([
      {
        name: 'CANOPY_JIRA_API_KEY',
        source: { kind: 'integration-token', provider: 'jira' },
      },
    ]);
    expect(
      staged.activation.secrets?.entries.map(({ value }) => value),
    ).toEqual([JIRA_KEY]);
    expect(audit.batches.flatMap(({ reads }) => reads)).toEqual([
      {
        name: 'CANOPY_JIRA_API_KEY',
        fingerprint: staged.fingerprints[0]?.fingerprint,
        source: 'jira',
        scopeKey: null,
      },
    ]);
    const basic = Buffer.from(
      `${JIRA_CONNECTION.email}:${JIRA_TOKEN}`,
    ).toString('base64');
    for (const value of [
      JIRA_KEY,
      JIRA_TOKEN,
      JSON.stringify(JIRA_TOKEN).slice(1, -1),
      encodeURIComponent(JIRA_TOKEN),
      `Basic ${basic}`,
    ])
      expect(staged.guard.carriesSecret({ text: `x ${value} y` })).toBe(true);
    expect(staged.guard.carriesSecret({ text: JIRA_CONNECTION.site })).toBe(
      false,
    );
    expect(
      JSON.stringify([audit.batches, staged.fingerprints, staged.bindings]),
    ).not.toContain(JIRA_TOKEN);
  });

  it('hands over nothing for an organization’s run, while Jira is off, or when the saved value can’t be read', async () => {
    await saveJira(JIRA_KEY);
    const names = async (owner = personal('u-1')): Promise<string[]> =>
      (await stage({ owner })).bindings.map(({ name }) => name);
    await expect(names()).resolves.toEqual(['CANOPY_JIRA_API_KEY']);
    await expect(names({ kind: 'organization', id: ORG })).resolves.toEqual([]);
    await expect(names(personal('u-2'))).resolves.toEqual([]);
    mockJiraOffered.mockResolvedValue(false);
    await expect(names()).resolves.toEqual([]);
    mockJiraOffered.mockResolvedValue(true);
    await saveCloudIntegrationCredential(
      credentials,
      'u-1',
      'jira.apiToken',
      '{"version":2,"connections":[]}',
    );
    await expect(names()).resolves.toEqual([]);
  });

  it('leaves a run its other keys when the saved connections can’t be decrypted', async () => {
    await saveJira(JIRA_KEY);
    await saveCloudIntegrationCredential(
      credentials,
      'u-1',
      'linear.apiToken',
      LINEAR_KEY,
    );
    const sealed = credentials.rows.get('u-1:jira.apiToken');
    if (sealed === undefined) throw new Error('Nothing was saved.');
    for (const damaged of [
      { ...sealed, secretEnc: sealed.secretEnc.slice(0, 40) },
      { ...sealed, keyVersion: 'v99' },
      credentials.rows.get('u-1:linear.apiToken') ?? sealed,
    ]) {
      credentials.rows.set('u-1:jira.apiToken', damaged);
      const staged = await stage({ owner: personal('u-1') });
      expect(staged.bindings.map(({ name }) => name)).toEqual([
        'CANOPY_LINEAR_API_KEY',
      ]);
    }
  });

  it('asks whether Jira is on only for a person who saved connections', async () => {
    mockJiraOffered.mockRejectedValue(new Error('The database is away.'));
    await expect(stage({ owner: personal('u-1') })).resolves.toMatchObject({
      bindings: [],
    });
    expect(mockJiraOffered).not.toHaveBeenCalled();
  });

  it('takes the flag’s answer for the run’s own person, and none for a person who is gone', async () => {
    const { isIssueTrackerChoiceEnabledForUser } = jest.requireActual<
      typeof import('@/lib/feature-flags/issue-tracker-choice')
    >('@/lib/feature-flags/issue-tracker-choice');
    mockFindUser.mockResolvedValue(null);
    await expect(isIssueTrackerChoiceEnabledForUser('u-1')).resolves.toBe(
      false,
    );
    expect(mockVariation).not.toHaveBeenCalled();
    mockFindUser.mockResolvedValue({
      externalId: 'u-1',
      email: 'ada@acme.example',
      name: null,
      role: null,
      organizationUsers: [],
      organizationTeamUsers: [],
    });
    for (const on of [true, false]) {
      mockVariation.mockResolvedValue(on);
      await expect(isIssueTrackerChoiceEnabledForUser('u-1')).resolves.toBe(on);
      expect(mockVariation).toHaveBeenLastCalledWith(
        'canopy-desktop-issue-tracker-jira',
        expect.objectContaining({ kind: 'user', key: 'u-1' }),
      );
    }
  });
});

function personal(userExternalId: string): OperationOwner {
  return { kind: 'principal', id: `user:${userExternalId}` };
}

async function stage(
  overrides: Partial<
    Pick<ResolveCloudRunSecretsInput, 'owner' | 'projectId'> &
      Pick<StageCloudRunSecretsInput, 'credential'>
  > = {},
): ReturnType<typeof stageCloudRunSecrets> {
  return stageCloudRunSecrets({
    resolved: await resolveCloudRunSecrets({
      owner: overrides.owner ?? personal('u-1'),
      projectId: overrides.projectId,
      envPrefix: 'CANOPY',
      environments: { store, directory },
      integrations: credentials,
      jiraOffered: mockJiraOffered,
    }),
    fence: FENCE,
    credential: overrides.credential ?? credential(),
    audience: { operation: 'worker.pipeline.execution.start', key: 'run-1' },
    audit,
  });
}

describe("staging a runner incarnation's hosted secrets", () => {
  beforeEach(async () => {
    await save(ALICE, { kind: 'user' }, [
      { key: 'REGION', secret: false, value: PUBLIC_VALUE },
      { key: 'ACME_TOKEN', secret: true, value: ACME_TOKEN },
      { key: 'CANOPY_LINEAR_API_KEY', secret: true, value: 'shadowed-value' },
    ]);
    await save(ALICE, { kind: 'project', projectId: PERSONAL_PROJECT }, [
      { key: 'REGION', secret: true, value: PROJECT_TOKEN },
    ]);
    await save(ALICE, { kind: 'organization', organizationId: ORG }, [
      { key: 'ORG_TOKEN', secret: true, value: ORG_TOKEN },
    ]);
    await set(LINEAR_KEY);
  });

  async function set(secret: string) {
    await WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS[
      'core.integration.credential.set'
    ].handle({
      session: webCoreTestSession(1),
      params: {
        credentialKind: 'linear.apiToken',
        secret,
        _meta: { idempotencyKey: randomUUID() },
      },
    });
  }

  it("layers the person's and the project's variables and adds their Linear key, as desktop does", async () => {
    const issued = credential();
    const staged = await stage({
      credential: issued,
      projectId: PERSONAL_PROJECT,
    });
    expect(staged.env).toEqual({});
    expect(staged.bindings).toEqual([
      {
        name: 'ACME_TOKEN',
        source: {
          kind: 'stored-secret',
          family: 'environment',
          record: 'user:u-1',
          ref: cloudEnvironmentSecretRef('user:u-1', 'ACME_TOKEN'),
        },
      },
      {
        name: 'CANOPY_LINEAR_API_KEY',
        source: { kind: 'integration-token', provider: 'linear' },
      },
      {
        name: 'REGION',
        source: {
          kind: 'stored-secret',
          family: 'environment',
          record: `project:${PERSONAL_PROJECT}`,
          ref: cloudEnvironmentSecretRef(
            `project:${PERSONAL_PROJECT}`,
            'REGION',
          ),
        },
      },
    ]);
    const activation = CloudRunnerActivationSchema.parse(staged.activation);
    expect(activation).toMatchObject({
      delegationId: FENCE.delegationId,
      leaseEpoch: 1,
      credentialId: issued.credentialId,
      secrets: {
        audience: {
          operation: 'worker.pipeline.execution.start',
          key: 'run-1',
        },
      },
    });
    expect(
      Object.fromEntries(
        (activation.secrets?.entries ?? []).map(({ binding, value }) => [
          binding.name,
          value,
        ]),
      ),
    ).toEqual({
      ACME_TOKEN,
      CANOPY_LINEAR_API_KEY: LINEAR_KEY,
      REGION: PROJECT_TOKEN,
    });
    expect(staged.fingerprints).toEqual(
      staged.bindings.map((binding) => ({
        name: binding.name,
        fingerprint: cloudRunSecretFingerprint(binding),
      })),
    );
  });

  it('records which secrets the incarnation read, by name, fingerprint and scope, before handing anything out', async () => {
    const issued = credential();
    const staged = await stage({ credential: issued });
    expect(audit.batches).toEqual([
      {
        fence: FENCE,
        credentialId: issued.credentialId,
        grantId: staged.activation.secrets?.grantId,
        audience: {
          operation: 'worker.pipeline.execution.start',
          key: 'run-1',
        },
        reads: [
          {
            name: 'ACME_TOKEN',
            fingerprint: staged.fingerprints[0]?.fingerprint,
            source: 'environment',
            scopeKey: 'user:u-1',
          },
          {
            name: 'CANOPY_LINEAR_API_KEY',
            fingerprint: staged.fingerprints[1]?.fingerprint,
            source: 'linear',
            scopeKey: null,
          },
        ],
      },
    ]);
    audit.currentEpoch = 2;
    await expect(stage()).rejects.toBeInstanceOf(WebCoreStaleLeaseEpochError);
  });

  it('never gives a member’s variables or Linear key to an organization’s run', async () => {
    const staged = await stage({
      owner: { kind: 'organization', id: ORG },
      projectId: PERSONAL_PROJECT,
    });
    expect(staged.bindings.map((binding) => binding.name)).toEqual([
      'ORG_TOKEN',
    ]);
    expect(staged.env).toEqual({});
  });

  it('keeps nothing of a value in what records may hold, and the guard knows every value handed out', async () => {
    const issued = credential();
    const staged = await stage({ credential: issued });
    const record = cloudRunnerActivationRecordOf(staged.activation);
    const kept = JSON.stringify({
      record,
      digest: staged.activationRecord,
      fingerprints: staged.fingerprints,
      bindings: staged.bindings,
      audit: audit.batches,
      environments: store.dump(),
      credentials: [...credentials.rows.values()],
    });
    for (const value of [
      ACME_TOKEN,
      LINEAR_KEY,
      PUBLIC_VALUE,
      issued.token,
      issued.sessionKey,
    ])
      expect(kept).not.toContain(value);
    await save(ALICE, { kind: 'user' }, [
      { key: 'REGION', secret: false, value: PUBLIC_VALUE },
      { key: 'ACME_TOKEN', secret: true, value: 'rotated-value-6215' },
      { key: 'CANOPY_LINEAR_API_KEY', secret: true, value: 'shadowed-value' },
    ]);
    const rotated = await stage({ credential: issued });
    expect(
      cloudRunnerActivationDigest({
        ...rotated.activation,
        secrets: rotated.activation.secrets && {
          ...rotated.activation.secrets,
          grantId: staged.activation.secrets?.grantId ?? '',
        },
      }),
    ).toBe(staged.activationRecord.digest);
    for (const value of [ACME_TOKEN, LINEAR_KEY, issued.token])
      expect(staged.guard.carriesSecret({ text: `x${value}y` })).toBe(true);
    expect(staged.guard.carriesSecret({ text: PUBLIC_VALUE })).toBe(false);
  });

  it('refuses a run whose layered scopes are too large together', async () => {
    const big = (prefix: string) =>
      Array.from({ length: 9 }, (_, index) => ({
        key: `${prefix}_${String(index)}`,
        secret: false,
        value: 'y'.repeat(16_000),
      }));
    await save(ALICE, { kind: 'user' }, big('USER'));
    await save(
      ALICE,
      { kind: 'project', projectId: PERSONAL_PROJECT },
      big('PROJECT'),
    );
    await expect(stage({ projectId: PERSONAL_PROJECT })).rejects.toMatchObject({
      code: 'too_large',
    });
    await expect(stage()).resolves.toMatchObject({
      env: expect.objectContaining({ USER_0: 'y'.repeat(16_000) }),
    });
  });

  it('refuses more than 64 secrets rather than running without some', async () => {
    await save(
      ALICE,
      { kind: 'user' },
      Array.from({ length: 65 }, (_, index) => ({
        key: `SECRET_${String(index)}`,
        secret: true,
        value: `value-${String(index)}`,
      })),
    );
    await expect(stage()).rejects.toBeInstanceOf(CloudRunSecretsError);
    expect(audit.batches).toEqual([]);
  });
});
