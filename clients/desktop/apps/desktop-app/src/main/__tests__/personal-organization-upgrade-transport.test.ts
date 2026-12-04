import {
  PersonalProjectOperationSchema,
  type PersonalProjectConversionRequest,
  type PersonalProjectOperation,
} from '@canopy/protocol/organizations';
import {
  createPersonalOrganizationUpgradeStore,
  type PersonalOrganizationUpgradeRecord,
  type PersonalOrganizationUpgradeStoreOptions,
} from '@canopy/app-state/personal-organization-upgrade';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getPrimaryProjectConfigFilePath,
  InvalidCanopyJsonError,
  readCanopyJson,
} from '../lib/canopy-json';
import { createPersonalOrganizationUpgradeJournal } from '../lib/personal-organization-upgrade-journal';
const handlers = new Map<
  string,
  (event: unknown, value?: unknown) => unknown
>();
const mockConvert = jest.fn<Promise<unknown>, [unknown, string?]>();
const mockStatus = jest.fn<Promise<unknown>, [string, string?, true?]>();
const mockList = jest.fn<Promise<unknown>, [AbortSignal?, boolean?]>();
const mockPromote = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, value?: unknown) => unknown,
  ): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('../services/personal-organization-upgrade-host', () => ({
  getPersonalOrganizationUpgradeService: (): {
    convert: typeof mockConvert;
    status: typeof mockStatus;
    list: typeof mockList;
    promote: typeof mockPromote;
  } => ({
    convert: mockConvert,
    status: mockStatus,
    list: mockList,
    promote: mockPromote,
  }),
}));
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { registerPersonalOrganizationUpgradeHandlers } from '../ipc/personal-organization-upgrade';
import {
  createPersonalOrganizationUpgradeService,
  type UpgradeIdentity,
} from '../services/personal-organization-upgrade';

const organizationId = '11111111-1111-4111-8111-111111111111';
const operationId = '22222222-2222-4222-8222-222222222222';
const request = {
  organizationId,
  operationId,
  workspaceIds: ['checked', 'another'],
  workspaceId: 'checked',
};
beforeEach((): void => {
  jest.resetAllMocks();
  handlers.clear();
  registerPersonalOrganizationUpgradeHandlers();
});
it('registers the backend IPC operations and rejects invalid nested results', async (): Promise<void> => {
  expect(handlers.size).toBe(6);
  const convert = handlers.get(IPC_CHANNELS.personalOrganizationUpgradeConvert);
  if (!convert) throw new Error('Missing handler');
  const operation = {
    organizationId,
    operationId,
    accountId: 'account',
    selection: request.workspaceIds,
    updatedAt: '2026-10-08T00:00:00.000Z',
    projects: request.workspaceIds.map((workspaceId) => ({
      workspaceId,
      stage: 'queued',
      outcome: 'pending',
    })),
  };
  mockConvert.mockResolvedValueOnce(operation).mockResolvedValueOnce({
    ...operation,
    projects: operation.projects.map((project) =>
      project.workspaceId === request.workspaceId
        ? { ...project, stage: 'invalid' }
        : project,
    ),
  });
  await expect(convert(undefined, request)).resolves.toEqual(operation);
  await expect(convert(undefined, request)).rejects.toMatchObject({
    issues: [{ code: 'invalid_value', path: ['projects', 0, 'stage'] }],
  });
  expect(mockConvert).toHaveBeenCalledWith(request);
});
it('rejects invalid IPC requests before invoking the service', async (): Promise<void> => {
  const status = handlers.get(IPC_CHANNELS.personalOrganizationUpgradeStatus);
  if (!status) throw new Error('Missing handler');
  await expect(status(undefined, { operationId: 'bad' })).rejects.toThrow();
  expect(mockStatus).not.toHaveBeenCalled();
});
it('serializes a server refusal so Electron does not discard its typed code', async () => {
  const promote = handlers.get(IPC_CHANNELS.personalOrganizationUpgradePromote);
  if (!promote) throw new Error('Missing handler');
  mockPromote.mockRejectedValue(
    new CanopyCloudClientError(
      'http-error',
      'Disabled',
      409,
      'creation_disabled',
    ),
  );
  await expect(
    promote(undefined, { organizationId, operationId, name: 'Acme' }),
  ).resolves.toEqual({
    error: 'HTTP 409: Disabled',
    code: 'creation_disabled',
    status: 409,
  });
});

it('preflights the whole batch and retains a terminal failure through restart until consumed', async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'canopy-conversion-config-'));
  const journalPath = join(dir, 'journal.json');
  const configPath = getPrimaryProjectConfigFilePath(dir);
  const marker = 'PRIVATECFG';
  const unused = (): never => {
    throw new Error('Unexpected mutation');
  };
  const identity = (): Promise<UpgradeIdentity> =>
    Promise.resolve({
      accountId: 'account',
      epoch: 0,
      credentials: { baseUrl: 'https://example.test', apiKey: 'fixture' },
    });
  const project = {
    workspaceId: 'checked',
    name: 'Project',
    kind: 'single-repo' as const,
  };
  const healthy = {
    ...project,
    workspaceId: 'healthy',
    name: 'Healthy project',
  };
  const projects = [healthy, project];
  const healthyPath = join(dir, 'healthy');
  const projectId = '33333333-3333-4333-8333-333333333333';
  const createSingle = jest.fn(
    async (workspace: { path: string; workspaceId: string }) => {
      await readCanopyJson(workspace.path);
      return {
        ok: true as const,
        organizationProjectId: projectId,
        localWorkspaceId: workspace.workspaceId,
      };
    },
  );
  const journal = createPersonalOrganizationUpgradeJournal(() => journalPath);
  const share = jest.fn(() => Promise.resolve());
  const makeService = (): ReturnType<
    typeof createPersonalOrganizationUpgradeService
  > =>
    createPersonalOrganizationUpgradeService({
      identity,
      async workspaces(selected) {
        const items = [];
        for (const item of projects) {
          const path =
            item.workspaceId === healthy.workspaceId ? healthyPath : dir;
          if (selected?.workspaceIds.includes(item.workspaceId)) {
            try {
              await readCanopyJson(path);
            } catch (error) {
              if (!(error instanceof InvalidCanopyJsonError)) throw error;
              selected.reportInvalidConfig(item.workspaceId);
              continue;
            }
          }
          items.push({ ...item, path });
        }
        return items;
      },
      previewProjects: () => Promise.resolve(projects),
      destination: () => Promise.resolve(true),
      promote: unused,
      suppress: unused,
      refreshAccount: identity,
      switchContext: () => Promise.resolve(),
      checkContext: () => Promise.resolve(),
      invite: unused,
      inviteStatus: unused,
      createSingle,
      createMulti: unused,
      share,
      refreshCatalog: () => Promise.resolve(),
      journal,
      now: () => new Date().toISOString(),
    });
  let service = makeService();
  const requests: PersonalProjectConversionRequest[] = [];
  let saved: PersonalOrganizationUpgradeRecord | null = null;
  let pendingRecord: PersonalOrganizationUpgradeRecord | null = null;
  const promote = jest.fn((value: { operationId: string; name: string }) =>
    Promise.resolve({
      promotion: {
        ...value,
        organizationId,
        personalOrganizationId: '44444444-4444-4444-8444-444444444444',
        alreadyUpgraded: false,
        warnings: [],
      },
      contextSwitched: true,
      warnings: [],
    }),
  );
  const options: PersonalOrganizationUpgradeStoreOptions = {
    accountKey: 'account',
    personalOrganizationId: '55555555-5555-4555-8555-555555555555',
    defaultName: 'Team',
    recovery: {
      read: () => saved,
      write: (value) => {
        saved = value;
        if (value?.promotion && !value.conversionFailure) pendingRecord = value;
        return true;
      },
    },
    port: {
      canPromote: true,
      canInvite: false,
      canBringProjects: true,
      promote,
      invite: unused,
      listProjects: () => Promise.resolve(projects),
      async convert(value) {
        requests.push(value);
        if (requests.length === 1) {
          await journal.update({
            operationId: value.operationId,
            organizationId: value.organizationId,
            accountId: 'account',
            selection: value.workspaceIds,
            projects: value.workspaceIds.map((workspaceId) => ({
              workspaceId,
              stage: 'queued',
              outcome: 'pending',
              creationStarted: false,
            })),
            updatedAt: new Date().toISOString(),
          });
        }
        return PersonalProjectOperationSchema.parse(
          await service.convert(value),
        );
      },
      status: (id, ack) => service.status(id, undefined, ack),
    },
  };
  let store = createPersonalOrganizationUpgradeStore(options);
  try {
    await mkdir(healthyPath);
    await writeFile(
      getPrimaryProjectConfigFilePath(healthyPath),
      '{"version":1}',
    );
    await writeFile(configPath, marker);
    await store.getState().loadProjects();
    await store.getState().submit();
    const [first] = requests;
    if (!first) throw new Error('Expected first project request');
    expect(store.getState().operation).toBeNull();
    expect(store.getState().conversionFailure?.code).toBe(
      'invalid-canopy-json',
    );
    await expect(service.status(first.operationId)).resolves.toMatchObject({
      terminalReason: 'invalid-canopy-json',
    });
    expect(await journal.read()).toHaveLength(1);
    expect(await readFile(journalPath, 'utf8')).not.toContain(marker);
    expect(createSingle).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();

    // Lose the terminal reply before checklist persistence. A fresh service
    // and checklist recover it from the journal, without binding any row.
    store.getState().dispose();
    service = makeService();
    await service.resume();
    saved = pendingRecord;
    store = createPersonalOrganizationUpgradeStore(options);
    await store.getState().restore();
    expect(store.getState().phase).toBe('partial');
    expect(store.getState().conversionFailure?.code).toBe(
      'invalid-canopy-json',
    );
    expect(createSingle).not.toHaveBeenCalled();
    expect(await journal.read()).toHaveLength(1);
    await store.getState().acknowledgeProjectFailure();
    expect(await journal.read()).toHaveLength(0);

    await writeFile(configPath, '{"version":1}');
    await store.getState().retryProjects(store.getState().selection);
    expect(requests).toHaveLength(2);
    const fresh = requests[1];
    expect(fresh?.operationId).not.toBe(first.operationId);
    expect(fresh?.retryWorkspaceIds).toBeUndefined();
    expect(store.getState().operation?.projects[0]?.outcome).toBe('moved');
    expect(store.getState().conversionFailure).toBeNull();
    expect(promote).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledTimes(2);
    expect(await journal.read()).toHaveLength(1);
  } finally {
    store.getState().dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it('returns lightweight rows before repository eligibility is checked', async () => {
  jest.useFakeTimers();
  try {
    const unused = (): never => {
      throw new Error('Unexpected mutation');
    };
    const project = {
      workspaceId: 'healthy',
      name: 'Healthy',
      kind: 'single-repo' as const,
      path: '/workspace',
    };
    const multi = {
      workspaceId: 'bundle',
      name: 'Bundle',
      kind: 'multi-repo' as const,
      path: '/bundle',
    };
    let slowDiscovery = false;
    const owned = {
      ...project,
      workspaceId: 'team-owned',
      owner: { organizationId, projectId: 'owned-project' },
    };
    const rowsForDiscovery = [project, multi, owned];
    const workspaces = jest.fn(() => Promise.resolve(rowsForDiscovery));
    const previewProjects = jest.fn(() => {
      const projects = [project, multi].map(({ workspaceId, name, kind }) => ({
        workspaceId,
        name,
        kind,
      }));
      return slowDiscovery
        ? new Promise<typeof projects>((resolve) =>
            setTimeout(() => resolve(projects), 10_000),
          )
        : Promise.resolve(projects);
    });
    const identity = jest.fn(() =>
      Promise.resolve({
        accountId: 'account',
        epoch: 0,
        credentials: { baseUrl: 'https://example.test', apiKey: 'fixture' },
      }),
    );
    const service = createPersonalOrganizationUpgradeService({
      identity,
      workspaces,
      previewProjects,
      destination: unused,
      promote: unused,
      suppress: unused,
      refreshAccount: unused,
      switchContext: unused,
      checkContext: unused,
      invite: unused,
      inviteStatus: unused,
      createSingle: unused,
      createMulti: unused,
      share: unused,
      refreshCatalog: unused,
      journal: { read: unused, update: unused, remove: unused },
      now: unused,
    });
    mockList.mockImplementation((...args) => service.list(...args));
    const list = handlers.get(IPC_CHANNELS.personalOrganizationUpgradeList);
    if (!list) throw new Error('Missing project list handler');
    const rows = [
      {
        workspaceId: project.workspaceId,
        name: project.name,
        kind: project.kind,
      },
      { workspaceId: multi.workspaceId, name: multi.name, kind: multi.kind },
    ];
    await expect(list(undefined)).resolves.toEqual({ projects: rows });
    expect(workspaces).not.toHaveBeenCalled();
    slowDiscovery = true;
    const native = expect(Promise.resolve(list(undefined))).rejects.toThrow(
      'Loading projects took too long.',
    );
    await jest.advanceTimersByTimeAsync(9_000);
    await native;
    const callsAtTimeout = identity.mock.calls.length;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(previewProjects).toHaveBeenCalledTimes(2);
    expect(identity).toHaveBeenCalledTimes(callsAtTimeout);
    slowDiscovery = false;
    await expect(list(undefined)).resolves.toEqual({ projects: rows });
    expect(previewProjects).toHaveBeenCalledTimes(3);
    slowDiscovery = true;
    const portal = expect(service.list(undefined, false)).resolves.toEqual({
      projects: rows,
    });
    await jest.advanceTimersByTimeAsync(10_000);
    await portal;
    expect(previewProjects).toHaveBeenCalledTimes(4);
    expect(workspaces).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

describe('web team flow reconnect recovery (CAN-6590)', () => {
  const teamProjectId = '66666666-6666-4666-8666-666666666666';
  const personalOrganizationId = '55555555-5555-4555-8555-555555555555';
  const promotionOperationId = '77777777-7777-4777-8777-777777777777';
  const unused = (): never => {
    throw new Error('Unexpected mutation');
  };
  const identity = (): Promise<UpgradeIdentity> =>
    Promise.resolve({
      accountId: 'account',
      epoch: 0,
      credentials: { baseUrl: 'https://example.test', apiKey: 'fixture' },
    });
  const projects = [
    { workspaceId: 'alpha', name: 'Alpha', kind: 'single-repo' as const },
    { workspaceId: 'beta', name: 'Beta', kind: 'single-repo' as const },
  ];
  const promotionOutcome = {
    promotion: {
      operationId: promotionOperationId,
      name: 'Team',
      organizationId,
      personalOrganizationId,
      alreadyUpgraded: false,
      warnings: [],
    },
    contextSwitched: true,
    warnings: [],
  };
  async function harness(
    currentIdentity: () => Promise<UpgradeIdentity> = identity,
    destination: () => Promise<boolean> = () => Promise.resolve(true),
  ): Promise<{
    dir: string;
    journal: ReturnType<typeof createPersonalOrganizationUpgradeJournal>;
    service: ReturnType<typeof createPersonalOrganizationUpgradeService>;
    createSingle: jest.Mock;
    share: jest.Mock;
    switchContext: jest.Mock;
    refreshAccount: jest.Mock;
    owners: Map<string, string>;
  }> {
    const dir = await mkdtemp(join(tmpdir(), 'canopy-team-recovery-'));
    const journal = createPersonalOrganizationUpgradeJournal(() =>
      join(dir, 'journal.json'),
    );
    // Created projects stay owned, as a real desktop's sidebar would.
    const owners = new Map<string, string>();
    const createSingle = jest.fn((workspace: { workspaceId: string }) => {
      owners.set(workspace.workspaceId, teamProjectId);
      return Promise.resolve({
        ok: true as const,
        organizationProjectId: teamProjectId,
        localWorkspaceId: workspace.workspaceId,
      });
    });
    const share = jest.fn(() => Promise.resolve());
    const switchContext = jest.fn(() => Promise.resolve());
    const refreshAccount = jest.fn(currentIdentity);
    const service = createPersonalOrganizationUpgradeService({
      identity: currentIdentity,
      workspaces: () =>
        Promise.resolve(
          projects.map((project) => {
            const projectId = owners.get(project.workspaceId);
            return {
              ...project,
              path: join(dir, project.workspaceId),
              ...(projectId ? { owner: { organizationId, projectId } } : {}),
            };
          }),
        ),
      previewProjects: () => Promise.resolve(projects),
      destination,
      promote: unused,
      suppress: unused,
      refreshAccount,
      switchContext,
      checkContext: () => Promise.resolve(),
      invite: unused,
      inviteStatus: unused,
      createSingle,
      createMulti: unused,
      share,
      refreshCatalog: () => Promise.resolve(),
      journal,
      now: () => new Date().toISOString(),
    });
    return {
      dir,
      journal,
      service,
      createSingle,
      share,
      switchContext,
      refreshAccount,
      owners,
    };
  }
  function record(
    conversionOperationId: string,
    overrides: Partial<PersonalOrganizationUpgradeRecord> = {},
  ): PersonalOrganizationUpgradeRecord {
    return {
      accountKey: 'account',
      personalOrganizationId,
      promotionOperationId,
      conversionOperationId,
      name: 'Team',
      selection: ['alpha'],
      inviteEmail: '',
      promotion: null,
      invite: null,
      submittedName: 'Team',
      projects,
      ...overrides,
    };
  }
  function storeFor(
    h: Awaited<ReturnType<typeof harness>>,
    saved: PersonalOrganizationUpgradeRecord,
    port: Partial<PersonalOrganizationUpgradeStoreOptions['port']> = {},
    storage?: { current: PersonalOrganizationUpgradeRecord | null },
  ): {
    store: ReturnType<typeof createPersonalOrganizationUpgradeStore>;
    convert: jest.Mock<
      Promise<PersonalProjectOperation>,
      [PersonalProjectConversionRequest]
    >;
    promote: jest.Mock;
  } {
    const saving = storage ?? { current: saved };
    const convert = jest.fn(async (value: PersonalProjectConversionRequest) =>
      PersonalProjectOperationSchema.parse(await h.service.convert(value)),
    );
    const promote = jest.fn(() => Promise.resolve(promotionOutcome));
    const store = createPersonalOrganizationUpgradeStore({
      accountKey: 'account',
      personalOrganizationId,
      recovery: {
        read: () => saving.current,
        write: (value) => {
          saving.current = value;
          return true;
        },
      },
      maxPolls: 0,
      port: {
        canPromote: true,
        canInvite: false,
        canBringProjects: true,
        promote,
        invite: unused,
        listProjects: () => Promise.resolve(projects),
        convert,
        status: (id, ack) => h.service.status(id, undefined, ack),
        ...port,
      },
    });
    return { store, convert, promote };
  }

  it('checks the durable move before explicitly retrying a restored submission', async () => {
    const h = await harness();
    const conversionOperationId = '88888888-8888-4888-8888-888888888888';
    try {
      // The first submission's move ran, but its reply never reached the
      // browser record, which still holds only the submitted draft.
      await h.service.convert({
        operationId: conversionOperationId,
        organizationId,
        workspaceIds: ['alpha'],
      });
      expect(h.createSingle).toHaveBeenCalledTimes(1);
      const { store, convert, promote } = storeFor(
        h,
        record(conversionOperationId),
      );
      await store.getState().restore();
      expect(store.getState().phase).toBe('editing');
      expect(store.getState().name).toBe('Team');
      expect(store.getState().selection).toEqual(['alpha']);
      // A changed choice cannot fork the recorded move.
      store.getState().setProjectSelected('beta', true);
      await store.getState().submit();
      expect(promote).toHaveBeenCalledWith({
        organizationId: personalOrganizationId,
        name: 'Team',
        operationId: promotionOperationId,
      });
      expect(convert).not.toHaveBeenCalled();
      expect(store.getState().conversionFailure).toBeNull();
      expect(store.getState().selection).toEqual(['alpha']);
      expect(store.getState().operation?.projects).toEqual([
        expect.objectContaining({ workspaceId: 'alpha', outcome: 'moved' }),
      ]);
      expect(h.createSingle).toHaveBeenCalledTimes(1);
      expect(await h.journal.read()).toHaveLength(1);
      store.getState().dispose();
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  });

  it('offers Retry when a restored team has no recorded move, then moves each project once', async () => {
    const h = await harness();
    const conversionOperationId = '99999999-9999-4999-8999-999999999999';
    try {
      // Reloaded after the team was created, before the move reached the
      // desktop: nothing is moving, so the checklist must not wait forever.
      const { store, convert } = storeFor(
        h,
        record(conversionOperationId, { promotion: promotionOutcome }),
      );
      await store.getState().restore();
      expect(store.getState().operation).toBeNull();
      expect(store.getState().conversionFailure).not.toBeNull();
      expect(store.getState().phase).toBe('partial');
      expect(convert).not.toHaveBeenCalled();
      await store.getState().retryProjects(store.getState().selection);
      await store.getState().retryProjects(store.getState().selection);
      expect(convert.mock.calls.map(([value]) => value.operationId)).toEqual([
        conversionOperationId,
        conversionOperationId,
      ]);
      expect(store.getState().operation?.projects[0]?.outcome).toBe('moved');
      expect(h.createSingle).toHaveBeenCalledTimes(1);
      expect(h.share).toHaveBeenCalledTimes(1);
      store.getState().dispose();
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  });

  const settle = async (done: () => boolean): Promise<void> => {
    for (let tick = 0; tick < 100 && !done(); tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };

  // I2: a run's computer is its identity; reading it waits for liveness.
  it.each([
    {
      name: 'its own computer offline, then live',
      host: 'computer-a',
      liveAtRestore: false,
      readFails: false,
      reads: 1,
    },
    {
      name: 'its own computer live, but the restore read fails, then it reconnects',
      host: 'computer-a',
      liveAtRestore: true,
      readFails: true,
      reads: 2,
    },
    {
      name: 'another computer live',
      host: 'computer-b',
      liveAtRestore: true,
      readFails: false,
      reads: 0,
    },
  ])(
    'restores a run with $name: offline Retry until its computer is live, then one read',
    async ({ host, liveAtRestore, readFails, reads }) => {
      const h = await harness();
      const conversionOperationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      try {
        await h.service.convert({
          operationId: conversionOperationId,
          organizationId,
          workspaceIds: ['alpha'],
        });
        let live = liveAtRestore;
        let failing = readFails;
        const listeners = new Set<() => void>();
        const status = jest.fn((id: string, ack?: true) =>
          failing
            ? Promise.reject(new Error('not connected'))
            : h.service.status(id, undefined, ack),
        );
        const { store, convert } = storeFor(
          h,
          record(conversionOperationId, {
            promotion: promotionOutcome,
            desktopSessionId: 'computer-a',
          }),
          {
            desktopSessionId: host,
            isLive: () => live,
            status,
            onReconnect: (listener) => {
              listeners.add(listener);
              return (): void => {
                listeners.delete(listener);
              };
            },
          },
        );
        await store.getState().restore();
        // Never a pending guess the computer has not confirmed.
        expect(store.getState().operation).toBeNull();
        expect(store.getState().conversionFailure?.code).toBe('offline');
        expect(status).toHaveBeenCalledTimes(readFails ? 1 : 0);
        live = false;
        await store.getState().retryProjects(['alpha']);
        expect(store.getState().conversionFailure?.code).toBe('offline');
        expect(convert).not.toHaveBeenCalled();

        live = true;
        failing = false;
        for (const listener of listeners) listener();
        await settle(() => store.getState().phase === 'finished');
        expect(status).toHaveBeenCalledTimes(reads);
        if (reads > 0) {
          expect(store.getState().operation?.projects[0]?.outcome).toBe(
            'moved',
          );
          expect(store.getState().phase).toBe('finished');
        } else expect(store.getState().operation).toBeNull();
        expect(convert).not.toHaveBeenCalled();
        store.getState().dispose();
        expect(listeners.size).toBe(0);
        expect(h.createSingle).toHaveBeenCalledTimes(1);
      } finally {
        await rm(h.dir, { recursive: true, force: true });
      }
    },
  );

  // I2: a run that moves no projects needs no computer. It takes this
  // dialog's computer, or none, and its invite and phase never wait for one.
  it.each([
    { name: 'another computer', host: 'computer-b', live: true },
    { name: 'its old computer offline', host: 'computer-a', live: false },
    { name: 'no computer', host: undefined, live: false },
  ])(
    'restores a run without projects on $name: the invite resumes and a draft can still bring projects',
    async ({ host, live }) => {
      const h = await harness();
      const conversionOperationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      try {
        const status = jest.fn((id: string, ack?: true) =>
          h.service.status(id, undefined, ack),
        );
        const invite = jest.fn(() =>
          Promise.resolve({
            status: 'sent' as const,
            inviteId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          }),
        );
        const computer = host === undefined ? {} : { desktopSessionId: host };
        const saved = {
          selection: [],
          inviteEmail: 'teammate@example.com',
          desktopSessionId: 'computer-a',
        };
        const team = storeFor(
          h,
          record(conversionOperationId, {
            ...saved,
            promotion: promotionOutcome,
          }),
          { ...computer, canInvite: true, invite, isLive: () => live, status },
        );
        await team.store.getState().restore();
        await settle(() => team.store.getState().phase === 'finished');
        expect(invite).toHaveBeenCalledTimes(1);
        expect(team.store.getState().phase).toBe('finished');
        expect(team.store.getState().conversionFailure).toBeNull();
        expect(status).not.toHaveBeenCalled();
        team.store.getState().dispose();

        // A live computer can bring projects to a resubmitted draft.
        if (!live) return;
        const draft = storeFor(
          h,
          record(conversionOperationId, { ...saved, inviteEmail: '' }),
          { ...computer, isLive: () => live, status },
        );
        await draft.store.getState().restore();
        draft.store.getState().setProjectSelected('alpha', true);
        await draft.store.getState().submit();
        expect(draft.convert).toHaveBeenCalledTimes(1);
        expect(draft.store.getState().conversionFailure).toBeNull();
        expect(draft.store.getState().operation?.projects[0]?.outcome).toBe(
          'moved',
        );
        draft.store.getState().dispose();
      } finally {
        await rm(h.dir, { recursive: true, force: true });
      }
    },
  );

  // The saved record has one owner run; only an explicit submission takes
  // it over, and a reply for the run it replaced changes nothing.
  it('keeps the newer run when another tab takes the record over before a reconnect read resolves', async () => {
    const h = await harness();
    const conversionOperationId = 'abababab-abab-4bab-8bab-abababababab';
    try {
      await h.service.convert({
        operationId: conversionOperationId,
        organizationId,
        workspaceIds: ['alpha'],
      });
      const saved = record(conversionOperationId, {
        promotion: promotionOutcome,
        desktopSessionId: 'computer-a',
      });
      const storage: { current: PersonalOrganizationUpgradeRecord | null } = {
        current: saved,
      };
      let live = false;
      const listeners = new Set<() => void>();
      let answer: (() => void) | undefined;
      const status = jest.fn(
        (id: string, ack?: true) =>
          new Promise<PersonalProjectOperation | null>((resolve, reject) => {
            answer = (): void => {
              h.service.status(id, undefined, ack).then(resolve, reject);
            };
          }),
      );
      const older = storeFor(
        h,
        saved,
        {
          desktopSessionId: 'computer-a',
          isLive: () => live,
          status,
          onReconnect: (listener) => {
            listeners.add(listener);
            return (): void => {
              listeners.delete(listener);
            };
          },
        },
        storage,
      );
      await older.store.getState().restore();
      expect(older.store.getState().conversionFailure?.code).toBe('offline');

      // The computer returns; its read is in flight when another tab submits.
      live = true;
      for (const listener of listeners) listener();
      await settle(() => status.mock.calls.length === 1);
      expect(status).toHaveBeenCalledTimes(1);
      const newer = storeFor(h, saved, { canBringProjects: false }, storage);
      newer.store.getState().setName('Second team');
      await newer.store.getState().submit();
      const claimed = storage.current;
      expect(claimed?.promotionOperationId).not.toBe(promotionOperationId);
      expect(claimed?.conversionOperationId).not.toBe(conversionOperationId);

      answer?.();
      await status.mock.results[0]?.value;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(storage.current).toEqual(claimed);
      // Dropped from the older tab's store as well.
      expect(older.store.getState().operation).toBeNull();
      expect(older.store.getState().conversionFailure?.code).toBe('offline');
      older.store.getState().dispose();
      newer.store.getState().dispose();
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  });

  // The port and the run bind from the record the store restores, not from
  // the one the dialog read at mount.
  it.each([
    { name: 'a run on another computer', replaced: 'run' as const },
    { name: 'nothing', replaced: 'cleared' as const },
  ])(
    'binds the port and the run to one computer when the record became $name after mount',
    async ({ replaced }) => {
      const h = await harness();
      const conversionOperationId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
      try {
        // At mount the record named computer-a; computer-b is attached.
        const storage: {
          current: PersonalOrganizationUpgradeRecord | null;
        } = { current: null };
        if (replaced === 'run') {
          await h.service.convert({
            operationId: conversionOperationId,
            organizationId,
            workspaceIds: ['alpha'],
          });
          storage.current = record(conversionOperationId, {
            promotion: promotionOutcome,
            desktopSessionId: 'computer-b',
          });
        }
        let bound: string | undefined = 'computer-a';
        const onComputerB = <T>(call: () => Promise<T>): Promise<T> =>
          bound === 'computer-b'
            ? call()
            : Promise.reject(new Error('not connected'));
        const status = jest.fn((id: string, ack?: true) =>
          onComputerB(() => h.service.status(id, undefined, ack)),
        );
        const { store } = storeFor(
          h,
          record(conversionOperationId),
          {
            desktopSessionId: 'computer-a',
            bindRun: (desktopSessionId) => {
              bound = desktopSessionId ?? 'computer-b';
              return bound;
            },
            isLive: () => bound === 'computer-b',
            listProjects: () => onComputerB(() => Promise.resolve(projects)),
            status,
          },
          storage,
        );
        await store.getState().restore();
        expect(bound).toBe('computer-b');
        if (replaced === 'run') {
          expect(status).toHaveBeenCalledTimes(1);
          expect(store.getState().conversionFailure).toBeNull();
          expect(store.getState().operation?.projects[0]?.outcome).toBe(
            'moved',
          );
        } else {
          await store.getState().loadProjects();
          expect(store.getState().projects.status).toBe('ready');
        }
        store.getState().dispose();
      } finally {
        await rm(h.dir, { recursive: true, force: true });
      }
    },
  );

  it('binds nothing for a saved run from an earlier promotion', async () => {
    const h = await harness();
    try {
      const status = jest.fn(() => Promise.resolve(null));
      const { store } = storeFor(
        h,
        record('cccccccc-cccc-4ccc-8ccc-cccccccccccc', {
          personalOrganizationId: '45454545-4545-4545-8545-454545454545',
          desktopSessionId: 'computer-a',
          promotion: {
            ...promotionOutcome,
            promotion: {
              ...promotionOutcome.promotion,
              personalOrganizationId: '56565656-5656-4656-8656-565656565656',
            },
          },
        }),
        { desktopSessionId: 'computer-a', status },
      );
      await store.getState().restore();
      expect(store.getState().promotion).toBeNull();
      expect(store.getState().operation).toBeNull();
      expect(store.getState().conversionFailure).toBeNull();
      expect(status).not.toHaveBeenCalled();
      store.getState().dispose();
    } finally {
      await rm(h.dir, { recursive: true, force: true });
    }
  });
});
