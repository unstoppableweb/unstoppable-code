import {
  parseAgentDelegationSpawnRequest,
  type AgentDelegationResult,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import { AgentRunnerRegistry } from '../runner-registry';
import { createDelegationRunState, reduceDelegationEvent } from '../lifecycle';
import { projectAgentRoute, validateAgentRoute } from '../route';
import { waitForDelegations } from '../wait';
import { FakeParent, FakeRunner, routeFixture } from './fixtures';
import { registerDaemonGatewayIndexEquivalenceSuite } from '../../../lib/__tests__/daemon-gateway-index-equivalence-suite';

describe('third parent and two-mode runner contract', () => {
  it.each([
    {
      mode: 'local-sdk',
      modelId: 'logical-local',
      thinkingLevel: 'low' as const,
      capabilities: ['read'],
    },
    {
      mode: 'remote-test',
      modelId: 'logical-remote',
      thinkingLevel: 'high' as const,
      capabilities: ['read', 'progress'],
    },
  ])(
    'runs the same lifecycle through $mode without a provider branch',
    async ({ mode, modelId, thinkingLevel, capabilities }) => {
      const parent = new FakeParent();
      const registry = new AgentRunnerRegistry();
      const runner = new FakeRunner(mode);
      const registrationId = `third-${mode}`;
      registry.register({ apiVersion: 1, registrationId, adapter: runner });
      const route = routeFixture({
        selectedModelId: modelId,
        runtimeKind: mode,
        runnerRegistrationId: registrationId,
        supportedThinkingLevels: [thinkingLevel],
        capabilities,
      });
      const context = {
        harnessId: parent.harnessId,
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'parent-chat',
        sessionKey: 'root-session',
        turnId: 'root-turn',
        toolCallId: 'native-call',
        runtimeGeneration: 1,
        depth: 0,
      };
      parent.callers.set('opaque-native-call', context);
      const originalContext = { ...context };
      const controller = new AbortController();
      const task = parseAgentDelegationSpawnRequest({
        modelId,
        description: 'review',
        prompt: 'Read the file',
        thinkingLevel,
      });
      if (!task.ok) throw new Error(task.error.message);
      expect(validateAgentRoute(modelId, thinkingLevel, route).ok).toBe(true);
      expect(validateAgentRoute(modelId, 'ultra', route).ok).toBe(false);
      await parent.replaceTools(
        ['managed-spawn', 'managed-wait', 'managed-stop'],
        1,
        controller.signal,
      );
      const acquired = registry.acquire(route);
      if (!acquired.ok) throw new Error(acquired.error.message);
      let state = createDelegationRunState('child', 1);
      try {
        expect(await acquired.value.adapter.canRun(route)).toEqual({
          available: true,
        });
        const native = await acquired.value.adapter.start(
          {
            delegationId: 'child',
            runGeneration: 1,
            launchKey: 'stable-reservation',
            parent: parent.getParentContext('opaque-native-call'),
            task: task.value,
            route,
            cwd: '/fixture/worktree',
            effectivePermission: 'read-only',
            signal: controller.signal,
          },
          (event): Promise<void> => {
            state = reduceDelegationEvent(state, event);
            return Promise.resolve();
          },
        );
        await runner.sink?.({
          delegationId: 'child',
          runGeneration: 1,
          sequence: 1,
          occurredAt: 1,
          event: { type: 'started', nativeSessionId: 'child-session' },
        });
        const snapshot = (): AgentDelegationSnapshot => ({
          ...state,
          routeSnapshot: projectAgentRoute(route),
        });
        expect(
          await waitForDelegations(
            { delegationIds: ['child'], timeoutMs: 0 },
            {
              getSnapshot: snapshot,
              subscribe: (): (() => void) => (): void => {},
            },
          ),
        ).toMatchObject({ ok: true, value: { timedOut: true } });
        expect(runner.stopped).toEqual([]);
        await runner.sink?.({
          delegationId: 'child',
          runGeneration: 1,
          sequence: 2,
          occurredAt: 2,
          event: {
            type: 'terminal',
            status: 'completed',
            finalText: 'Child report',
          },
        });
        const delivery = {
          deliveryId: 'delivery-child',
          text: state.finalText ?? '',
        };
        expect(await parent.deliverNotification(context, delivery)).toEqual(
          await parent.deliverNotification(context, delivery),
        );
        expect(parent.notifications.size).toBe(1);
        expect(context).toEqual(originalContext);
        expect(state.nativeSessionId).toBe('child-session');
        expect(runner.starts[0]?.task.contextPolicy).toBe('task_only');
        expect(runner.starts[0]?.effectivePermission).toBe('read-only');
        registry.unregister(registrationId);
        expect(registry.acquire(route).ok).toBe(false);
        await acquired.value.adapter.close(native);
        expect(runner.closed).toEqual(['child']);
      } finally {
        acquired.value.release();
      }
    },
  );

  it('rolls back a failed fake capability replacement and preserves the original owner', async () => {
    const parent = new FakeParent();
    const current = new AbortController();
    await parent.replaceTools(['old-projection'], 1, current.signal);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      parent.replaceTools(['new-projection'], 2, cancelled.signal),
    ).rejects.toThrow();
    expect(parent.generation).toBe(1);
    expect(parent.tools).toEqual(['old-projection']);
    await expect(
      parent.replaceTools(['stale-projection'], 1, current.signal),
    ).rejects.toThrow();
  });
});

it('routes both third-harness modes through the durable broker and replays third-parent results without relaunch', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AgentDelegationBroker } = await import('../broker');
  const { FileDelegationStorage } = await import('../storage');
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'third-delegation-'),
  );
  const parent = new FakeParent();
  const registry = new AgentRunnerRegistry();
  const local = new FakeRunner('local-sdk');
  const remote = new FakeRunner('remote-test');
  registry.register({
    apiVersion: 1,
    registrationId: 'third-local',
    adapter: local,
  });
  registry.register({
    apiVersion: 1,
    registrationId: 'third-remote',
    adapter: remote,
  });
  const routes = new Map([
    [
      'local-model',
      routeFixture({
        selectedModelId: 'local-model',
        supportedThinkingLevels: ['low'],
        capabilities: ['read'],
      }),
    ],
    [
      'remote-model',
      routeFixture({
        selectedModelId: 'remote-model',
        runtimeKind: 'remote-test',
        runnerRegistrationId: 'third-remote',
        supportedThinkingLevels: ['high'],
        capabilities: ['read', 'progress'],
      }),
    ],
  ]);
  const context = {
    harnessId: parent.harnessId,
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    sessionKey: 'p/w/c',
    turnId: 't',
    toolCallId: 'call',
    depth: 0,
    runtimeGeneration: 1,
  };
  parent.callers.set('native', context);
  const storage = new FileDelegationStorage(directory);
  const options = {
    registry,
    storage,
    cwd: directory,
    capacity: 2,
    resolveRoute: (
      _parent: unknown,
      task: { modelId: string },
    ): Promise<AgentDelegationResult<ReturnType<typeof routeFixture>>> => {
      const route = routes.get(task.modelId);
      return Promise.resolve(
        route
          ? { ok: true, value: route }
          : {
              ok: false,
              error: {
                code: 'route_unavailable',
                message: 'No configured route',
                retryable: false,
              },
            },
      );
    },
    authorize: (): Promise<{ ok: true; value: undefined }> =>
      Promise.resolve({
        ok: true,
        value: undefined,
      }),
  };
  const broker = new AgentDelegationBroker(options);
  let brokerClosed = false;
  const ids: string[] = [];
  try {
    await broker.initialize();
    for (const [index, modelId] of Array.from(
      ['local-model', 'remote-model'].entries(),
    )) {
      const owner = {
        ...parent.getParentContext('native'),
        toolCallId: `call-${index}`,
      };
      const input = {
        modelId,
        description: 'Independent review',
        prompt: 'Read the error handling.',
        thinkingLevel: index === 0 ? 'low' : 'high',
      };
      const runner = index === 0 ? local : remote;
      const start = runner.start.bind(runner);
      let started: () => void = () => undefined;
      const nativeStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      jest.spyOn(runner, 'start').mockImplementation(async (request, sink) => {
        const handle = await start(request, sink);
        started();
        return handle;
      });
      const result = await broker.spawn(owner, input);
      if (!result.ok) throw new Error(result.error.message);
      const id = result.value.delegationId;
      ids.push(id);
      expect(await broker.spawn(owner, input)).toMatchObject({
        ok: true,
        value: { delegationId: id },
      });
      await nativeStarted;
      expect(runner.starts).toHaveLength(1);
      registry.unregister(index === 0 ? 'third-local' : 'third-remote');
      await runner.sink?.({
        delegationId: id,
        runGeneration: 1,
        sequence: 1,
        occurredAt: 1,
        event: { type: 'started', nativeSessionId: `native-${index}` },
      });
      await runner.sink?.({
        delegationId: id,
        runGeneration: 1,
        sequence: 2,
        occurredAt: 2,
        event: {
          type: 'terminal',
          status: 'completed',
          finalText: `Finding ${index}`,
        },
      });
      expect(await broker.getOutput(owner, { delegationId: id })).toMatchObject(
        {
          ok: true,
          value: { result: { resultIndex: 1, finalText: `Finding ${index}` } },
        },
      );
    }
    await broker.close();
    brokerClosed = true;
    expect(parent.notifications.size).toBe(0);
    const recovered = new AgentDelegationBroker(options);
    await recovered.initialize();
    try {
      const history = await recovered.transcripts(context);
      expect(
        history
          .map((item) => {
            const routeSnapshot = item.snapshot.routeSnapshot;
            if (!routeSnapshot)
              throw new Error('Expected persisted route snapshot');
            return routeSnapshot.runtimeKind;
          })
          .sort(),
      ).toEqual(['local-sdk', 'remote-test']);
      expect(
        history.every((item) => item.snapshot.status === 'completed'),
      ).toBe(true);
      expect(JSON.stringify(history)).not.toContain('private-account');
      expect(
        (await storage.load()).every(
          (record) => record.delivery.status === 'suppressed',
        ),
      ).toBe(true);
      expect(local.starts).toHaveLength(1);
      expect(remote.starts).toHaveLength(1);
      expect(local.closed).toEqual([ids[0]]);
      expect(remote.closed).toEqual([ids[1]]);
    } finally {
      await recovered.close();
    }
  } finally {
    if (!brokerClosed) await broker.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('refuses follow-ups and host steers while the host admission is closed, without a receipt, and admits the same call once it reopens (CAN-9909 B4-0)', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AgentDelegationBroker } = await import('../broker');
  const { FileDelegationStorage } = await import('../storage');
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'message-admission-'),
  );
  const parent = new FakeParent();
  const registry = new AgentRunnerRegistry();
  const local = new FakeRunner('local-sdk');
  registry.register({
    apiVersion: 1,
    registrationId: 'third-local',
    adapter: local,
  });
  parent.callers.set('native', {
    harnessId: parent.harnessId,
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    sessionKey: 'p/w/c',
    turnId: 't',
    toolCallId: 'call',
    depth: 0,
    runtimeGeneration: 1,
  });
  let admissionOpen = true;
  const broker = new AgentDelegationBroker({
    registry,
    storage: new FileDelegationStorage(directory),
    cwd: directory,
    capacity: 2,
    admissionGatesMessages: true,
    admissionOpen: (): boolean => admissionOpen,
    resolveRoute: (): Promise<
      AgentDelegationResult<ReturnType<typeof routeFixture>>
    > =>
      Promise.resolve({
        ok: true,
        value: routeFixture({
          selectedModelId: 'local-model',
          supportedThinkingLevels: ['low'],
          capabilities: ['read'],
        }),
      }),
    authorize: (): Promise<{ ok: true; value: undefined }> =>
      Promise.resolve({ ok: true, value: undefined }),
  });
  const refused = {
    ok: false,
    error: { code: 'capability_unavailable', retryable: true },
  };
  try {
    await broker.initialize();
    const owner = parent.getParentContext('native');
    const spawned = await broker.spawn(owner, {
      modelId: 'local-model',
      description: 'Finished delegate',
      prompt: 'Read the error handling.',
      thinkingLevel: 'low',
    });
    if (!spawned.ok) throw new Error(spawned.error.message);
    const id = spawned.value.delegationId;
    for (let tick = 0; tick < 100 && !local.sink; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await local.sink?.({
      delegationId: id,
      runGeneration: 1,
      sequence: 1,
      occurredAt: 1,
      event: { type: 'started', nativeSessionId: 'native-1' },
    });
    await local.sink?.({
      delegationId: id,
      runGeneration: 1,
      sequence: 2,
      occurredAt: 2,
      event: { type: 'terminal', status: 'completed', finalText: 'Done' },
    });
    const file = path.join(directory, `${id}.json`);
    const before = await fs.readFile(file, 'utf8');
    admissionOpen = false;
    const caller = { ...owner, toolCallId: 'call-follow-up' };
    const followUp = {
      delegationId: id,
      operation: 'follow_up',
      message: 'More',
    };
    // Refused every time while closed: the refusal is never replayed.
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await broker.manage(caller, followUp)).toMatchObject(refused);
    expect(
      await broker.manage(
        { ...owner, toolCallId: 'call-steer' },
        { delegationId: id, operation: 'steer', message: 'More' },
      ),
    ).toMatchObject(refused);
    // A user's message, whose failures are otherwise durably receipted.
    const userId = '6f0c2f6e-8a4b-4c55-9d1e-2b7a3c9e4f10';
    const user = { ...owner, controlAuthor: 'user' as const };
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await broker.message(user, followUp, userId)).toMatchObject(
        refused,
      );
    expect(
      await broker.deliverHostMessage(id, 'Note', 'attempt-1'),
    ).toMatchObject(refused);
    // An interrupt is not admission-gated.
    expect(
      await broker.manage(
        { ...owner, toolCallId: 'call-interrupt' },
        { delegationId: id, operation: 'interrupt' },
      ),
    ).not.toMatchObject({ error: { code: 'capability_unavailable' } });
    // Nothing was written: no control, no failure receipt.
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(local.starts).toHaveLength(1);
    // The same call is admitted afresh once admission reopens: it reaches
    // the route check (this fixture route cannot resume a native session).
    admissionOpen = true;
    const routeAnswer = {
      ok: false,
      error: {
        code: 'capability_unavailable',
        message: 'This route cannot resume a native child session.',
        retryable: false,
      },
    };
    expect(await broker.manage(caller, followUp)).toMatchObject(routeAnswer);
    expect(await broker.message(user, followUp, userId)).toMatchObject(
      routeAnswer,
    );
  } finally {
    await broker.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('replays a host steer folded into a queued continuation while admission is closed, and refuses a fresh one before it folds (CAN-9909 B4-0)', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AgentDelegationBroker } = await import('../broker');
  const { FileDelegationStorage } = await import('../storage');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'host-coalesce-'));
  const parent = new FakeParent();
  const registry = new AgentRunnerRegistry();
  const local = new FakeRunner('local-sdk');
  registry.register({
    apiVersion: 1,
    registrationId: 'third-local',
    adapter: local,
  });
  parent.callers.set('native', {
    harnessId: parent.harnessId,
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    sessionKey: 'p/w/c',
    turnId: 't',
    toolCallId: 'call',
    depth: 0,
    runtimeGeneration: 1,
  });
  let admissionOpen = true;
  const broker = new AgentDelegationBroker({
    registry,
    storage: new FileDelegationStorage(directory),
    cwd: directory,
    capacity: 1,
    admissionGatesMessages: true,
    admissionOpen: (): boolean => admissionOpen,
    resolveRoute: (): Promise<
      AgentDelegationResult<ReturnType<typeof routeFixture>>
    > =>
      Promise.resolve({
        ok: true,
        value: routeFixture({
          selectedModelId: 'local-model',
          supportedThinkingLevels: ['low'],
          capabilities: ['read', 'resume'],
        }),
      }),
    authorize: (): Promise<{ ok: true; value: undefined }> =>
      Promise.resolve({ ok: true, value: undefined }),
  });
  const owner = parent.getParentContext('native');
  const spawn = async (toolCallId: string): Promise<string> => {
    const before = local.starts.length;
    const spawned = await broker.spawn(
      { ...owner, toolCallId },
      {
        modelId: 'local-model',
        description: 'Delegate',
        prompt: 'Read the error handling.',
        thinkingLevel: 'low',
      },
    );
    if (!spawned.ok) throw new Error(spawned.error.message);
    for (let tick = 0; tick < 100 && local.starts.length === before; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const id = spawned.value.delegationId;
    await local.sinks.get(id)?.({
      delegationId: id,
      runGeneration: 1,
      sequence: 1,
      occurredAt: 1,
      event: { type: 'started', nativeSessionId: `native-${toolCallId}` },
    });
    return id;
  };
  try {
    await broker.initialize();
    const first = await spawn('call-first');
    await local.sinks.get(first)?.({
      delegationId: first,
      runGeneration: 1,
      sequence: 2,
      occurredAt: 2,
      event: { type: 'terminal', status: 'completed', finalText: 'Done' },
    });
    // A running second delegate holds the only slot, so a follow-up of the
    // first queues as a continuation.
    await spawn('call-second');
    expect(
      await broker.manage(
        { ...owner, toolCallId: 'call-follow-up' },
        { delegationId: first, operation: 'follow_up', message: 'More' },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await broker.deliverHostMessage(
        first,
        'Folded',
        '1d7e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d',
      ),
    ).toMatchObject({ ok: true, value: { status: 'accepted' } });
    const file = path.join(directory, `${first}.json`);
    const before = await fs.readFile(file, 'utf8');
    expect(before).toContain('Folded');
    admissionOpen = false;
    // The folded attempt still replays; a fresh one is refused unfolded.
    expect(
      await broker.deliverHostMessage(
        first,
        'Folded',
        '1d7e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d',
      ),
    ).toMatchObject({ ok: true, value: { status: 'accepted' } });
    expect(
      await broker.deliverHostMessage(
        first,
        'Late',
        '2e8f6d4b-3c5a-4b7f-9d0e-1f2a3b4c5d6e',
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'capability_unavailable', retryable: true },
    });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  } finally {
    await broker.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// CAN-9184: the delegation broker and its records live in core-runtime and
// read the host OS and the brand's tool namespace only through the ports their
// host installed.
it('stops a launch already inside the broker when the host closes admission (CAN-9909)', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AgentDelegationBroker } = await import('../broker');
  const { FileDelegationStorage } = await import('../storage');
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'admission-fence-'),
  );
  const parent = new FakeParent();
  const registry = new AgentRunnerRegistry();
  const local = new FakeRunner('local-sdk');
  registry.register({
    apiVersion: 1,
    registrationId: 'third-local',
    adapter: local,
  });
  const context = {
    harnessId: parent.harnessId,
    projectId: 'p',
    worktreeId: 'w',
    chatId: 'c',
    sessionKey: 'p/w/c',
    turnId: 't',
    toolCallId: 'call',
    depth: 0,
    runtimeGeneration: 1,
  };
  parent.callers.set('native', context);
  let admissionOpen = true;
  let routeRequested: () => void = () => undefined;
  const routeRequestedOnce = new Promise<void>((resolve) => {
    routeRequested = resolve;
  });
  let releaseRoute: () => void = () => undefined;
  const routeReleased = new Promise<void>((resolve) => {
    releaseRoute = resolve;
  });
  const broker = new AgentDelegationBroker({
    registry,
    storage: new FileDelegationStorage(directory),
    cwd: directory,
    capacity: 2,
    admissionOpen: (): boolean => admissionOpen,
    resolveRoute: async (): Promise<
      AgentDelegationResult<ReturnType<typeof routeFixture>>
    > => {
      routeRequested();
      await routeReleased;
      return {
        ok: true,
        value: routeFixture({
          selectedModelId: 'local-model',
          supportedThinkingLevels: ['low'],
          capabilities: ['read'],
        }),
      };
    },
    authorize: (): Promise<{ ok: true; value: undefined }> =>
      Promise.resolve({ ok: true, value: undefined }),
  });
  try {
    await broker.initialize();
    const spawned = broker.spawn(parent.getParentContext('native'), {
      modelId: 'local-model',
      description: 'Held launch',
      prompt: 'Read the error handling.',
      thinkingLevel: 'low',
    });
    await routeRequestedOnce;
    // Off (or an authority change) commits while route resolution is held.
    admissionOpen = false;
    releaseRoute();
    const result = await spawned;
    // Give an unfenced launch ample time to reach its runner.
    for (let tick = 0; tick < 100 && local.starts.length === 0; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    // The held launch never reaches its runner once admission closed.
    expect(local.starts).toHaveLength(0);
    expect(result).toBeDefined();
  } finally {
    await broker.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

describe('delegation host ports (CAN-9184)', () => {
  const EARLIER_MODULES = new Set([
    'card-state-rules',
    'managed-message-receipt-v2',
    'receipt-reply',
    'settlement-identity',
    'transcript-port',
  ]);
  const PORT_MODULE = 'delegation-host-ports';
  const CORE_SPEC = '@canopy/core-runtime/node/chat/delegation/';
  const DESKTOP_ORIGINS: Readonly<
    Record<string, { oldPath: string; consumers: readonly string[] }>
  > = {
    'card-persistence': {
      oldPath:
        'apps/desktop-app/src/main/agents/delegation/card-persistence.ts',
      consumers: ['apps/desktop-app/src/main/agents/delegation/service.ts'],
    },
    recovery: {
      oldPath: 'apps/desktop-app/src/main/agents/delegation/recovery.ts',
      consumers: ['apps/desktop-app/src/main/agents/delegation/service.ts'],
    },
    // CAN-9909 B1: the daemon chat host binds it over its own repository.
    'repository-transcript-port': {
      oldPath:
        'apps/desktop-app/src/main/agents/delegation/repository-transcript-port.ts',
      consumers: [
        'apps/desktop-app/src/main/agents/delegation/service.ts',
        'apps/desktop-app/src/main/agents/delegation/record-reader.ts',
        'apps/desktop-app/src/main/agents/delegation/host-read-composition.ts',
        'apps/core-daemon/src/chat-host-delegation-transcript-port.ts',
      ],
    },
  };
  const SKIPPED_DIRECTORIES = new Set([
    'node_modules',
    '__tests__',
    '__scratch__',
    'out',
    'dist',
    '.next',
    'generated',
  ]);
  let root: string;

  async function paths(): Promise<{
    repo: string;
    oldDir: string;
    coreDir: string;
  }> {
    const nodePath = await import('node:path');
    const repo = nodePath.join(__dirname, '..', '..', '..', '..', '..', '..');
    return {
      repo,
      oldDir: nodePath.join(
        repo,
        'packages/desktop-shared/src/node/delegation',
      ),
      coreDir: nodePath.join(
        repo,
        'packages/core-runtime/src/node/chat/delegation',
      ),
    };
  }

  async function moduleNames(directory: string): Promise<string[]> {
    const { readdir } = await import('node:fs/promises');
    return (await readdir(directory, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.d.ts'),
      )
      .map((entry) => entry.name.replace(/\.ts$/, ''))
      .sort();
  }

  // The scan covers about 9,000 files; one-at-a-time reads exceeded Jest's
  // 5 s timeout on CI runners (CAN-10245), so reads run in a bounded pool.
  const IO_CONCURRENCY = 32;

  async function mapConcurrently<T, R>(
    items: readonly T[],
    map: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results: R[] = [];
    let next = 0;
    async function worker(): Promise<void> {
      while (next < items.length) {
        const index = next++;
        results[index] = await map(items[index]);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(IO_CONCURRENCY, items.length) }, worker),
    );
    return results;
  }

  async function sourceFiles(roots: readonly string[]): Promise<string[]> {
    const { readdir } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const files: string[] = [];
    let directories = [...roots];
    while (directories.length > 0) {
      const listings = await mapConcurrently(directories, async (directory) =>
        (await readdir(directory, { withFileTypes: true })).map((entry) => ({
          entry,
          path: nodePath.join(directory, entry.name),
        })),
      );
      directories = [];
      for (const { entry, path } of listings.flat()) {
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) directories.push(path);
        } else if (
          /\.tsx?$/.test(entry.name) &&
          !/\.(d|test)\.tsx?$/.test(entry.name)
        )
          files.push(path);
      }
    }
    return files;
  }

  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const nodePath = await import('node:path');
    root = await mkdtemp(nodePath.join(tmpdir(), 'delegation-host-ports-'));
  });

  afterEach(async () => {
    jest.useRealTimers();
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  });

  it('refuses with a typed error while nothing is installed, and renames nothing', async () => {
    const { existsSync } = await import('node:fs');
    const { writeFile } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    await jest.isolateModulesAsync(async (): Promise<void> => {
      const ports =
        await import('@canopy/core-runtime/node/chat/delegation/delegation-host-ports');
      const storage =
        await import('@canopy/core-runtime/node/chat/delegation/private-storage');
      const tombstone =
        await import('@canopy/core-runtime/node/chat/delegation/watch-delegates-tombstone');
      const from = nodePath.join(root, 'record.tmp');
      const to = nodePath.join(root, 'record.json');
      await writeFile(from, '{}');
      await expect(storage.renameWithRetry(from, to)).rejects.toBeInstanceOf(
        ports.DelegationHostPortsUnavailableError,
      );
      await expect(
        storage.assertPrivateDirectoryAcl(root),
      ).rejects.toBeInstanceOf(ports.DelegationHostPortsUnavailableError);
      expect(() =>
        tombstone.isWatchDelegatesCompatibilityName('WatchDelegates', 'claude'),
      ).toThrow(ports.DelegationHostPortsUnavailableError);
      expect(existsSync(from)).toBe(true);
      expect(existsSync(to)).toBe(false);
    });
  });

  it('installs once: the same ports again join, different ones throw, and handles release by identity', async () => {
    await jest.isolateModulesAsync(async (): Promise<void> => {
      const ports =
        await import('@canopy/core-runtime/node/chat/delegation/delegation-host-ports');
      const operatingSystem = (): 'linux' => 'linux';
      const release = ports.installDelegationHostPorts({
        operatingSystem,
        toolsNamespace: 'brand-a',
      });
      const joined = ports.installDelegationHostPorts({
        operatingSystem,
        toolsNamespace: 'brand-a',
      });
      expect(() =>
        ports.installDelegationHostPorts({
          operatingSystem: (): 'linux' => 'linux',
          toolsNamespace: 'brand-a',
        }),
      ).toThrow(ports.DelegationHostPortsConflictError);
      expect(() =>
        ports.installDelegationHostPorts({
          operatingSystem,
          toolsNamespace: 'brand-b',
        }),
      ).toThrow(ports.DelegationHostPortsConflictError);
      expect(ports.delegationHostOperatingSystem()).toBe('linux');
      expect(ports.delegationBrand.tools.namespace).toBe('brand-a');
      release();
      release();
      expect(ports.delegationBrand.tools.namespace).toBe('brand-a');
      joined();
      expect(() => ports.delegationHostOperatingSystem()).toThrow(
        ports.DelegationHostPortsUnavailableError,
      );
      const releaseB = ports.installDelegationHostPorts({
        operatingSystem,
        toolsNamespace: 'brand-b',
      });
      release();
      joined();
      expect(ports.delegationBrand.tools.namespace).toBe('brand-b');
      releaseB();
    });
  });

  it("installs core-platform's host OS and the current brand when reached through an old path", async () => {
    const { existsSync } = await import('node:fs');
    const { readFile, writeFile } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const { BRAND } = await import('@canopy/brand/current');
    const { hostOperatingSystem } =
      await import('@canopy/core-platform/host-platform');
    await jest.isolateModulesAsync(async (): Promise<void> => {
      const storage = await import('../private-storage');
      const ports =
        await import('@canopy/core-runtime/node/chat/delegation/delegation-host-ports');
      expect(ports.delegationHostOperatingSystem()).toBe(hostOperatingSystem());
      expect(ports.delegationBrand.tools.namespace).toBe(BRAND.tools.namespace);
      const from = nodePath.join(root, 'record.tmp');
      const to = nodePath.join(root, 'record.json');
      await writeFile(from, '{"ok":true}');
      await storage.renameWithRetry(from, to);
      expect(existsSync(from)).toBe(false);
      expect(await readFile(to, 'utf8')).toBe('{"ok":true}');
    });
  });

  it('every old-path module of the moved broker installs the host ports before re-exporting', async () => {
    const { readFile } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const { repo, oldDir, coreDir } = await paths();
    const moved = (await moduleNames(coreDir)).filter(
      (name) => !EARLIER_MODULES.has(name) && name !== PORT_MODULE,
    );
    expect(moved.length).toBeGreaterThanOrEqual(29);
    for (const name of moved) {
      const desktopOrigin = DESKTOP_ORIGINS[name];
      if (desktopOrigin) {
        const { existsSync } = await import('node:fs');
        expect(existsSync(nodePath.join(repo, desktopOrigin.oldPath))).toBe(
          false,
        );
        for (const consumer of desktopOrigin.consumers) {
          const text = await readFile(nodePath.join(repo, consumer), 'utf8');
          expect(text).toContain(`'${CORE_SPEC}${name}'`);
        }
        if (name === 'recovery') {
          const repository = await readFile(
            nodePath.join(
              repo,
              'packages/core-runtime/src/node/chat/state/services/chat-state-v2-repository.ts',
            ),
            'utf8',
          );
          expect(repository).toContain("from '../../delegation/recovery'");
          const desktop = await readFile(
            nodePath.join(
              repo,
              'apps/desktop-app/src/main/services/chat-state-v2-repository.ts',
            ),
            'utf8',
          );
          const exported = desktop.indexOf('export *');
          for (const installer of ['workspace', 'repository', 'diagnostics']) {
            const installed = desktop.indexOf(
              `import '../lib/chat-host-ports/${installer}';`,
            );
            expect(installed).toBeGreaterThanOrEqual(0);
            expect(installed).toBeLessThan(exported);
          }
          expect(
            desktop.indexOf(
              "import '@canopy/desktop-shared/node/delegation/core-host-ports';",
            ),
          ).toBeLessThan(exported);
          expect(desktop).toContain(
            "import '@canopy/desktop-shared/node/delegation/core-host-ports';",
          );
        }
        continue;
      }
      const text = await readFile(nodePath.join(oldDir, `${name}.ts`), 'utf8');
      expect(text.trim().split('\n')).toEqual([
        "import './core-host-ports';",
        `export * from '${CORE_SPEC}${name}';`,
      ]);
    }
  });

  it('no production module reaches a moved module around its old path', async () => {
    const { readFile } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const { repo, oldDir, coreDir } = await paths();
    const moved = new Set(
      (await moduleNames(coreDir)).filter((name) => !EARLIER_MODULES.has(name)),
    );
    const roots = [
      'apps/desktop-app/src',
      'apps/desktop-cli/src',
      'apps/core-daemon/src',
      'packages/desktop-shared/src',
      'packages/execution-engine/src',
    ].map((directory) => nodePath.join(repo, directory));
    const allowed = new Set(
      [...moved]
        .filter((name) => !DESKTOP_ORIGINS[name])
        .map((name) => nodePath.join(oldDir, `${name}.ts`)),
    );
    allowed.add(nodePath.join(oldDir, 'core-host-ports.ts'));
    // The daemon's installer, which installs the ports at startup and
    // releases them on stop (CAN-9199 S0a).
    allowed.add(nodePath.join(repo, 'apps/core-daemon/src/chat-host-ports.ts'));
    // CAN-9909: daemon subagent admission imports the delegation path
    // type-only. Its delegation reader imports core-runtime's delegation
    // storage directly and runs on the ports the daemon installs at startup
    // (./chat-host-ports), never desktop's host ports.
    allowed.add(
      nodePath.join(repo, 'apps/core-daemon/src/subagent-admission.ts'),
    );
    allowed.add(
      nodePath.join(repo, 'apps/core-daemon/src/subagent-delegations.ts'),
    );
    // CAN-9909 B5a: the daemon's delegation parents build a DelegationParent
    // over the daemon broker actor, on the ports the daemon installs at
    // startup (./chat-host-ports), never desktop's host ports.
    allowed.add(
      nodePath.join(repo, 'apps/core-daemon/src/daemon-parent-delegation.ts'),
    );
    const candidates = (await sourceFiles(roots)).filter(
      (file) => !allowed.has(file),
    );
    const offenders = (
      await mapConcurrently(candidates, async (file) => {
        const text = await readFile(file, 'utf8');
        const relative = nodePath
          .relative(repo, file)
          .split(nodePath.sep)
          .join('/');
        return [
          ...text.matchAll(
            /['"]@canopy\/core-runtime\/node\/chat\/delegation\/([\w-]+)['"]/g,
          ),
        ]
          .filter(
            (match) =>
              moved.has(match[1]) &&
              !DESKTOP_ORIGINS[match[1]]?.consumers.includes(relative),
          )
          .map((match) => `${relative}: ${match[1]}`);
      })
    ).flat();
    expect(offenders).toEqual([]);
  });

  it('retries a busy Windows rename on a setTimeout backoff and stops at the attempt bound', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    await jest.isolateModulesAsync(async (): Promise<void> => {
      const ports =
        await import('@canopy/core-runtime/node/chat/delegation/delegation-host-ports');
      const storage =
        await import('@canopy/core-runtime/node/chat/delegation/private-storage');
      ports.installDelegationHostPorts({
        operatingSystem: (): 'win32' => 'win32',
        toolsNamespace: 'brand-a',
      });
      const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
      let calls = 0;
      const settled = storage.renameWithRetry(
        'record.tmp',
        'record.json',
        undefined,
        () => {
          calls += 1;
          return calls < 3 ? Promise.reject(busy) : Promise.resolve();
        },
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(49);
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);
      await jest.advanceTimersByTimeAsync(100);
      await settled;
      expect(calls).toBe(3);

      let attempts = 0;
      const exhausted = expect(
        storage.renameWithRetry('record.tmp', 'record.json', undefined, () => {
          attempts += 1;
          return Promise.reject(busy);
        }),
      ).rejects.toBe(busy);
      await jest.advanceTimersByTimeAsync(50 * 45);
      await exhausted;
      expect(attempts).toBe(storage.WINDOWS_RENAME_ATTEMPTS);
    });
  });

  it("bounds a parent's delegation wait with its setTimeout and reports timedOut", async () => {
    const { AgentDelegationBroker } = await import('../broker');
    const { FileDelegationStorage } = await import('../storage');
    const parent = new FakeParent();
    const registry = new AgentRunnerRegistry();
    registry.register({
      apiVersion: 1,
      registrationId: 'third-local',
      adapter: new FakeRunner('local-sdk'),
    });
    parent.callers.set('native', {
      harnessId: parent.harnessId,
      projectId: 'p',
      worktreeId: 'w',
      chatId: 'c',
      sessionKey: 'p/w/c',
      turnId: 't',
      toolCallId: 'call',
      depth: 0,
      runtimeGeneration: 1,
    });
    const broker = new AgentDelegationBroker({
      registry,
      storage: new FileDelegationStorage(root),
      cwd: root,
      capacity: 2,
      resolveRoute: (): Promise<
        AgentDelegationResult<ReturnType<typeof routeFixture>>
      > =>
        Promise.resolve({
          ok: true,
          value: routeFixture({
            selectedModelId: 'local-model',
            supportedThinkingLevels: ['low'],
            capabilities: ['read'],
          }),
        }),
      authorize: (): Promise<{ ok: true; value: undefined }> =>
        Promise.resolve({ ok: true, value: undefined }),
    });
    try {
      await broker.initialize();
      const owner = parent.getParentContext('native');
      const spawned = await broker.spawn(owner, {
        modelId: 'local-model',
        description: 'Independent review',
        prompt: 'Read the error handling.',
        thinkingLevel: 'low',
      });
      if (!spawned.ok) throw new Error(spawned.error.message);
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      let result: unknown;
      const waited = broker
        .wait(owner, {
          delegationIds: [spawned.value.delegationId],
          timeoutMs: 1_000,
        })
        .then((value) => {
          result = value;
          return value;
        });
      await jest.advanceTimersByTimeAsync(999);
      expect(result).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      expect(await waited).toMatchObject({
        ok: true,
        value: { timedOut: true },
      });
    } finally {
      jest.useRealTimers();
      await broker.close();
    }
  });

  it('bounds a session-end admission with its setTimeout, aborts the work and reports unknown', async () => {
    const { AgentDelegationBroker } = await import('../broker');
    const { FileDelegationStorage } = await import('../storage');
    const parent = new FakeParent();
    const registry = new AgentRunnerRegistry();
    registry.register({
      apiVersion: 1,
      registrationId: 'third-local',
      adapter: new FakeRunner('local-sdk'),
    });
    parent.callers.set('native', {
      harnessId: parent.harnessId,
      projectId: 'p',
      worktreeId: 'w',
      chatId: 'c',
      sessionKey: 'p/w/c',
      turnId: 't',
      toolCallId: 'call',
      depth: 0,
      runtimeGeneration: 1,
    });
    const broker = new AgentDelegationBroker({
      registry,
      storage: new FileDelegationStorage(root),
      cwd: root,
      capacity: 2,
      resolveRoute: (): Promise<
        AgentDelegationResult<ReturnType<typeof routeFixture>>
      > =>
        Promise.resolve({
          ok: true,
          value: routeFixture({
            selectedModelId: 'local-model',
            supportedThinkingLevels: ['low'],
            capabilities: ['read'],
          }),
        }),
      authorize: (): Promise<{ ok: true; value: undefined }> =>
        Promise.resolve({ ok: true, value: undefined }),
    });
    try {
      await broker.initialize();
      const spawned = await broker.spawn(parent.getParentContext('native'), {
        modelId: 'local-model',
        description: 'Independent review',
        prompt: 'Read the error handling.',
        thinkingLevel: 'low',
      });
      if (!spawned.ok) throw new Error(spawned.error.message);
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      let applyStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        applyStarted = resolve;
      });
      let aborted = false;
      let outcome: string | undefined;
      const admission = broker
        .withSessionEndAdmission(
          spawned.value.delegationId,
          1,
          (signal) =>
            new Promise<void>((resolve) => {
              applyStarted();
              signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  resolve();
                },
                { once: true },
              );
            }),
        )
        .then((value) => {
          outcome = value;
          return value;
        });
      await started;
      await jest.advanceTimersByTimeAsync(2_999);
      expect(outcome).toBeUndefined();
      expect(aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(await admission).toBe('unknown');
      expect(aborted).toBe(true);
    } finally {
      jest.useRealTimers();
      await broker.close();
    }
  });
});

// CAN-10600 (G-4a-2): the daemon gateway index against main's, in this
// package because only desktop-shared imports both.
registerDaemonGatewayIndexEquivalenceSuite();
