import {
  createBrowserUpgradeRecovery,
  createPersonalOrganizationUpgradeStore,
  type PersonalOrganizationUpgradePort,
  type PersonalOrganizationUpgradeRecord,
} from '../create-personal-organization-upgrade-store';
import type {
  PersonalOrganizationPromotionOutcome,
  PersonalProjectOperation,
} from '@canopy/protocol/organizations';

test('a Check again reply cannot restore a retired team checklist', async () => {
  const accountKey = 'account';
  const personalOrganizationId = '10000000-0000-4000-8000-000000000001';
  const replacementPersonalId = '10000000-0000-4000-8000-000000000002';
  const operationId = '10000000-0000-4000-8000-000000000003';
  const receipt: PersonalOrganizationPromotionOutcome = {
    promotion: {
      organizationId: personalOrganizationId,
      name: 'First team',
      personalOrganizationId: replacementPersonalId,
      operationId,
      alreadyUpgraded: false,
      warnings: [],
    },
    contextSwitched: false,
    warnings: ['context-switch-failed'],
  };
  let resolveReply: (
    value: PersonalOrganizationPromotionOutcome,
  ) => void = () => {
    throw new Error('Check again was never requested');
  };
  const promote = jest
    .fn<ReturnType<PersonalOrganizationUpgradePort['promote']>, []>()
    .mockResolvedValueOnce(receipt)
    .mockImplementationOnce(
      () => new Promise((resolve) => (resolveReply = resolve)),
    );
  const stored = new Map<string, string>();
  const recovery = createBrowserUpgradeRecovery(accountKey, {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => void stored.set(key, value),
    removeItem: (key) => void stored.delete(key),
  });
  const store = createPersonalOrganizationUpgradeStore({
    accountKey,
    personalOrganizationId,
    recovery,
    createId: () => operationId,
    port: {
      canPromote: true,
      canInvite: false,
      canBringProjects: false,
      promote,
      invite: jest.fn(),
      listProjects: jest.fn(),
      convert: jest.fn(),
      status: jest.fn(),
    },
  });
  store.getState().setName('First team');
  await store.getState().submit();
  const checkAgain = store.getState().refreshPromotion();
  expect(promote).toHaveBeenCalledTimes(2);
  store.getState().confirmContext(personalOrganizationId);
  expect(recovery.read()?.promotion?.contextSwitched).toBe(true);

  store.getState().acknowledge();
  expect(stored.size).toBe(0);
  const retired = store.getState();

  resolveReply(receipt);
  await checkAgain;
  expect(stored.size).toBe(0);
  expect(store.getState()).toBe(retired);
});

describe('a conversion reply applies only under its own ticket (CAN-6590)', () => {
  const accountKey = 'account';
  const personalOrganizationId = '20000000-0000-4000-8000-000000000001';
  const teamId = '20000000-0000-4000-8000-000000000002';
  const promotionOperationId = '20000000-0000-4000-8000-000000000003';
  const operationId = '20000000-0000-4000-8000-000000000004';
  const promotion: PersonalOrganizationPromotionOutcome = {
    promotion: {
      organizationId: teamId,
      name: 'Team',
      personalOrganizationId: '20000000-0000-4000-8000-000000000005',
      operationId: promotionOperationId,
      alreadyUpgraded: false,
      warnings: [],
    },
    contextSwitched: true,
    warnings: [],
  };
  const move = (
    outcome: 'pending' | 'moved',
    id = operationId,
  ): PersonalProjectOperation => ({
    operationId: id,
    accountId: accountKey,
    organizationId: teamId,
    desktopSessionId: 'computer-a',
    selection: ['alpha'],
    projects: [
      outcome === 'moved'
        ? {
            workspaceId: 'alpha',
            stage: 'complete',
            outcome,
            projectId: '20000000-0000-4000-8000-000000000006',
          }
        : { workspaceId: 'alpha', stage: 'queued', outcome },
    ],
    updatedAt: new Date().toISOString(),
  });
  const saved = (
    overrides: Partial<PersonalOrganizationUpgradeRecord> = {},
  ): PersonalOrganizationUpgradeRecord => ({
    accountKey,
    personalOrganizationId,
    promotionOperationId,
    conversionOperationId: operationId,
    name: 'Team',
    selection: ['alpha'],
    inviteEmail: '',
    promotion,
    invite: null,
    desktopSessionId: 'computer-a',
    ...overrides,
  });
  type Settle = (
    reply: { value: PersonalProjectOperation | null } | { error: Error },
  ) => void;
  const flush = async (): Promise<void> => {
    for (let tick = 0; tick < 10; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  };

  function harness(record: PersonalOrganizationUpgradeRecord): {
    store: ReturnType<typeof createPersonalOrganizationUpgradeStore>;
    held: Settle[];
    hold: (on: boolean) => void;
    convert: jest.Mock;
    reconnect: () => void;
    runPoll: () => void;
    setCurrent: (value: boolean) => void;
    setHost: (value: string) => void;
    setRecord: (value: PersonalOrganizationUpgradeRecord | null) => void;
    record: () => PersonalOrganizationUpgradeRecord | null;
  } {
    let holding = false;
    let current = true;
    let host = 'computer-a';
    let stored: PersonalOrganizationUpgradeRecord | null = record;
    const held: Settle[] = [];
    const listeners = new Set<() => void>();
    const polls: Array<() => void> = [];
    const answer = (): Promise<PersonalProjectOperation | null> =>
      holding
        ? new Promise((resolve, reject) => {
            held.push((reply) =>
              'error' in reply ? reject(reply.error) : resolve(reply.value),
            );
          })
        : Promise.resolve(move('pending'));
    const convert = jest.fn(async (): Promise<PersonalProjectOperation> => {
      const operation = await answer();
      if (operation === null) throw new Error('lost');
      return operation;
    });
    const store = createPersonalOrganizationUpgradeStore({
      accountKey,
      personalOrganizationId,
      recovery: {
        read: () => stored,
        write: (value) => {
          stored = value;
          return true;
        },
      },
      maxPolls: 5,
      schedule: (callback) => {
        polls.push(callback);
        return (): void => undefined;
      },
      port: {
        get desktopSessionId(): string {
          return host;
        },
        isCurrent: () => current,
        canPromote: true,
        canInvite: false,
        canBringProjects: true,
        promote: () => Promise.resolve(promotion),
        invite: jest.fn(),
        listProjects: () => Promise.resolve([]),
        convert,
        status: answer,
        onReconnect: (listener) => {
          listeners.add(listener);
          return (): void => {
            listeners.delete(listener);
          };
        },
      },
    });
    return {
      store,
      held,
      hold: (on) => {
        holding = on;
      },
      convert,
      reconnect: () => listeners.forEach((listener) => listener()),
      runPoll: () => polls.pop()?.(),
      setCurrent: (value) => {
        current = value;
      },
      setHost: (value) => {
        host = value;
      },
      setRecord: (value) => {
        stored = value;
      },
      record: () => stored,
    };
  }
  type Harness = ReturnType<typeof harness>;
  // Each entry point starts its port call and leaves it held.
  const entries: ReadonlyArray<{
    name: string;
    record: PersonalOrganizationUpgradeRecord;
    kind: 'read' | 'write';
    start: (h: Harness) => Promise<void>;
  }> = [
    {
      name: 'adopt',
      kind: 'read',
      // A restored draft whose promotion reply was lost.
      record: saved({ promotion: null, submittedName: 'Team' }),
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        void h.store.getState().submit();
      },
    },
    {
      name: 'convert reply',
      kind: 'write',
      record: saved(),
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        void h.store.getState().retryProjects(['alpha']);
      },
    },
    {
      name: 'refresh',
      kind: 'read',
      record: saved(),
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        void h.store.getState().refreshOperation();
      },
    },
    {
      name: 'poll',
      kind: 'read',
      record: saved(),
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        h.runPoll();
      },
    },
    {
      name: 'rediscover',
      kind: 'read',
      record: saved(),
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        h.reconnect();
      },
    },
    {
      name: 'restore',
      kind: 'read',
      record: saved(),
      start: async (h) => {
        h.hold(true);
        void h.store.getState().restore();
        await flush();
      },
    },
  ];
  const invalidations: ReadonlyArray<{
    name: string;
    reads: boolean;
    run: (h: Harness, entry: (typeof entries)[number]) => Promise<void>;
  }> = [
    {
      name: 'dispose',
      reads: false,
      run: (h) => Promise.resolve(h.store.getState().dispose()),
    },
    {
      name: 'account change',
      reads: false,
      run: (h) => Promise.resolve(h.setCurrent(false)),
    },
    {
      name: 'computer change',
      reads: false,
      run: (h) => Promise.resolve(h.setHost('computer-b')),
    },
    {
      name: 'operation replaced',
      reads: false,
      run: async (h, entry) => {
        h.setRecord({
          ...entry.record,
          conversionOperationId: '20000000-0000-4000-8000-000000000007',
        });
        void h.store.getState().restore();
        await flush();
      },
    },
    {
      name: 'checklist replaced',
      reads: false,
      run: async (h, entry) => {
        h.setRecord({
          ...entry.record,
          promotionOperationId: '20000000-0000-4000-8000-000000000008',
        });
        void h.store.getState().restore();
        await flush();
      },
    },
    {
      // Another tab's submission claims the saved record; this tab's run no
      // longer owns it, so its reply is dropped from the store and the record.
      name: 'record taken over',
      reads: false,
      run: (h, entry) =>
        Promise.resolve(
          h.setRecord({
            ...entry.record,
            promotionOperationId: '20000000-0000-4000-8000-000000000009',
            conversionOperationId: '20000000-0000-4000-8000-000000000010',
          }),
        ),
    },
    {
      // Another tab claims the record and then clears it. This run saved the
      // record, so the missing record is not one it may write back.
      name: 'record taken over and cleared',
      reads: false,
      run: (h, entry) => {
        h.setRecord({
          ...entry.record,
          promotionOperationId: '20000000-0000-4000-8000-000000000011',
          conversionOperationId: '20000000-0000-4000-8000-000000000012',
        });
        h.setRecord(null);
        return Promise.resolve();
      },
    },
    {
      name: 'newer read applied',
      reads: true,
      run: async (h) => {
        void h.store.getState().refreshOperation();
        await flush();
        h.held.at(-1)?.({ value: move('pending') });
        await flush();
      },
    },
  ];
  const replies: ReadonlyArray<{
    name: string;
    reply: Parameters<Settle>[0];
  }> = [
    { name: 'value', reply: { value: move('moved') } },
    { name: 'null', reply: { value: null } },
    { name: 'error', reply: { error: new Error('lost') } },
  ];
  const cases = entries.flatMap((entry) =>
    invalidations
      .filter((invalidation) => !invalidation.reads || entry.kind === 'read')
      .flatMap((invalidation) =>
        replies.map(
          (reply) => [entry.name, invalidation.name, reply.name] as const,
        ),
      ),
  );

  test.each(cases)(
    '%s, then %s, then a late %s reply changes nothing and starts no move',
    async (entryName, invalidationName, replyName) => {
      const entry = entries.find(({ name }) => name === entryName);
      const invalidation = invalidations.find(
        ({ name }) => name === invalidationName,
      );
      const reply = replies.find(({ name }) => name === replyName);
      if (!entry || !invalidation || !reply) throw new Error('Unknown case');
      const h = harness(entry.record);
      await entry.start(h);
      await flush();
      expect(h.held).toHaveLength(1);
      const late = h.held[0];
      await invalidation.run(h, entry);
      const before = h.store.getState();
      const conversion = {
        operation: before.operation,
        conversionFailure: before.conversionFailure,
        selection: before.selection,
      };
      const converts = h.convert.mock.calls.length;
      const recordBefore = h.record();
      late?.(reply.reply);
      await flush();
      const after = h.store.getState();
      expect({
        operation: after.operation,
        conversionFailure: after.conversionFailure,
        selection: after.selection,
      }).toEqual(conversion);
      expect(h.convert).toHaveBeenCalledTimes(converts);
      expect(h.record()).toEqual(recordBefore);
    },
  );

  test('the same reply applies while its ticket is current', async () => {
    const h = harness(saved());
    await h.store.getState().restore();
    h.hold(true);
    void h.store.getState().refreshOperation();
    await flush();
    h.held[0]?.({ value: move('moved') });
    await flush();
    expect(h.store.getState().operation?.projects[0]?.outcome).toBe('moved');
  });

  // A reconnect whose read records nothing saves nothing: another tab may
  // have confirmed this run's invite meanwhile, and its receipt survives.
  test.each(['null', 'error'] as const)(
    'a reconnect whose read records nothing (%s) keeps another tab’s invite receipt',
    async (replyName) => {
      const h = harness(saved());
      await h.store.getState().restore();
      await flush();
      h.hold(true);
      h.reconnect();
      await flush();
      expect(h.held).toHaveLength(1);
      const receipt = {
        status: 'sent' as const,
        inviteId: '20000000-0000-4000-8000-000000000013',
      };
      const confirmed = { ...saved(), invite: receipt };
      h.setRecord(confirmed);
      h.held[0]?.(
        replyName === 'null' ? { value: null } : { error: new Error('lost') },
      );
      await flush();
      expect(h.record()).toEqual(confirmed);
      h.store.getState().dispose();
    },
  );

  // I1: a failure is not a result. It never makes a concurrent read stale,
  // and it never replaces a result recorded while it was in flight.
  const concurrent: ReadonlyArray<{
    name: string;
    start: (h: Harness) => Promise<void>;
  }> = [
    {
      name: 'a restore read and a reconnect read',
      start: (h) => {
        h.hold(true);
        void h.store.getState().restore();
        h.reconnect();
        return Promise.resolve();
      },
    },
    {
      name: 'a restore read and Check again',
      start: (h) => {
        h.hold(true);
        void h.store.getState().restore();
        void h.store.getState().refreshOperation();
        return Promise.resolve();
      },
    },
    {
      name: 'a retry and a reconnect read',
      start: async (h) => {
        await h.store.getState().restore();
        h.hold(true);
        void h.store.getState().retryProjects(['alpha']);
        await flush();
        h.reconnect();
      },
    },
  ];
  test.each(
    concurrent.flatMap(({ name }) =>
      [0, 1].flatMap((failing) =>
        [0, 1].map((first) => [name, failing, first] as const),
      ),
    ),
  )(
    '%s: call %i fails, call %i settles first, and the success still shows',
    async (name, failing, first) => {
      const entry = concurrent.find((candidate) => candidate.name === name);
      if (!entry) throw new Error('Unknown case');
      const h = harness(saved());
      await entry.start(h);
      await flush();
      const calls = h.held.slice(0, 2);
      expect(calls).toHaveLength(2);
      const settle = (index: number): void =>
        calls[index]?.(
          index === failing
            ? { error: new Error('offline') }
            : { value: move('moved') },
        );
      settle(first);
      await flush();
      settle(1 - first);
      await flush();
      expect(h.store.getState().operation?.projects[0]?.outcome).toBe('moved');
      expect(h.store.getState().conversionFailure).toBeNull();
      h.store.getState().dispose();
    },
  );
});

// CAN-6590: only a record another run wrote is a claim. When storage rejects
// this run's own write, the older run's leftover record is not a takeover.
test('a rejected recovery write keeps the run: promotion reaches the checklist and Retry sends a move', async () => {
  const accountKey = 'account';
  const personalOrganizationId = '30000000-0000-4000-8000-000000000001';
  const teamId = '30000000-0000-4000-8000-000000000002';
  let nextId = 0;
  const createId = (): string =>
    `30000000-0000-4000-8000-1000000000${String((nextId += 1)).padStart(2, '0')}`;
  const stored = new Map<string, string>();
  const recovery = createBrowserUpgradeRecovery(accountKey, {
    getItem: (key) => stored.get(key) ?? null,
    setItem: () => {
      throw new DOMException(
        'The quota has been exceeded.',
        'QuotaExceededError',
      );
    },
    removeItem: (key) => void stored.delete(key),
  });
  // An older run's record, saved before storage filled up.
  const older: PersonalOrganizationUpgradeRecord = {
    accountKey,
    personalOrganizationId,
    promotionOperationId: '30000000-0000-4000-8000-000000000098',
    conversionOperationId: '30000000-0000-4000-8000-000000000099',
    name: 'Older',
    selection: [],
    inviteEmail: '',
    promotion: null,
    invite: null,
  };
  stored.set(
    `canopy.personal-organization-upgrade.v1:${accountKey}`,
    JSON.stringify(older),
  );
  const operation = (operationId: string): PersonalProjectOperation => ({
    operationId,
    accountId: accountKey,
    organizationId: teamId,
    desktopSessionId: 'computer-a',
    selection: ['alpha'],
    projects: [{ workspaceId: 'alpha', stage: 'queued', outcome: 'pending' }],
    terminalReason: 'invalid-canopy-json',
    updatedAt: new Date().toISOString(),
  });
  const convert = jest.fn(
    (request: { operationId: string }): Promise<PersonalProjectOperation> =>
      Promise.resolve(operation(request.operationId)),
  );
  const store = createPersonalOrganizationUpgradeStore({
    accountKey,
    personalOrganizationId,
    recovery,
    createId,
    maxPolls: 0,
    port: {
      desktopSessionId: 'computer-a',
      canPromote: true,
      canInvite: false,
      canBringProjects: true,
      promote: ({ operationId }) =>
        Promise.resolve({
          promotion: {
            organizationId: teamId,
            name: 'Team',
            personalOrganizationId: '30000000-0000-4000-8000-000000000003',
            operationId,
            alreadyUpgraded: false,
            warnings: [],
          },
          contextSwitched: true,
          warnings: [],
        }),
      invite: jest.fn(),
      listProjects: () =>
        Promise.resolve([
          { workspaceId: 'alpha', name: 'Alpha', kind: 'single-repo' },
        ]),
      convert,
      status: () => Promise.resolve(null),
    },
  });
  await store.getState().loadProjects();
  store.getState().setName('Team');
  await store.getState().submit();
  expect(store.getState().promotion?.promotion.organizationId).toBe(teamId);
  expect(store.getState().phase).not.toBe('promoting');
  expect(store.getState().conversionFailure?.code).toBe('invalid-canopy-json');
  expect(convert).toHaveBeenCalledTimes(1);

  await store.getState().retryProjects(['alpha']);
  expect(convert).toHaveBeenCalledTimes(2);
  expect(convert.mock.calls[1]?.[0].operationId).not.toBe(
    convert.mock.calls[0]?.[0].operationId,
  );
  store.getState().dispose();
});
