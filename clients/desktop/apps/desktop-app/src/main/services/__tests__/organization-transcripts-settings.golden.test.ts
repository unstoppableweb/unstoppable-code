/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { installPreferencesNormalizationEnvironment } from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type { TelemetryTurnPayload } from '@canopy/protocol';
import { ORG_TRANSCRIPT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { SettingsOperationError } from '@canopy/protocol/settings';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { SharedRunCreateRequest } from '@canopy/protocol/runs';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type { OrganizationTranscriptSettingsCalls } from '../../organization-capabilities/web-core-calls';
import { registerPairedComputerDaemonRouteSuite } from '../../canopy-runtime/__tests__/paired-computer-daemon-route-suite';
import { registerDaemonChatStoredAttachmentsSuite } from '../../canopy-runtime/__tests__/daemon-chat-stored-attachments-suite';
import { registerDaemonChatTurnRecordsRouteSuite } from '../../canopy-runtime/__tests__/daemon-chat-turn-records-route-suite';
import { registerPairedChatReadsSuite } from '../../canopy-runtime/__tests__/paired-chat-reads-suite';
import { registerPairedPhoneFileNamesSuite } from '../../canopy-runtime/__tests__/paired-phone-file-names-suite';
import { registerPairedPlannedTimeSuite } from '../../canopy-runtime/__tests__/paired-planned-time-suite';
import { registerPairedWorkflowScopeSuite } from '../../canopy-runtime/__tests__/paired-workflow-scope-suite';
import { registerClaudeTerminalPlanDeliveryGolden } from '../../terminal/__tests__/claude-terminal-plan-delivery-suite';
import { registerClaudeTerminalWatcherRecoveryGolden } from '../../terminal/__tests__/claude-terminal-watcher-recovery-suite';
import {
  FakeTerminalChat,
  overriding,
  withFlippedMain,
} from '../../terminal/__tests__/daemon-claude-terminal-chat-route-suite';
import { registerDaemonClaudeTerminalChatSessionGolden } from '../../terminal/__tests__/daemon-claude-terminal-chat-session-suite';
import { organizationTranscriptsOrchestration } from '../organization-transcripts-settings';
import { downloadOrganizationTranscript } from '../organization-transcript-download';
import {
  mapTrackedPlanToPlanPayload,
  prepareTelemetryBody as prepareDaemonBody,
} from '../../../../../core-daemon/src/telemetry-sync/helpers';
import { DaemonTelemetrySyncService } from '../../../../../core-daemon/src/telemetry-sync/service';
import { createDaemonPreferenceModelFacts } from '../../../../../core-daemon/src/preference-model-facts';
import { prepareTelemetryBody as prepareDesktopBody } from '@canopy/desktop-shared/lib/telemetry-mapping';
import {
  CREDENTIAL_HEADER_NAMES,
  redactSecrets,
} from '@canopy/protocol/secret-redaction';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';

jest.mock('../files-service', () => ({
  listFileTreeRoots: jest.fn(),
}));

jest.setTimeout(120_000);

const ORG = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const EXPORT = '33333333-3333-4333-8333-333333333333';
const ACCOUNT = 'account-1';
const SESSION_PATH = `/api/v1/settings/organization/${ORG}/transcripts/sessions/${SESSION}/download?format=md`;
const EXPORT_PATH = `/api/v1/settings/organization/${ORG}/transcripts/exports/${EXPORT}/download`;

function fakeCalls(
  calls: unknown[],
  refuse?: CanopyClientError,
): OrganizationTranscriptSettingsCalls {
  const answer = <T>(name: string, value: unknown, result: T): Promise<T> => {
    calls.push([name, value]);
    return refuse ? Promise.reject(refuse) : Promise.resolve(result);
  };
  const exportRow = {
    id: EXPORT,
    status: 'preparing' as const,
    requestedAt: '2026-11-24T00:00:00.000Z',
    requestedBy: null,
    from: '2026-10-25T00:00:00.000Z',
    to: '2026-11-24T00:00:00.000Z',
    includePlans: false,
    includeSummaries: false,
    sessionCount: null,
    sizeBytes: null,
    readyAt: null,
    expiresAt: null,
    failureReason: null,
  };
  const fake: OrganizationTranscriptSettingsCalls = {
    sessions: (p) =>
      answer('sessions.list', p, { sessions: [], nextCursor: null }),
    session: (p) =>
      answer('session.get', p, {
        session: {
          id: SESSION,
          member: { id: null, name: null, formerMember: true },
          project: { id: ORG, name: 'Web' },
          branchName: 'main',
          firstActivityAt: '2026-11-24T00:00:00.000Z',
          lastActivityAt: '2026-11-24T00:00:00.000Z',
          turnCount: 0,
          model: null,
          totalCostUsd: null,
          status: 'done' as const,
        },
        turns: [],
        nextTurnsCursor: null,
      }),
    exports: (p) =>
      answer('exports.list', p, {
        exports: [],
        nextCursor: null,
        activeExport: null,
        storageAvailable: true,
      }),
    estimate: (p) =>
      answer('exports.estimate', p, {
        sessionCount: 0,
        approximateBytes: 0,
        tooLarge: false,
        sessionLimit: 5000,
      }),
    accessEvents: (p) =>
      answer('accessEvents.list', p, { events: [], nextCursor: null }),
    createExport: (p, key) =>
      answer('exports.create', { ...p, key }, exportRow),
    deleteExport: (p, key) =>
      answer('exports.delete', { ...p, key }, exportRow),
  };
  return fake;
}

const RANGE = {
  organizationId: ORG,
  from: '2026-10-25T00:00:00.000Z',
  to: '2026-11-24T00:00:00.000Z',
};

describe('settings entries', () => {
  it('reach core.organizationTranscripts.* with keys passed through', async () => {
    const calls: unknown[] = [];
    const getCalls = (): Promise<OrganizationTranscriptSettingsCalls> =>
      Promise.resolve(fakeCalls(calls));
    const run = (
      name: Parameters<typeof organizationTranscriptsOrchestration>[0],
      input: unknown,
    ): Promise<unknown> => {
      const operation = organizationTranscriptsOrchestration(
        name,
        input,
        getCalls,
      );
      if (operation === null) throw new Error(`${name} not orchestrated`);
      return operation();
    };
    await run('organization.transcripts.sessions', RANGE);
    await run('organization.transcripts.session', {
      organizationId: ORG,
      sessionId: SESSION,
    });
    await run('organization.transcripts.exports', { organizationId: ORG });
    await run('organization.transcripts.exports.estimate', {
      ...RANGE,
      includePlans: true,
      includeSummaries: false,
    });
    await run('organization.transcripts.accessEvents', { organizationId: ORG });
    await run('organization.transcripts.exports.create', {
      ...RANGE,
      includePlans: false,
      includeSummaries: true,
      idempotencyKey: 'key-1',
    });
    await run('organization.transcripts.exports.delete', {
      organizationId: ORG,
      exportId: EXPORT,
      idempotencyKey: 'key-2',
    });
    expect(calls.map((call) => (call as [string])[0])).toEqual([
      'sessions.list',
      'session.get',
      'exports.list',
      'exports.estimate',
      'accessEvents.list',
      'exports.create',
      'exports.delete',
    ]);
    expect(calls[5]).toEqual([
      'exports.create',
      { ...RANGE, includePlans: false, includeSummaries: true, key: 'key-1' },
    ]);
    expect(calls[6]).toEqual([
      'exports.delete',
      { organizationId: ORG, exportId: EXPORT, key: 'key-2' },
    ]);
    expect(
      organizationTranscriptsOrchestration(
        'organization.settings.projectDefaults',
        { organizationId: ORG },
        getCalls,
      ),
    ).toBeNull();
  });

  it('maps web core refusals to the settings errors the web routes answer', async () => {
    const refusal = (kind: string, code?: string): CanopyClientError =>
      new CanopyClientError({
        kind,
        message: 'refused',
        ...(code === undefined ? {} : { code }),
        retry: { kind: 'never' },
      } as never);
    const settle = async (error: CanopyClientError): Promise<unknown> => {
      const operation = organizationTranscriptsOrchestration(
        'organization.transcripts.exports.create',
        {
          ...RANGE,
          includePlans: false,
          includeSummaries: false,
          idempotencyKey: 'k',
        },
        () => Promise.resolve(fakeCalls([], error)),
      );
      return operation?.().catch((caught: unknown) => caught);
    };
    expect(
      await settle(
        refusal('failed_precondition', ORG_TRANSCRIPT_ERROR_CODES.tooLarge),
      ),
    ).toMatchObject({
      status: 422,
      serverCode: ORG_TRANSCRIPT_ERROR_CODES.tooLarge,
    });
    expect(
      await settle(
        refusal('conflict', ORG_TRANSCRIPT_ERROR_CODES.activeExportExists),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      await settle(
        refusal('resource_exhausted', ORG_TRANSCRIPT_ERROR_CODES.rateLimited),
      ),
    ).toMatchObject({ status: 429 });
    expect(await settle(refusal('permission_denied'))).toMatchObject({
      code: 'forbidden',
    });
    expect(await settle(refusal('not_found'))).toMatchObject({
      code: 'not_found',
    });
    expect(await settle(refusal('capability_unavailable'))).toMatchObject({
      code: 'unsupported_server',
    });
    const unknown = await settle(refusal('internal'));
    expect(unknown).toBeInstanceOf(SettingsOperationError);
    expect(unknown).toMatchObject({ code: 'uncertain' });
  });
});

describe('download channel', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'org-transcripts-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  type Deps = Parameters<typeof downloadOrganizationTranscript>[1];
  function deps(
    overrides: Partial<Omit<Deps, 'choosePath'>> = {},
    { cancelDialog = false }: { cancelDialog?: boolean } = {},
  ): {
    fetch: jest.Mock;
    choosePath: jest.Mock;
    deps: Deps;
  } {
    const choosePath = jest.fn((name: string): Promise<string | null> =>
      Promise.resolve(cancelDialog ? null : join(directory, name)),
    );
    const fetch = jest.fn((): Promise<Response> =>
      Promise.resolve(
        new Response('# transcript\n', {
          status: 200,
          headers: { 'content-length': '13' },
        }),
      ),
    );
    return {
      fetch,
      choosePath,
      deps: {
        signedInAccountId: (): Promise<string> => Promise.resolve(ACCOUNT),
        readCredentials: (): Promise<{ baseUrl: string; apiKey: string }> =>
          Promise.resolve({
            baseUrl: 'https://canopy.example/app',
            apiKey: 'csk_key',
          }),
        fetch,
        ...overrides,
        choosePath,
      },
    };
  }

  it('is a local-only channel', () => {
    expect(IPC_CHANNELS.accountOrganizationSettingsDownloadTranscript).toBe(
      'account-organization-settings:download-transcript',
    );
    expect(
      IPC_REMOTE_DISPOSITIONS.accountOrganizationSettingsDownloadTranscript,
    ).toBe('blocked');
  });

  it('accepts only the two download routes, never an origin', async () => {
    for (const path of [
      'https://evil.example/api/v1/x',
      `/api/v1/settings/organization/${ORG}/transcripts/sessions/${SESSION}`,
      `/api/v1/settings/organization/${ORG}/transcripts/sessions/${SESSION}/download?format=html`,
      `/api/v1/settings/organization/${ORG}/transcripts/exports/../download`,
      `/api/v1/settings/organization/${ORG}%2F/transcripts/exports/${EXPORT}/download`,
    ]) {
      const { deps: d, fetch, choosePath } = deps();
      await expect(
        downloadOrganizationTranscript(
          { accountId: ACCOUNT, path, suggestedName: 'a.md' },
          d,
        ),
      ).resolves.toEqual({ ok: false, reason: 'invalid' });
      expect(fetch).not.toHaveBeenCalled();
      expect(choosePath).not.toHaveBeenCalled();
    }
    const { deps: d } = deps();
    await expect(
      downloadOrganizationTranscript(
        {
          accountId: ACCOUNT,
          path: EXPORT_PATH,
          suggestedName: 'x.zip',
          origin: 'https://evil.example',
        },
        d,
      ),
    ).resolves.toEqual({ ok: false, reason: 'invalid' });
  });

  it('asks where to save before any request, and a cancel makes none', async () => {
    const { deps: d, fetch, choosePath } = deps({}, { cancelDialog: true });
    await expect(
      downloadOrganizationTranscript(
        {
          accountId: ACCOUNT,
          path: SESSION_PATH,
          suggestedName: '../../etc/passwd',
        },
        d,
      ),
    ).resolves.toEqual({ ok: true, saved: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(choosePath).toHaveBeenCalledWith('passwd');
  });

  it("saves from the account's own origin with its own key", async () => {
    const { deps: d, fetch } = deps();
    await expect(
      downloadOrganizationTranscript(
        { accountId: ACCOUNT, path: SESSION_PATH, suggestedName: 'main.md' },
        d,
      ),
    ).resolves.toEqual({ ok: true, saved: true });
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe(`https://canopy.example${SESSION_PATH}`);
    expect(init).toMatchObject({
      redirect: 'error',
      headers: { authorization: 'Bearer csk_key' },
    });
    expect(await readFile(join(directory, 'main.md'), 'utf8')).toBe(
      '# transcript\n',
    );
    expect(await readdir(directory)).toEqual(['main.md']);
  });

  it('removes its temporary file when the stream comes up short', async () => {
    const { deps: d } = deps({
      fetch: jest.fn((): Promise<Response> =>
        Promise.resolve(
          new Response('short', {
            status: 200,
            headers: { 'content-length': '999' },
          }),
        ),
      ),
    });
    await expect(
      downloadOrganizationTranscript(
        { accountId: ACCOUNT, path: EXPORT_PATH, suggestedName: 'export.zip' },
        d,
      ),
    ).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(await readdir(directory)).toEqual([]);
  });

  it('refuses another account and maps an expired export', async () => {
    const other = deps({
      signedInAccountId: (): Promise<string> => Promise.resolve('someone-else'),
    });
    await expect(
      downloadOrganizationTranscript(
        { accountId: ACCOUNT, path: EXPORT_PATH, suggestedName: 'x.zip' },
        other.deps,
      ),
    ).resolves.toEqual({ ok: false, reason: 'unauthenticated' });
    const gone = deps({
      fetch: jest.fn((): Promise<Response> =>
        Promise.resolve(new Response(null, { status: 410 })),
      ),
    });
    await expect(
      downloadOrganizationTranscript(
        { accountId: ACCOUNT, path: EXPORT_PATH, suggestedName: 'x.zip' },
        gone.deps,
      ),
    ).resolves.toEqual({ ok: false, reason: 'gone' });
  });
});

registerPairedComputerDaemonRouteSuite();

registerPairedChatReadsSuite();
registerPairedPlannedTimeSuite();
registerDaemonChatStoredAttachmentsSuite();
registerPairedPhoneFileNamesSuite();
registerPairedWorkflowScopeSuite();
registerDaemonChatTurnRecordsRouteSuite();

describe('sharing a run whose chats core-daemon owns', () => {
  const PROJECT = 'shared-project';
  const MARKERS: Readonly<Record<string, object | undefined>> = {
    organization: { shareScope: 'organization', organizationId: ORG },
    team: { shareScope: 'team', teamId: 'team-1' },
    private: { shareScope: 'private' },
    unshared: undefined,
  };
  const CHATS = [...Object.keys(MARKERS), 'unreachable'];

  const finishedTurn = (chatId: string): object => ({
    id: `turn-${chatId}`,
    eventType: 'worktree_chat',
    status: 'success',
    provider: 'claude',
    label: 'Finished turn',
    startedAt: '2026-12-24T00:00:00.000Z',
    projectId: PROJECT,
    worktreeId: `worktree-${chatId}`,
    chatId,
    tokens: {
      input: 1,
      output: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
    toolUseCount: 0,
  });

  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 100; turn += 1)
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
  };

  async function withSharing(
    use: (sharing: {
      readonly published: SharedRunCreateRequest[];
      readonly read: string[];
      readonly failed: unknown[];
      readonly finishTurns: () => void;
    }) => Promise<void>,
  ): Promise<void> {
    const published: SharedRunCreateRequest[] = [];
    const read: string[] = [];
    const failed: unknown[] = [];
    let listener: ((event: unknown) => void) | undefined;
    const observability = {
      getRetentionDays: (): number => 30,
      loadHistory: (): Promise<unknown> =>
        Promise.resolve({ entries: CHATS.map(finishedTurn) }),
      recordSessionDiagnostic: (record: { chatId: string }): void => {
        failed.push(record.chatId);
      },
      subscribe: (next: (event: unknown) => void): (() => void) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    };
    const query = (
      operation: string,
      { scope }: { scope: { worktreeId: string } },
    ): Promise<unknown> => {
      const chatId = scope.worktreeId.replace('worktree-', '');
      read.push(chatId);
      if (operation !== 'core.chat.snapshot.get' || chatId === 'unreachable')
        return Promise.reject(new Error('The chats could not be read.'));
      const marker = MARKERS[chatId];
      const saved = marker && {
        sharedRun: { ...marker, externalId: 'run-1', sharedAt: '2026-12-24' },
      };
      return Promise.resolve({
        tabs: {
          activeTabId: chatId,
          items: [
            { chatId, kind: 'chat', title: chatId, createdAt: '', saved },
          ],
        },
        archives: [],
      });
    };
    const mocks: Record<string, Record<string, unknown>> = {
      '../../observability': { getObservabilityService: () => observability },
      '../../services/telemetry-sync-service': {
        getTelemetrySyncService: () => ({
          ingestSessionForShare: () =>
            Promise.resolve({
              status: 'ok',
              workspaceLocalId: 'workspace',
              worktreeLocalId: 'worktree',
            }),
        }),
      },
      '../../services/diff-service': {
        readDiff: () => Promise.resolve({ patch: '' }),
      },
      '../../runs/canopy-server-client': {
        createSharedRun: (request: SharedRunCreateRequest) => {
          published.push(request);
          return Promise.resolve({ externalId: 'run-1' });
        },
      },
      '../../lib/daemon-publication-comment-route': {
        commentAccountId: () => Promise.resolve('account-1'),
        watchPublicationComments: () => Promise.resolve(),
      },
      '../../lib/work-owner': {
        resolveWorkOwnerOrganization: () => Promise.resolve({ kind: 'none' }),
      },
      '../../lib/workspace-context-service': {
        getWorkspaceContextService: () => ({
          getState: () => ({ context: { kind: 'personal' } }),
        }),
      },
      '../../lib/org-billing-state': {
        resolveLapsedOrganizationNames: () => Promise.resolve([]),
      },
      '../../lib/canopy-cloud-account-store': {
        getCanopyCloudCredentials: () => Promise.resolve({ teams: [] }),
      },
      '../../lib/worktree-summary-persistence': {
        readWorktreeSummary: () => Promise.resolve(null),
      },
      '../../lib/plan-persistence': {
        listTrackedPlans: () => Promise.resolve([]),
      },
      '../../canopy-runtime/desktop-runtime': {
        getActiveDesktopRuntimeIfAccepting: () => ({
          daemonChatStatePort: {},
          query,
        }),
      },
    };
    await withFlippedMain(
      new FakeTerminalChat(),
      () =>
        use({
          published,
          read,
          failed,
          finishTurns: () => {
            listener?.({ type: 'entries', entries: CHATS.map(finishedTurn) });
          },
        }),
      Object.fromEntries(
        Object.entries(mocks).map(([path, overrides]) => [
          path,
          overriding(path, overrides),
        ]),
      ),
    );
  }

  it('publishes the chosen chat to the chosen organization only', async () => {
    await withSharing(async ({ published }) => {
      const { shareRun } = await import('../../lib/shared-run-sync');
      await expect(
        shareRun({
          projectId: PROJECT,
          worktreeId: 'worktree-unshared',
          chatId: 'unshared',
          shareScope: 'organization',
          organizationId: ORG,
        }),
      ).resolves.toEqual({ externalId: 'run-1' });
      expect(published).toMatchObject([
        {
          clientChatId: 'unshared',
          shareScope: 'organization',
          organizationId: ORG,
          rollup: { turnCount: 1 },
        },
      ]);
    });
  });

  it('updates only the chats core-daemon says are shared', async () => {
    await withSharing(async ({ published, read, failed, finishTurns }) => {
      const { getSharedRunAutoUpdater } =
        await import('../shared-run-auto-updater');
      const updater = getSharedRunAutoUpdater();
      updater.start();
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        finishTurns();
        jest.advanceTimersByTime(10_000);
      } finally {
        jest.useRealTimers();
      }
      await settle();
      updater.shutdown();
      expect([...read].sort()).toEqual([...CHATS].sort());
      expect(failed).toEqual(['unreachable']);
      expect(
        published.sort((left, right) =>
          left.clientChatId.localeCompare(right.clientChatId),
        ),
      ).toMatchObject([
        {
          clientChatId: 'organization',
          shareScope: 'organization',
          organizationId: ORG,
          preserveExistingOwner: true,
        },
        {
          clientChatId: 'team',
          shareScope: 'team',
          teamId: 'team-1',
          preserveExistingOwner: true,
        },
      ]);
    });
  });
});

registerDaemonClaudeTerminalChatSessionGolden();
registerClaudeTerminalWatcherRecoveryGolden();
registerClaudeTerminalPlanDeliveryGolden();

const CANARY = 'made-up-canary';
const HIDDEN = '<redacted>';
const KEY_BEGIN = `-----BEGIN ${'PRIVATE'} KEY-----`;
const KEY_END = `-----END ${'PRIVATE'} KEY-----`;

const claudeResult = (content: string): string =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', content }] },
  });
const codexOutput = (output: string): string =>
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      output: JSON.stringify({ output }),
    },
  });

const SECRET_TEXTS = [
  `HOST=db\ntoken=${CANARY}\nMODE=kept`,
  `config:\n\tpassword: "${CANARY}"\n\tMODE: kept`,
  `GET /\r\nAuthorization: Basic ${CANARY}\r\nMODE: kept`,
  `TOKEN="quoted"\npassword=${CANARY}\nMODE=kept`,
  `{\n  "password": "${CANARY}",\n  "MODE": "kept"\n}`,
];

const PIECES = [
  'Authorization:',
  'Authorization: Basic',
  'Cookie: ',
  'X-Api-Key:',
  'password:',
  'token=',
  'Bearer ',
  '/Users/',
  '"quoted"',
  '[',
  'kept',
];

function randomBody(pick: (count: number) => number): {
  body: string;
  secrets: string[];
} {
  const secrets: string[] = [];
  const secret = (): string => {
    const value = `735194${100 + secrets.length}`;
    secrets.push(value);
    return value;
  };
  const text = (): string =>
    Array.from({ length: 1 + pick(4) }, () =>
      pick(3) === 0 ? secret() : (PIECES[pick(PIECES.length)] ?? ''),
    ).join(['', ' ', '\n'][pick(3)]);
  const value = (depth: number): unknown => {
    const kind = depth > 2 ? 0 : pick(7);
    if (kind === 6) return Number(secret());
    if (kind === 5) return JSON.stringify(value(depth + 1));
    if (kind === 4)
      return Array.from({ length: 1 + pick(3) }, () => value(depth + 1));
    if (kind === 3)
      return Object.fromEntries(
        Array.from({ length: 1 + pick(3) }, (_, index) => [
          pick(2) === 0 ? `k${index}` : text(),
          value(depth + 1),
        ]),
      );
    return text();
  };
  const body = Array.from({ length: 1 + pick(3) }, () =>
    pick(4) === 0 ? text() : JSON.stringify(value(0)),
  ).join('\n');
  return { body, secrets };
}

function countRecords(body: string): number {
  return body.split('\n').filter((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return typeof parsed === 'object' && parsed !== null;
    } catch {
      return false;
    }
  }).length;
}

describe.each([
  ['core-daemon', prepareDaemonBody],
  ['the desktop app', prepareDesktopBody],
])('a transcript or plan body prepared by %s', (_name, prepare) => {
  it.each([
    ['Claude', claudeResult],
    ['Codex', codexOutput],
  ])(
    'hides every secret after a line break inside a %s line',
    (_provider, line) => {
      for (const text of SECRET_TEXTS) {
        const body = prepare(line(text));
        expect(body).not.toContain(CANARY);
        expect(body).toContain('<redacted>');
        expect(prepare(body)).toBe(body);
      }
      const plain = line('first\nsecond "quoted" \\ third');
      expect(prepare(plain)).toBe(plain);
      expect(prepare(line(`HOST=db\ntoken=${CANARY}\nMODE=kept`))).toBe(
        line('HOST=db\ntoken=<redacted>\nMODE=kept'),
      );
    },
  );

  it('keeps decoding the other lines after a cut one, and still hides what spans lines', () => {
    const cut = claudeResult('one\ntwo').slice(0, -4);
    const secret = claudeResult(`one\ntoken=${CANARY}`);
    expect(prepare([cut, secret, cut].join('\n'))).toBe(
      [cut, claudeResult('one\ntoken=<redacted>'), cut].join('\n'),
    );
    expect(
      prepare(`# Plan\n${KEY_BEGIN}\n${CANARY}\n${KEY_END}\nMail a@b.co`),
    ).toBe('# Plan\n<redacted-private-key>\nMail <redacted-email>');
    const cutKey = claudeResult(`${KEY_BEGIN}\n${CANARY}`);
    const wholeKey = claudeResult(`${KEY_BEGIN}\nother\n${KEY_END}`);
    expect(prepare([cutKey, wholeKey].join('\n'))).not.toContain(CANARY);
  });

  it('hides what is nested too deep to read instead of failing', () => {
    const deep = `{"list":${'['.repeat(20_000)}"a\\ntoken=${CANARY}"${']'.repeat(20_000)}}`;
    expect(prepare(deep)).not.toContain(CANARY);
  });

  it.each([
    [
      'text that was encoded twice',
      { t: JSON.stringify(`a\ntoken=${CANARY}`) },
      { t: JSON.stringify('a\ntoken=<redacted>') },
    ],
    [
      'JSON lines printed by a command',
      { out: `${claudeResult(`a\ntoken=${CANARY}`)}\n${claudeResult('kept')}` },
      {
        out: `${claudeResult('a\ntoken=<redacted>')}\n${claudeResult('kept')}`,
      },
    ],
    [
      'a quoted string on its own line',
      `a\ntoken=${CANARY}`,
      'a\ntoken=<redacted>',
    ],
    [
      'an object key',
      { answers: { [`Use?\ntoken=${CANARY}`]: 'kept' } },
      { answers: { 'Use?\ntoken=<redacted>': 'kept' } },
    ],
    [
      'an address after a tab',
      { out: '\t10.1.2.3' },
      { out: '\t<redacted-ip>' },
    ],
    [
      'a password in angle brackets',
      { out: JSON.stringify({ password: `<${CANARY}>` }), next: '<Winter>' },
      { out: JSON.stringify({ password: HIDDEN }), next: '<Winter>' },
    ],
    ...['\n', '\t', '\r'].flatMap((space) =>
      [0, 1, 2].map((depth): [string, unknown, unknown] => {
        const nest = (value: unknown): unknown =>
          Array.from({ length: depth }).reduce<unknown>(
            (inner) => ({ content: JSON.stringify(inner) }),
            value,
          );
        return [
          `JSON ${depth} levels deep with an email address after ${JSON.stringify(space)}`,
          nest({ note: `hi${space}a@b.co`, out: `x\ntoken=${CANARY}` }),
          nest({ note: 'hi\n<redacted-email>', out: 'x\ntoken=<redacted>' }),
        ];
      }),
    ),
    [
      'a JSON line above an email address',
      { log: `${claudeResult(`a\ntoken=${CANARY}`)}\na@b.co` },
      {
        log: `${claudeResult('a\ntoken=<redacted>')}\n<redacted-email>`,
      },
    ],
    [
      'JSON with an email address after an escaped bracket',
      {
        log: JSON.stringify({
          t: JSON.stringify({ to: '<a@b.co>', out: `x\ntoken=${CANARY}` }),
        }).replace('<', '\\u003c'),
      },
      {
        log: JSON.stringify({
          t: JSON.stringify({
            to: '</<redacted-email>>',
            out: 'x\ntoken=<redacted>',
          }),
        }),
      },
    ],
    ...[1, 2].map((depth): [string, unknown, unknown] => {
      const nest = (value: unknown, quote: string): unknown => ({
        log: Array.from({ length: depth }).reduce<string>(
          (inner) => JSON.stringify({ t: inner }).replaceAll('\\"', quote),
          JSON.stringify(value),
        ),
      });
      return [
        `JSON ${depth} levels deep with an email address after a quote written as \\u0022`,
        nest(
          { to: 'a@b.co', cc: '@b.co', password: { value: CANARY } },
          '\\u0022',
        ),
        nest(
          {
            to: '/<redacted-email>',
            cc: '/<redacted-email>',
            password: HIDDEN,
          },
          '\\"',
        ),
      ];
    }),
    ...Object.entries({
      '\\u005cu0022': '"',
      '\\u005cu000a': '\n',
      '\\u005cn': '\n',
      '\\u005cu005cu005cu005cu005cu0022': '',
    }).map(([escape, decoded]): [string, unknown, unknown] => [
      `JSON inside JSON with an email address after ${escape}`,
      {
        log: JSON.stringify({
          t: JSON.stringify({
            to: '1a@b.co 1@b.co',
            password: { value: CANARY },
          }),
        }).replaceAll('1', escape),
      },
      {
        log: JSON.stringify({
          t: JSON.stringify({
            to: `${decoded}/<redacted-email> ${decoded}/<redacted-email>`,
            password: HIDDEN,
          }),
        }),
      },
    ]),
    ...['CORP\\u1234@corp.com', 'CORP\\u12345678@corp.com'].map(
      (login): [string, unknown, unknown] => [
        `text next to the login ${login}`,
        { out: login, log: `a\ntoken=${CANARY}` },
        { out: 'CORP/<redacted-email>', log: 'a\ntoken=<redacted>' },
      ],
    ),
    [
      'a login after \\u005c and a login that starts like an escape',
      {
        log: '{"t":"CORP\\u005cnina@corp.com"}',
        out: 'a\nCORP\\u00221234@corp.com',
      },
      {
        log: '{"t":"CORP/<redacted-email>"}',
        out: 'a\nCORP/<redacted-email>',
      },
    ],
    [
      'a home folder before a host name with an underscore',
      { out: 'cd /home/ci\\u003cdeploy@build_host.internal> ok' },
      { out: 'cd <user-home> ok' },
    ],
    ...['/home/ci', '/Users/ci'].flatMap((folder) =>
      ['\\u0026', '\\u0022'].map((escape): [string, unknown, unknown] => [
        `the folder ${folder} joined to an email address and more text by ${escape}`,
        { out: `cd ${folder}${escape}a@b.co,${CANARY} ok` },
        { out: 'cd <user-home> ok' },
      ]),
    ),
    [
      'text that already has private-use characters',
      { out: `\ue000 \ue001 /home/ci\\u0026a@b.co,${CANARY} \\u003ca@b.co` },
      { out: '\ue000 \ue001 <user-home> /<redacted-email>' },
    ],
    [
      'text next to a package version and a host name with an underscore, both after an escaped bracket',
      {
        out: 'x\\u003cpkg@1.0.rc1> \\u003cdeploy@build_host.internal>',
        log: `a\ntoken=${CANARY}`,
      },
      {
        out: 'x\\u003cpkg@1.0.rc1> \\u003cdeploy@build_host.internal>',
        log: 'a\ntoken=<redacted>',
      },
    ],
  ])('masks only the secret in %s', (_shape, source, masked) => {
    const body = prepare(JSON.stringify(source));
    expect(body).toBe(JSON.stringify(masked));
    expect(prepare(body)).toBe(body);
  });

  it.each([
    ['a header ends a value', { out: `Cookie: ${CANARY}`, next: 'lost' }],
    [
      'the header is in JSON inside a value',
      { out: JSON.stringify({ h: `Cookie: ${CANARY}`, next: 'lost' }) },
    ],
    ['it is curl -v output', { out: `> Authorization: Basic ${CANARY}\n> x` }],
    [
      'the header and its value are two list items',
      ['curl', '-H', 'Authorization:', 'Basic', CANARY, 'url'],
    ],
    [
      'the header is nested too deep to read',
      {
        out: `${'['.repeat(20_000)}"Cookie:"${']'.repeat(20_000)}`,
        next: CANARY,
      },
    ],
  ])(
    'hides a whole JSON line, and only that line, when %s',
    (_shape, source) => {
      const kept = claudeResult('a\nb');
      const body = prepare([kept, JSON.stringify(source), kept].join('\n'));
      expect(body).toBe([kept, `"${HIDDEN}"`, kept].join('\n'));
      expect(prepare(body)).toBe(body);
    },
  );

  it('hides a value that JSON reads before its header', () => {
    expect(prepare(`{"2":"Authorization: Basic","1":"${CANARY}"}`)).toBe(
      `"${HIDDEN}"`,
    );
    expect(prepare(`{"a":"Cookie:","a":"${CANARY}"}`)).toBe(`"${HIDDEN}"`);
  });

  it('hides a JSON line that follows its label', () => {
    expect(
      prepare(
        `password:\n${JSON.stringify(`${CANARY}\\x`)}\nCookie:\n\n["sid=${CANARY}"]\n["kept"]`,
      ),
    ).toBe(`password:\n"${HIDDEN}"\nCookie: ${HIDDEN}\n["kept"]`);
    const far = `password:${' '.repeat(80)}`;
    expect(prepare(`${far}\n[12345678]\n["kept"]`)).toBe(
      `${far}\n"${HIDDEN}"\n["kept"]`,
    );
  });

  it('masks text between JSON lines as one block', () => {
    const line = claudeResult('a\nb');
    expect(
      prepare(
        `${line}\npassword:\n${CANARY}\nCookie:\n42\npassword:\n"${CANARY}"\n[INFO] kept\n${line}`,
      ),
    ).toBe(
      `${line}\npassword:\n${HIDDEN}\nCookie: ${HIDDEN}\npassword:\n"${HIDDEN}"\n[INFO] kept\n${line}`,
    );
  });

  it('keeps lines that only start like JSON', () => {
    const log = '[INFO] Mail a@b.co';
    const masked = '[INFO] Mail <redacted-email>';
    expect(prepare(`# Plan\n${log}`)).toBe(`# Plan\n${masked}`);
    expect(prepare(`"Cookie: ${CANARY}"\n${log}`)).toBe(
      `"Cookie: ${HIDDEN}\n${masked}`,
    );
    expect(prepare(`Cookie:\n  sid=${CANARY}\n${log}`)).toBe(
      `Cookie: ${HIDDEN}\n${masked}`,
    );
  });

  it('hides a broken line when masking joins lines', () => {
    const broken = claudeResult(`Cookie: ${CANARY}`);
    expect(prepare(`Cookie:\n  sid=${CANARY}\n${broken}\n["kept"]`)).toBe(
      `Cookie: ${HIDDEN}\n"${HIDDEN}"\n["kept"]`,
    );
  });

  it.each([
    ['a list', `["${CANARY}"]`],
    ['an indented list with spaces', `  [ "${CANARY}" ]`],
    ['an object', JSON.stringify({ log: `a\ntoken=${CANARY}` })],
  ])('hides %s under a label when masking joins lines', (_shape, json) => {
    const text = (label: string, last: string): string =>
      `GET /\nCookie:\n  sid=1\n${label}:\n${last}\nkept`;
    const masked = (label: string): string =>
      `GET /\nCookie: ${HIDDEN}\n${label}:\n"${HIDDEN}"\nkept`;
    expect(prepare(text('password', json))).toBe(masked('password'));
    expect(prepare(claudeResult(text('"password"', json)))).toBe(
      claudeResult(masked('"password"')),
    );
  });

  it('keeps other text when masking joins lines', () => {
    expect(prepare('Cookie:\n  sid=1\nMail a@b.co [x]\n["kept"]')).toBe(
      `Cookie: ${HIDDEN}\nMail <redacted-email> [x]\n["kept"]`,
    );
  });

  it('replaces only the line that is nested too deep to read', () => {
    const line = claudeResult('a\nb');
    const deep = `${'['.repeat(1_000_000)}"a\\ntoken=${CANARY}"${']'.repeat(1_000_000)}`;
    expect(prepare([line, deep, line].join('\n'))).toBe(
      [line, '"<redacted>"', line].join('\n'),
    );
  });

  it('hides an email address that an escape joins to a bearer token', () => {
    expect(prepare(`{"out":"Bearer ${CANARY}\\u003ename@corp.com"}`)).toBe(
      '{"out":"Bearer <redacted>/<redacted-email>"}',
    );
  });

  it('hides a secret under a repeated key', () => {
    for (const lead of ['', 'x\\n'])
      expect(prepare(`{"a":"${lead}token=${CANARY}","a":"kept"}`)).toBe(
        '{"a":"kept"}',
      );
  });

  it.each(CREDENTIAL_HEADER_NAMES)('hides the %s header', (name) => {
    expect(prepare(JSON.stringify({ headers: { [name]: CANARY } }))).toBe(
      JSON.stringify({ headers: { [name]: '<redacted>' } }),
    );
  });

  it.each(
    ['', 'Bearer ', 'Basic ', 'token '].flatMap((scheme) =>
      ['', '-token', '-jwt', '-aws-key', '-private-key'].map(
        (kind) => `${scheme}<redacted${kind}>`,
      ),
    ),
  )('leaves a login header alone that is already masked as %s', (value) => {
    const line = `{ "Authorization": "${value}" }`;
    expect(prepare(line)).toBe(line);
  });

  it.each([
    '<redacted-token>realtail',
    'Bearer <redacted>realtail',
    'token <redacted-token>realtail',
    'Basic realvalue',
    'token realvalue',
    'real <redacted-token>',
    'Bearer ',
    'token ',
  ])('hides the whole login header "%s"', (value) => {
    expect(prepare(JSON.stringify({ Authorization: value }))).toBe(
      JSON.stringify({ Authorization: HIDDEN }),
    );
  });

  it.each([
    ['an empty password', '{ "log": "{\\n  \\"password\\": null\\n}" }'],
    ['an empty login header', '{ "Authorization": "" }'],
    ['a pattern', String.raw`{ "pattern": "\\btoken=\\w+" }`],
    ['an escaped quote', String.raw`{ "a": "x\u0022y" }`],
    ['a list 256 levels deep', `${'['.repeat(256)} "a\\nb"${']'.repeat(256)}`],
  ])('leaves a line without a secret exactly as it is: %s', (_shape, line) => {
    expect(prepare(line)).toBe(line);
  });

  it.each([
    '["b","SECRET"]',
    '[["b"],"SECRET"]',
    '[{"b":1},"SECRET"]',
    '[-1,"SECRET"]',
    '[0,"SECRET"]',
    '[9,"SECRET"]',
    '[true,"SECRET"]',
    '[false,"SECRET"]',
    '[null,"SECRET"]',
    ...[' ', '\t', '\n', '\r'].flatMap((space) => [
      `${space}[0,"SECRET"]`,
      `[${space}0,"SECRET"]`,
      `{${space}"b":0,"a":"SECRET"}`,
    ]),
  ])('masks a secret in JSON inside a value: %j', (json) => {
    const inner = (value: string): string =>
      json.replace('SECRET', `a\\ntoken=${value}`);
    expect(prepare(JSON.stringify({ log: inner(CANARY) }))).toBe(
      JSON.stringify({ log: JSON.stringify(JSON.parse(inner(HIDDEN))) }),
    );
  });

  it.each(['{}', '[]'])(
    'hides a broken line when the only JSON line is %s',
    (line) => {
      expect(prepare(`[Cookie:\n${line}`)).toBe(`"${HIDDEN}"`);
    },
  );

  it('never shows a secret, or drops a record, that masking the raw text keeps', () => {
    let state = 11247;
    const pick = (count: number): number => {
      state = (state * 48_271) % 2_147_483_647;
      return state % count;
    };
    let hidden = 0;
    const leaks: string[] = [];
    for (let run = 0; run < 2_000; run += 1) {
      const { body, secrets } = randomBody(pick);
      const raw = redactSecrets(body);
      const masked = prepare(body);
      const hiddenInRaw = secrets.filter((secret) => !raw.includes(secret));
      hidden += hiddenInRaw.length;
      if (
        hiddenInRaw.some((secret) => masked.includes(secret)) ||
        countRecords(masked) !== countRecords(raw)
      )
        leaks.push(body);
    }
    expect(leaks).toEqual([]);
    expect(hidden).toBeGreaterThan(1_000);
  });

  it('measures the limit on the redacted text and cuts at a line', () => {
    const short = claudeResult('a\nb');
    const long = claudeResult(`a\ntoken=${CANARY.repeat(20)}`);
    const redacted = claudeResult('a\ntoken=<redacted>');
    const limit = short.length + 1 + redacted.length;
    expect(prepare(`${short}\n${long}`, limit)).toBe(`${short}\n${redacted}`);
    expect(prepare(`${short}\n${long}`, limit - 1)).toBe(short);
  });
});

it('hashes the redacted body, not the source', () => {
  const plan = mapTrackedPlanToPlanPayload({
    id: 'plan-1',
    title: 'Plan',
    reviewStatus: 'draft',
    content: claudeResult(`a\ntoken=${CANARY}`),
  });
  expect(plan.body).toBe(claudeResult('a\ntoken=<redacted>'));
  expect(plan.contentHash).toBe(
    createHash('sha256')
      .update(plan.body ?? '')
      .digest('hex'),
  );
});

const QUEUE_PROJECT = { id: 'project-1', name: 'Project', type: 'single-repo' };
const QUEUE_PLACE = { projectId: QUEUE_PROJECT.id, worktreeId: 'main' };

const SAVED_AT = '2026-01-01T00:00:00.000Z';

const queuedTurn = (id: string, body: string): TelemetryTurnPayload => ({
  clientTurnId: id,
  eventType: 'worktree_chat',
  status: 'success',
  provider: 'claude',
  label: id,
  startedAt: SAVED_AT,
  body,
});
const NEW_TURN = queuedTurn('new-turn', 'a new turn');

interface SavedTurn {
  readonly id: string;
  readonly capturedAt: string;
  readonly value: TelemetryTurnPayload;
}
const savedTurns = (prefix: string, count: number): SavedTurn[] =>
  Array.from({ length: count }, (_, index) => {
    const id = `${prefix}-${index}`;
    return { id, capturedAt: SAVED_AT, value: queuedTurn(id, 'a turn') };
  });
const savedDetails = (
  worktreeId: string,
  dirty: boolean,
  targetOrganizationId: string | null = null,
): Record<string, unknown> => ({
  id: 'metadata',
  targetOrganizationId,
  capturedAt: SAVED_AT,
  value: {
    workspaceName: QUEUE_PROJECT.name,
    workspaceType: QUEUE_PROJECT.type,
    branchName: worktreeId,
    dirty,
  },
});
const savedLine = (
  worktreeId: string,
  items: {
    readonly turns: readonly unknown[];
    readonly metadata?: readonly unknown[];
  },
): string =>
  `${JSON.stringify({
    version: 2,
    projectId: QUEUE_PROJECT.id,
    worktreeId,
    workspaceName: QUEUE_PROJECT.name,
    workspaceType: QUEUE_PROJECT.type,
    branchName: worktreeId,
    items,
  })}\n`;

interface UploadQueue {
  readonly queuePath: string;
  readonly save: (text: string) => Promise<void>;
  readonly withService: (
    use: (service: DaemonTelemetrySyncService) => Promise<boolean>,
  ) => Promise<boolean>;
  readonly startAndOffer: (turn: TelemetryTurnPayload) => Promise<boolean>;
  readonly saveProject: (name: string) => Promise<void>;
  readonly readSaved: () => Promise<{ text: string; ids: string[] }>;
}

async function withUploadQueue(
  use: (queue: UploadQueue) => Promise<void>,
): Promise<void> {
  installPreferencesNormalizationEnvironment(
    createDaemonPreferenceModelFacts({ platform: process.platform }),
  );
  const dataRoot = await mkdtemp(join(tmpdir(), 'upload-queue-'));
  const queueFolder = join(dataRoot, 'agent-observability', 'telemetry-sync');
  const queuePath = join(queueFolder, 'queue.jsonl');
  const projectFolder = join(dataRoot, 'workspaces', QUEUE_PROJECT.id);
  const withService = async (
    use: (service: DaemonTelemetrySyncService) => Promise<boolean>,
  ): Promise<boolean> => {
    const service = new DaemonTelemetrySyncService({
      dataRoot,
      preferences: createDaemonPreferences({
        dataRoot,
        codec: DOMAIN_PREFERENCES_RECORD_CODEC,
        usageDataKeys: USAGE_DATA_KEYS,
        syncDirectory: () => Promise.resolve('unsupported'),
        ownership: STORAGE_OWNERSHIP,
        readMayRecover: () => false,
        log: { error: (message) => process.stderr.write(`${message}\n`) },
      }),
      cloud: null,
    });
    try {
      return await use(service);
    } finally {
      await service.dispose();
    }
  };

  const startAndOffer = (turn: TelemetryTurnPayload): Promise<boolean> =>
    withService((service) =>
      service.ingestEvent({ kind: 'turn', ...QUEUE_PLACE, turn }),
    );
  const saveProject = (name: string): Promise<void> =>
    writeFile(
      join(projectFolder, 'workspace.json'),
      JSON.stringify({ version: 1, ...QUEUE_PROJECT, name }),
    );
  const save = (text: string): Promise<void> =>
    writeFile(queuePath, text, { mode: 0o600 });
  const readSaved = async (): Promise<{ text: string; ids: string[] }> => {
    const text = await readFile(queuePath, 'utf8');
    const found = text.matchAll(/"clientTurnId":"([^"]+)"/g);
    return { text, ids: Array.from(found, ([, id]) => id).sort() };
  };

  try {
    await mkdir(queueFolder, { recursive: true, mode: 0o700 });
    await mkdir(projectFolder, { recursive: true });
    await saveProject(QUEUE_PROJECT.name);
    await writeFile(
      join(projectFolder, 'worktrees.json'),
      JSON.stringify([
        { uuid: 'answered-worktree', branchName: 'answered' },
        { uuid: 'decided-worktree', branchName: 'decided' },
      ]),
    );
    await writeFile(
      join(dataRoot, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          telemetrySharing: {
            transcripts: 'team',
            plans: 'team',
            metadata: 'team',
            summaries: 'team',
          },
        },
      }),
    );
    await use({
      queuePath,
      save,
      withService,
      startAndOffer,
      saveProject,
      readSaved,
    });
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
}

it('keeps every queued turn after a restart, even when masking makes the queue larger', async () => {
  const plainText = 'a'.repeat(1_000_000);
  const shorterTurn = queuedTurn('turn-9', plainText.slice(1));
  const longerTurn = queuedTurn('turn-9', `${plainText}a`);
  await withUploadQueue(async (saved) => {
    const { queuePath, save, withService, startAndOffer } = saved;
    const { saveProject, readSaved } = saved;
    expect(await startAndOffer(NEW_TURN)).toBe(true);

    const limit = 16 * 1024 * 1024;
    const ids = Array.from(
      { length: 19 },
      (_, index) => `turn-${index}`,
    ).sort();
    const growingText = JSON.stringify({
      content: `[${Array(22_000).fill('{"pwd":123456}').join(',')}]`,
    });
    const queue = savedLine('main', {
      turns: ids.map((id, index) => ({
        id,
        capturedAt: SAVED_AT,
        value: queuedTurn(id, index < 5 ? growingText : plainText),
      })),
    });
    expect(Buffer.byteLength(queue)).toBeLessThan(limit);
    await save(queue);

    expect(await startAndOffer(NEW_TURN)).toBe(false);
    const grown = await readSaved();
    expect(grown.ids).toEqual(ids);
    expect(Buffer.byteLength(grown.text)).toBeGreaterThan(limit);

    const { ino, mtimeMs } = await stat(queuePath);
    expect(await startAndOffer(NEW_TURN)).toBe(false);
    expect(await stat(queuePath)).toMatchObject({ ino, mtimeMs });

    expect(
      await withService(async (service) => {
        expect(
          await service.recordAttention({
            projectId: QUEUE_PROJECT.id,
            worktreeId: 'answered-worktree',
            chatId: 'answered-chat',
            state: 'clear',
            reason: 'ask_user',
          }),
        ).toBe(true);
        return service.recordDecisionAlert({
          projectId: QUEUE_PROJECT.id,
          worktreeId: 'decided-worktree',
          chatId: 'decided-chat',
          decisionId: 'decision-1',
          state: 'clear',
          since: '2026-01-01T00:00:00.000Z',
          botName: 'Bot',
        });
      }),
    ).toBe(true);
    expect((await readSaved()).ids).toEqual(ids);

    await saveProject('Project with a longer name');
    expect(
      await withService(async (service) => {
        expect(
          await service.ingestEvent({
            kind: 'turn',
            ...QUEUE_PLACE,
            turn: longerTurn,
          }),
        ).toBe(false);
        return service.ingestEvent({
          kind: 'turn',
          ...QUEUE_PLACE,
          turn: shorterTurn,
        });
      }),
    ).toBe(true);
    const edited = await readSaved();
    expect(edited.ids).toEqual(ids);
    expect(edited.text.includes(`"body":"${shorterTurn.body}"`)).toBe(true);
  });
}, 15_000);

it.each<[string, readonly unknown[] | undefined, string | null]>([
  ['no details', undefined, null],
  ['an empty list of details', [], null],
  ['its details', [savedDetails('main', true, ORG)], ORG],
])(
  'keeps the turns that fit when a worktree saved with %s has too many',
  async (_saved, metadata, organizationId) => {
    await withUploadQueue(async ({ save, startAndOffer, readSaved }) => {
      const turns = savedTurns('turn', 5_001);
      const kept = turns.slice(0, 4_999).map(({ id }) => id);
      const details = `"metadata":[{"id":"metadata","targetOrganizationId":${JSON.stringify(organizationId)},`;
      await save(savedLine('main', { turns, metadata }));

      expect(await startAndOffer(NEW_TURN)).toBe(false);
      const first = await readSaved();
      expect(first.ids).toEqual(kept.sort());
      expect(first.text.includes(details)).toBe(true);

      expect(await startAndOffer(NEW_TURN)).toBe(false);
      expect((await readSaved()).text === first.text).toBe(true);
    });
  },
);

it('keeps the worktree saved first when it fills the upload queue', async () => {
  await withUploadQueue(async ({ save, startAndOffer, readSaved }) => {
    const turns = savedTurns('turn', 5_001);
    const kept = turns.slice(0, 4_999).map(({ id }) => id);
    await save(
      savedLine('main', { turns }) +
        savedLine('later-worktree', { turns: savedTurns('later', 1) }),
    );

    expect(await startAndOffer(NEW_TURN)).toBe(false);
    expect((await readSaved()).ids).toEqual(kept.sort());
  });
});

it('keeps the turns that fit when the upload queue reaches its size limit', async () => {
  await withUploadQueue(async ({ save, startAndOffer, readSaved }) => {
    const limit = 80 * 1024 * 1024;
    const turns = savedTurns('turn', 3).map((item) => ({
      ...item,
      value: { ...item.value, clientChatId: 'chat' },
    }));
    await save(savedLine('main', { turns }));
    expect(await startAndOffer(NEW_TURN)).toBe(true);

    const { text } = await readSaved();
    const spare = Math.floor((limit - Buffer.byteLength(text)) / turns.length);
    const longChatId = `"clientChatId":"chat${'a'.repeat(spare)}"`;
    const withoutDetails = text.replace(
      /"metadata":\[\{.*?\}\]/,
      '"metadata":[]',
    );
    expect(withoutDetails).not.toBe(text);
    await save(withoutDetails.split('"clientChatId":"chat"').join(longChatId));

    expect(await startAndOffer(NEW_TURN)).toBe(false);
    expect((await readSaved()).ids).toEqual(turns.map(({ id }) => id));
  });
});

it('restores only the saved worktrees that have something to upload', async () => {
  await withUploadQueue(async ({ save, startAndOffer, readSaved }) => {
    await save(
      [
        savedLine('main', { turns: savedTurns('first', 1) }),
        savedLine('main', { turns: savedTurns('second', 1) }),
        savedLine('uploaded-worktree', {
          turns: [],
          metadata: [savedDetails('uploaded-worktree', false)],
        }),
        savedLine('empty-worktree', { turns: [], metadata: [] }),
        savedLine('renamed-worktree', {
          turns: [],
          metadata: [savedDetails('renamed-worktree', true)],
        }),
      ].join(''),
    );

    expect(await startAndOffer(NEW_TURN)).toBe(true);
    const { text, ids } = await readSaved();
    expect(ids).toEqual(['first-0', 'new-turn', 'second-0']);
    expect(
      Array.from(text.matchAll(/"worktreeId":"([^"]+)"/g), ([, id]) => id),
    ).toEqual(['main', 'renamed-worktree']);
  });
});
