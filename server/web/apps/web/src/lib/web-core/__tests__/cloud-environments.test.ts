import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  encodeJiraConnections,
  type CloudEnvironmentScope,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunnerActivationSchema,
  cloudRunnerActivationRecordOf,
} from '@canopy/protocol/pipeline-relay';
import { isIssueTrackerChoiceEnabledForUser } from '@/lib/feature-flags/issue-tracker-choice';
import { WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS } from '../cloud-environment-operations';
import {
  cloudEnvironmentSecretRef,
  getCloudEnvironment,
  saveCloudEnvironment,
  type CloudEnvironmentCaller,
} from '../cloud-environments';
import {
  readCloudIntegrationCredential,
  saveCloudIntegrationCredential,
} from '../cloud-integration-credentials';
import {
  CloudRunSecretsError,
  cloudRunnerActivationDigest,
  resolveCloudRunSecrets,
  stageCloudRunSecrets,
  type ResolveCloudRunSecretsInput,
  type StageCloudRunSecretsInput,
} from '../cloud-run-secrets';
import type { WebCoreAuth } from '../connections';
import {
  CLOUD_INTEGRATION_CREDENTIAL_DEPS,
  WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS,
} from '../integration-credentials';
import { WEB_CORE_HANDLERS, webCoreGrants } from '../manifest';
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

const mockReceipts: unknown[] = [];
const mockPipelines = { on: true };
const mockTransaction = { kind: 'receipt-transaction' };
const mockJira: { offered: boolean | Error; asked: unknown[] } = {
  offered: true,
  asked: [],
};
let mockAccount: object | null;
jest.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => mockAccount } },
}));
jest.mock('@/lib/feature-flags/server', () => ({
  variation: async (...asked: unknown[]) => {
    mockJira.asked.push(asked);
    if (mockJira.offered instanceof Error) throw mockJira.offered;
    return mockJira.offered;
  },
}));
jest.mock('@/lib/web-core/chat', () => ({ WEB_CORE_CHAT_HANDLERS: {} }));
jest.mock('@/lib/feature-flags/cloud-pipelines', () => ({
  isCloudPipelinesEnabledFor: async () => mockPipelines.on,
}));
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/config'),
  isAgenticCoreConfigured: () => true,
}));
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

let store: MemoryEnvironmentStore;
let credentials: MemoryCredentialStore;
let audit: MemoryAudit;

beforeAll(useTestEncryptionKey);
beforeEach(() => {
  store = new MemoryEnvironmentStore();
  credentials = new MemoryCredentialStore();
  audit = new MemoryAudit();
  mockReceipts.length = 0;
  mockPipelines.on = true;
  mockJira.offered = true;
  mockJira.asked.length = 0;
  mockAccount = null;
  CLOUD_INTEGRATION_CREDENTIAL_DEPS.store = credentials;
});

type Variables = Parameters<typeof saveCloudEnvironment>[1]['variables'];
const MINE: CloudEnvironmentScope = { kind: 'user' };
const PROJECT = (projectId: string): CloudEnvironmentScope => ({
  kind: 'project',
  projectId,
});
const read = (
  caller: CloudEnvironmentCaller,
  scope: CloudEnvironmentScope = MINE,
) => getCloudEnvironment(caller, scope, { store, directory });
const saveAt = (
  expectedRevision: number,
  variables: Variables,
  scope: CloudEnvironmentScope = MINE,
  caller = ALICE,
) =>
  saveCloudEnvironment(
    caller,
    { scope, expectedRevision, variables },
    { store, directory },
  );
const save = async (
  variables: Variables,
  scope: CloudEnvironmentScope = MINE,
  caller = ALICE,
) => saveAt((await read(caller, scope)).revision, variables, scope, caller);
const secret = (key: string, value: string) => ({ key, secret: true, value });
const plain = (key: string, value: string) => ({ key, secret: false, value });
const refused = (code: string): object => ({
  ok: false,
  error: { code: `core.cloudEnvironment.${code}` },
});

it('serves Environments and credentials only while cloud pipelines are on', async () => {
  const grants = webCoreGrants(webCoreTestSession(1).principalId);
  for (const [name, grant] of [
    ['core.cloudEnvironment.get', 'core.cloudEnvironment.read'],
    ['core.cloudEnvironment.save', 'core.cloudEnvironment.write'],
  ] as const) {
    const operation = WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS[name];
    expect(WEB_CORE_HANDLERS[name]).toBe(operation);
    expect(operation.definition.requiredGrants).toEqual([grant]);
    expect(grants.has(grant)).toBe(true);
    expect(name in CORE_QUERY_DEFINITIONS).toBe(false);
    expect(name in CORE_INSTRUCTION_DEFINITIONS).toBe(false);
  }
  const operations = Object.entries({
    ...WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS,
    'core.integration.credential.set': SET,
    'core.integration.credential.clear': CLEAR,
  });
  for (const on of [true, false]) {
    mockPipelines.on = on;
    for (const [name, { available }] of operations)
      expect([name, await available?.(webCoreTestSession(1))]).toEqual([
        name,
        on,
      ]);
  }
});

describe('cloud Environments', () => {
  it('stores every value encrypted for its own scope and revision, and shows secrets only by reference', async () => {
    const ref = cloudEnvironmentSecretRef('user:u-1', 'ACME_TOKEN');
    const { variables } = await save([
      plain('REGION', PUBLIC_VALUE),
      secret('ACME_TOKEN', ACME_TOKEN),
      secret('EMPTY', ''),
    ]);
    expect(variables).toEqual([
      plain('REGION', PUBLIC_VALUE),
      { ...secret('ACME_TOKEN', ''), value: { kind: 'stored-secret', ref } },
      secret('EMPTY', ''),
    ]);
    expect(await read(ALICE)).toMatchObject({ revision: 1, variables });
    expect(store.dump()).not.toContain(ACME_TOKEN);
    expect(store.dump()).not.toContain(PUBLIC_VALUE);
    const row = store.rows.get('user:u-1');
    if (!row) throw new Error('not stored');
    store.rows.set('user:u-2', { ...row, scopeKey: 'user:u-2' });
    store.rows.set('user:u-1', { ...row, revision: 2 });
    for (const caller of [ALICE, BOB])
      expect(await outcome(read(caller))).toMatchObject(
        refused('storageUnavailable'),
      );
  });

  it('keeps a secret saved back by its reference, and refuses one it does not hold', async () => {
    const value = {
      kind: 'stored-secret' as const,
      ref: cloudEnvironmentSecretRef('user:u-1', 'ACME_TOKEN'),
    };
    await save([secret('ACME_TOKEN', ACME_TOKEN)]);
    await save([{ key: 'ACME_TOKEN', secret: true, value }]);
    expect(await stagedValues()).toEqual({ ACME_TOKEN });
    for (const variable of [
      { key: 'OTHER', secret: true, value },
      { key: 'ACME_TOKEN', secret: false, value },
    ])
      expect(await outcome(save([variable]))).toMatchObject(
        refused('unknownSecretRef'),
      );
  });

  it('refuses a save over somebody’s newer one, but answers a resend', async () => {
    const first = await saveAt(0, [secret('ACME_TOKEN', ACME_TOKEN)]);
    expect(await saveAt(0, [secret('ACME_TOKEN', ACME_TOKEN)])).toEqual(first);
    expect(
      await outcome(saveAt(0, [secret('ACME_TOKEN', 'changed')])),
    ).toMatchObject(refused('revisionConflict'));
  });

  it('lets members read an organization’s variables, only its owners change them, and nobody else see them', async () => {
    for (const scope of [
      { kind: 'organization' as const, organizationId: ORG },
      PROJECT(ORG_PROJECT),
    ]) {
      await save([secret('T', ORG_TOKEN)], scope);
      expect(await read(BOB, scope)).toMatchObject({ revision: 1 });
      expect(await outcome(save([plain('T', 'x')], scope, BOB))).toMatchObject(
        refused('forbidden'),
      );
      expect(await outcome(read(CAROL, scope))).toMatchObject(
        refused('scopeNotFound'),
      );
    }
    for (const [caller, project] of [
      [BOB, PERSONAL_PROJECT],
      [ALICE, OTHER_PROJECT],
    ] as const)
      expect(await outcome(read(caller, PROJECT(project)))).toMatchObject(
        refused('scopeNotFound'),
      );
  });

  it('refuses what a run could not carry', async () => {
    const { handle } =
      WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS['core.cloudEnvironment.save'];
    await expect(
      handle({
        session: webCoreTestSession(1),
        params: {
          scope: MINE,
          expectedRevision: 0,
          variables: [secret('BAD', 'a\0b')],
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(await outcome(save(many(17, 16_384)))).toMatchObject(
      refused('tooLarge'),
    );
    expect(store.rows.size).toBe(0);
  });
});

const many = (count: number, size: number, prefix = 'PUBLIC'): Variables =>
  Array.from({ length: count }, (_, index) =>
    plain(`${prefix}_${index}`, 'x'.repeat(size)),
  );

const {
  'core.integration.credential.set': SET,
  'core.integration.credential.clear': CLEAR,
  'core.integration.issueTracker.credential.save': SAVE,
} = WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS;
const linear = { credentialKind: 'linear.apiToken' };
const setKey = async (value = LINEAR_KEY, extra: object = {}) =>
  SET.handle({
    session: webCoreTestSession(1),
    params: {
      ...linear,
      secret: value,
      _meta: { idempotencyKey: 'key' },
      ...extra,
    },
  });
const storedKey = () =>
  readCloudIntegrationCredential(credentials, 'u-1', 'linear.apiToken');

describe('a person’s Linear key for cloud runs', () => {
  it('is stored encrypted with its receipt, as entered, until cleared', async () => {
    expect(await setKey()).toEqual({ ...linear, configured: true });
    expect(await storedKey()).toBe(LINEAR_KEY);
    expect(credentials.transactions).toEqual([mockTransaction]);
    expect(
      JSON.stringify([mockReceipts, ...credentials.rows.values()]),
    ).not.toContain(LINEAR_KEY);
    await setKey('   ');
    expect(await storedKey()).toBe('   ');
    expect(
      await CLEAR.handle({ session: webCoreTestSession(1), params: linear }),
    ).toEqual({ ...linear, configured: false });
    expect(credentials.rows.size).toBe(0);
  });

  it('is recognized when a save is retried after the master key rotates', async () => {
    await setKey();
    process.env.SECRET_ENCRYPTION_KEY_V2 = Buffer.alloc(32, 9).toString(
      'base64',
    );
    process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '2';
    try {
      await setKey();
    } finally {
      delete process.env.SECRET_ENCRYPTION_KEY_V2;
      delete process.env.SECRET_ENCRYPTION_ACTIVE_VERSION;
    }
    const [first, retried] = mockReceipts;
    expect(first).toEqual({
      ...linear,
      secret: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(retried).toEqual(first);
  });

  it('is the only credential the cloud takes, and never as a create-if-absent', async () => {
    for (const extra of [{ ifAbsent: true }, { credentialKind: 'github.pat' }])
      await expect(setKey('ghp_synthetic', extra)).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
    expect(credentials.rows.size).toBe(0);
  });
});

const AUDIENCE: StageCloudRunSecretsInput['audience'] = {
  operation: 'worker.pipeline.execution.start',
  key: 'run-1',
};
const personal = (id: string) => ({
  kind: 'principal' as const,
  id: `user:${id}`,
});
let jiraChecks = 0;
type Staged = Partial<
  Pick<ResolveCloudRunSecretsInput, 'owner' | 'projectId'> &
    Pick<StageCloudRunSecretsInput, 'credential'>
>;
const stage = async ({
  owner = personal('u-1'),
  projectId,
  credential: issued = credential(),
}: Staged = {}) =>
  stageCloudRunSecrets({
    resolved: await resolveCloudRunSecrets({
      owner,
      projectId,
      envPrefix: 'CANOPY',
      environments: { store, directory },
      integrations: credentials,
      jiraOffered: async () => {
        jiraChecks += 1;
        return mockJira.offered === true;
      },
    }),
    fence: FENCE,
    credential: issued,
    audience: AUDIENCE,
    audit,
  });
async function stagedValues(
  overrides?: Staged,
): Promise<Record<string, string>> {
  const { activation } = await stage(overrides);
  return Object.fromEntries(
    (activation.secrets?.entries ?? []).map(({ binding, value }) => [
      binding.name,
      value,
    ]),
  );
}

describe('the secrets handed to a cloud run', () => {
  const PERSONAL = [
    plain('REGION', PUBLIC_VALUE),
    secret('CANOPY_LINEAR_API_KEY', 'shadowed-value'),
  ];
  beforeEach(async () => {
    await save([...PERSONAL, secret('ACME_TOKEN', ACME_TOKEN)]);
    await save([secret('REGION', PROJECT_TOKEN)], PROJECT(PERSONAL_PROJECT));
    await save([secret('ORG_TOKEN', ORG_TOKEN)], {
      kind: 'organization',
      organizationId: ORG,
    });
    await setKey();
  });

  it('are the person’s variables, overridden by the project’s, with their Linear key', async () => {
    expect((await stage()).env).toEqual({ REGION: PUBLIC_VALUE });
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
    expect(CloudRunnerActivationSchema.parse(staged.activation)).toMatchObject({
      ...FENCE,
      credentialId: issued.credentialId,
      secrets: { audience: AUDIENCE },
    });
    expect(await stagedValues({ projectId: PERSONAL_PROJECT })).toEqual({
      ACME_TOKEN,
      CANOPY_LINEAR_API_KEY: LINEAR_KEY,
      REGION: PROJECT_TOKEN,
    });
  });

  it('never include a member’s variables or Linear key in an organization’s run', async () => {
    const owner = { kind: 'organization' as const, id: ORG };
    const theirs = { owner, projectId: PERSONAL_PROJECT };
    expect(await stagedValues(theirs)).toEqual({ ORG_TOKEN });
    expect((await stage(theirs)).env).toEqual({});
  });

  it('are recorded by name and scope before they are handed out, and never to a superseded runner', async () => {
    const issued = credential();
    const { activation, fingerprints } = await stage({ credential: issued });
    const [acme, key] = fingerprints;
    expect(audit.batches).toEqual([
      {
        fence: FENCE,
        credentialId: issued.credentialId,
        grantId: activation.secrets?.grantId,
        audience: AUDIENCE,
        reads: [
          { ...acme, source: 'environment', scopeKey: 'user:u-1' },
          { ...key, source: 'linear', scopeKey: null },
        ],
      },
    ]);
    audit.currentEpoch = 2;
    await expect(stage()).rejects.toBeInstanceOf(WebCoreStaleLeaseEpochError);
  });

  it('leave no trace in records, whose digest does not change with a value, and are all known to the output guard', async () => {
    const issued = credential();
    const staged = await stage({ credential: issued });
    const { token, sessionKey } = issued;
    const kept = JSON.stringify([
      cloudRunnerActivationRecordOf(staged.activation),
      staged.activationRecord,
      staged.fingerprints,
      staged.bindings,
      audit.batches,
      store.dump(),
      [...credentials.rows.values()],
    ]);
    for (const value of [
      ACME_TOKEN,
      LINEAR_KEY,
      PUBLIC_VALUE,
      token,
      sessionKey,
    ])
      expect(kept).not.toContain(value);
    for (const value of [ACME_TOKEN, LINEAR_KEY, token])
      expect(staged.guard.carriesSecret({ text: `x${value}y` })).toBe(true);
    expect(staged.guard.carriesSecret({ text: PUBLIC_VALUE })).toBe(false);

    await save([...PERSONAL, secret('ACME_TOKEN', 'rotated-value')]);
    const { activation } = await stage({ credential: issued });
    const grantId = staged.activation.secrets?.grantId ?? '';
    expect(
      cloudRunnerActivationDigest({
        ...activation,
        secrets: activation.secrets && { ...activation.secrets, grantId },
      }),
    ).toBe(staged.activationRecord.digest);
  });

  it('stop a run that would need too many or too large ones', async () => {
    await save(many(9, 16_000, 'USER'));
    await save(many(9, 16_000, 'PROJECT'), PROJECT(PERSONAL_PROJECT));
    await expect(stage({ projectId: PERSONAL_PROJECT })).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(Object.keys((await stage()).env)).toHaveLength(9);
    audit.batches.length = 0;
    await save(
      Array.from({ length: 65 }, (_, index) => secret(`S_${index}`, 'value')),
    );
    await expect(stage()).rejects.toBeInstanceOf(CloudRunSecretsError);
    expect(audit.batches).toEqual([]);
  });
});

describe('a person’s Jira connections for cloud runs', () => {
  const saveJira = async (secret = JIRA_KEY, providerId = 'jira') =>
    SAVE.handle({
      session: webCoreTestSession(1),
      params: { providerId, secret, _meta: { idempotencyKey: 'jira' } },
    });
  const stored = () =>
    readCloudIntegrationCredential(credentials, 'u-1', 'jira.apiToken');
  const names = async (owner = personal('u-1')) =>
    Object.keys(await stagedValues({ owner }));
  const unavailable = {
    ok: false,
    error: { kind: 'capability_unavailable' },
  };

  it('are stored encrypted beside the Linear key, and can be removed alone even once Jira is off', async () => {
    await setKey();
    mockReceipts.length = 0;
    expect(await saveJira()).toEqual({ configured: true });
    expect(await stored()).toBe(JIRA_KEY);
    expect(mockReceipts).toEqual([
      { providerId: 'jira', secret: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    const kept = JSON.stringify([...credentials.rows.values()]);
    for (const value of [JIRA_TOKEN, JIRA_CONNECTION.email, LINEAR_KEY])
      expect(kept).not.toContain(value);
    mockJira.offered = false;
    expect(await saveJira('  ')).toEqual({ configured: false });
    expect(mockReceipts.at(-1)).toEqual({ providerId: 'jira', secret: null });
    expect(credentials.transactions).toEqual(
      Array.from({ length: 3 }, () => mockTransaction),
    );
    expect(await stored()).toBeNull();
    expect(await storedKey()).toBe(LINEAR_KEY);
  });

  it('are refused while Jira or cloud pipelines are off, when unusable, and for another tracker', async () => {
    mockJira.offered = false;
    expect(await outcome(saveJira())).toMatchObject(unavailable);
    mockJira.offered = true;
    mockPipelines.on = false;
    expect(await outcome(saveJira())).toMatchObject(unavailable);
    mockPipelines.on = true;
    for (const providerId of ['linear', 'acme-tracker'])
      expect(await outcome(saveJira(JIRA_KEY, providerId))).toMatchObject(
        unavailable,
      );
    const beside = (change: object) =>
      encodeJiraConnections([
        JIRA_CONNECTION,
        { ...JIRA_CONNECTION, site: 'other.atlassian.net', ...change },
      ]);
    for (const unusable of [
      JIRA_TOKEN,
      '{"version":2,"connections":[]}',
      JIRA_KEY.replaceAll(JIRA_CONNECTION.site, 'jira.acme.example'),
      JIRA_KEY.replaceAll(JIRA_CONNECTION.site, 'acme.atlassian.net.example'),
      beside({ token: 'short' }),
      beside({ token: 'mock-jira-token-\ud800' }),
      beside({ email: 'ada' }),
    ]) {
      const refusal = await outcome(saveJira(unusable));
      expect(refusal).toMatchObject({ error: { kind: 'invalid_argument' } });
      expect(JSON.stringify(refusal)).not.toContain(JIRA_TOKEN);
    }
    expect(credentials.rows.size).toBe(0);
    expect(mockReceipts).toEqual([]);
  });

  it('are saved only from a signed-in person’s own app', () => {
    const cases: [WebCoreAuth | undefined, boolean][] = [
      [{ kind: 'browser', sessionId: 1 }, true],
      [{ kind: 'desktop-key', userApiKeyId: 3 }, true],
      [undefined, false],
      [{ kind: 'agent-chat', chatId: 'c-1' }, false],
      [{ kind: 'agent-connection', agentConnectionId: 1 }, false],
      [{ kind: 'cloud-run', executionId: 'e-1' }, false],
    ];
    for (const [auth, allowed] of cases)
      expect([
        auth,
        SAVE.definition.requiredGrants.every((grant) =>
          webCoreGrants('user:u-1', auth).has(grant),
        ),
      ]).toEqual([auth, allowed]);
  });

  it('reach the person’s runs as one recorded secret, with every form of a token hidden from output', async () => {
    await saveJira();
    const staged = await stage();
    expect(await stagedValues()).toEqual({ CANOPY_JIRA_API_KEY: JIRA_KEY });
    expect(staged.bindings).toEqual([
      {
        name: 'CANOPY_JIRA_API_KEY',
        source: { kind: 'integration-token', provider: 'jira' },
      },
    ]);
    expect(audit.batches[0]?.reads).toEqual([
      { ...staged.fingerprints[0], source: 'jira', scopeKey: null },
    ]);
    const basic = Buffer.from(`${JIRA_CONNECTION.email}:${JIRA_TOKEN}`);
    for (const value of [
      JIRA_KEY,
      JIRA_TOKEN,
      JSON.stringify(JIRA_TOKEN).slice(1, -1),
      encodeURIComponent(JIRA_TOKEN),
      `Basic ${basic.toString('base64')}`,
    ])
      expect(staged.guard.carriesSecret({ text: `x ${value} y` })).toBe(true);
    expect(staged.guard.carriesSecret({ text: JIRA_CONNECTION.site })).toBe(
      false,
    );
    expect(
      JSON.stringify([audit.batches, staged.fingerprints, staged.bindings]),
    ).not.toContain(JIRA_TOKEN);
  });

  it('never reach an organization’s run, another person’s, or any while Jira is off', async () => {
    jiraChecks = 0;
    expect(await names()).toEqual([]);
    expect(jiraChecks).toBe(0);
    await saveJira();
    expect(await names()).toEqual(['CANOPY_JIRA_API_KEY']);
    expect(await names(personal('u-2'))).toEqual([]);
    expect(
      await stagedValues({ owner: { kind: 'organization', id: ORG } }),
    ).toEqual({});
    mockJira.offered = false;
    expect(await names()).toEqual([]);
  });

  it('leave a run its other keys when they can’t be read', async () => {
    await saveJira();
    await setKey();
    const sealed = credentials.rows.get('u-1:jira.apiToken');
    const linearRow = credentials.rows.get('u-1:linear.apiToken');
    if (!sealed || !linearRow) throw new Error('not stored');
    for (const damaged of [
      { ...sealed, secretEnc: sealed.secretEnc.slice(0, 40) },
      { ...sealed, keyVersion: 'v99' },
      linearRow,
    ]) {
      credentials.rows.set('u-1:jira.apiToken', damaged);
      expect(await names()).toEqual(['CANOPY_LINEAR_API_KEY']);
    }
    await saveCloudIntegrationCredential(
      credentials,
      'u-1',
      'jira.apiToken',
      '{"version":2,"connections":[]}',
    );
    expect(await names()).toEqual(['CANOPY_LINEAR_API_KEY']);
  });

  it('follow the flag of the run’s own person, off for one who is gone or when it can’t be read', async () => {
    expect(await isIssueTrackerChoiceEnabledForUser('u-1')).toBe(false);
    expect(mockJira.asked).toEqual([]);
    mockAccount = {
      externalId: 'u-1',
      email: 'ada@acme.example',
      name: null,
      role: null,
      organizationUsers: [],
      organizationTeamUsers: [],
    };
    for (const answer of [true, false, new Error('away')]) {
      mockJira.offered = answer;
      expect(await isIssueTrackerChoiceEnabledForUser('u-1')).toBe(
        answer === true,
      );
      expect(mockJira.asked.at(-1)).toEqual([
        'canopy-desktop-issue-tracker-jira',
        expect.objectContaining({ kind: 'user', key: 'u-1' }),
      ]);
    }
  });
});
