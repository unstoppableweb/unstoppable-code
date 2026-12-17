import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { scanInterruptedWork } from '../lib/interrupted-work-scan-worker';
import { createWorkspaceStartupBarrier } from '../lib/workspace-startup';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from '../services/__tests__/helpers/queue-harness';

// A typed steer reaches input delivery through a lazy import; one test holds
// its eligibility checks open. Every other caller gets the real module.
let steerQueued: jest.Mock | undefined;
jest.mock('../services/chat-state-service', () => {
  let actual: Record<string | symbol, unknown> | undefined;
  return new Proxy(
    {},
    {
      get: (_target, key): unknown =>
        key === 'getChatStateService' && steerQueued
          ? (): unknown => ({ inputDelivery: { steerQueued } })
          : (actual ??= jest.requireActual('../services/chat-state-service'))[
              key
            ],
    },
  );
});

const target = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };

describe('local workspace startup admission', () => {
  it('holds every window and replays completion to a reloaded window', async () => {
    const barrier = createWorkspaceStartupBarrier();
    const mounted = jest.fn();
    const main = barrier.wait().then(mounted);
    const advisor = barrier.wait().then(mounted);
    await Promise.resolve();
    expect(mounted).not.toHaveBeenCalled();
    barrier.complete();
    await Promise.all([main, advisor]);
    expect(mounted).toHaveBeenCalledTimes(2);
    await expect(barrier.wait()).resolves.toBeUndefined();
  });

  it('never admits pending windows after shutdown cancellation', async () => {
    const barrier = createWorkspaceStartupBarrier();
    const settled = jest.fn();
    void barrier.wait().then(settled, settled);
    barrier.cancel();
    barrier.complete();
    barrier.refuse(new Error('late startup failure'));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
  });

  it('retains early startup failure for a later window', async () => {
    const barrier = createWorkspaceStartupBarrier();
    const error = new Error('startup failed');
    barrier.refuse(error);
    await Promise.resolve();
    await expect(barrier.wait()).rejects.toBe(error);
  });

  it('keeps window creation ahead of the W5 sequence without reopening during quit', async () => {
    const source = await readFile(join(__dirname, '..', 'index.ts'), 'utf8');
    const startup = source.slice(source.indexOf('void app.whenReady().then'));
    const window = startup.indexOf('createWindowWithState(preferences);');
    const handoff = startup.indexOf('await w5Handoff;');
    const handoffStart = startup.indexOf(
      'const w5Handoff = startW5FlipHandoff({ admission: w5Host });',
    );
    const queueHold = startup.indexOf(
      'getStartupChatQueue().holdDrainsForStartup();',
    );
    expect(window).toBeGreaterThan(-1);
    expect(handoffStart).toBeGreaterThan(-1);
    expect(handoffStart).toBeLessThan(window);
    expect(handoff).toBeGreaterThan(window);
    expect(queueHold).toBeGreaterThan(-1);
    expect(queueHold).toBeLessThan(window);
    const resume = startup.slice(
      startup.indexOf('await rendererOriginDecided;'),
      window,
    );
    expect(resume).toContain('if (appIsQuitting) return;');
    const stages = [
      'await w5Handoff;',
      'await getForeignActivityCarryoverService().initialize();',
      'await migrateAppManagedChatWorkspaces();',
      'await migrateAppAdvisorChatsToWorkEntries();',
      'await migrateStandaloneChatToCowork();',
      'await loadCoworkMigrationMapCache();',
      'await migrateCoworkChatsToWorkEntries();',
      'await migrateDefaultCoworkWorkspaceName();',
      'await recoverInterruptedWorkAtStartup();',
      'sweepInterruptedPipelinesAtStartup()',
      'releaseStartupDrainHold();',
      'startWorktreeBranchObserver({',
      'workspaceStartup.complete();',
      'startupRecoveryPromise = finishWorkspaceStartup();',
    ].map((stage) => startup.indexOf(stage));
    expect(stages.every((position) => position > window)).toBe(true);
    expect(stages).toEqual([...stages].sort((a, b) => a - b));
    const normalized = startup.replace(/\s+/g, ' ');
    expect(normalized).toContain(
      'getOrgProjectMaterialization() .sweepInterruptedSetups()',
    );
    expect(normalized).toContain(
      '(async (): Promise<void> => { await staleCodexCleanup; if (appIsQuitting) return; await recoverInterruptedWorkAtStartup(); })',
    );
  });
});

async function writeScope(
  root: string,
  queuedMessages: readonly Record<string, unknown>[],
): Promise<void> {
  await mkdir(join(root, 'ws-1', 'chat-storage-manifests'), {
    recursive: true,
  });
  await mkdir(join(root, 'ws-1', 'chat-storage-v2', 'wt-1'), {
    recursive: true,
  });
  await writeFile(
    join(root, 'ws-1', 'chat-storage-manifests', 'wt-1.json'),
    JSON.stringify({ version: 2, scopeId: 'wt-1' }),
  );
  await writeFile(
    join(root, 'ws-1', 'chat-storage-v2', 'wt-1', 'live-index.json'),
    JSON.stringify({
      version: 2,
      tabs: [],
      runtimeByChatId: {
        'chat-1': { status: 'idle', queuedMessageIds: [], queuedMessages },
      },
    }),
  );
}

function queuedRowIds(
  harness: ReturnType<typeof createQueueHarness>,
): string[] {
  return harness.service
    .getWorktreeSnapshots('ws-1', 'wt-1')
    .filter((event) => event.chatId === 'chat-1')
    .flatMap((event) => event.queue.map((message) => message.id));
}

describe('queued chats recover at startup (CAN-4112)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(os.tmpdir(), 'startup-queue-recovery-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('recovers an acknowledged send left admitting with no window', async () => {
    await writeScope(root, [
      {
        id: 'admission:m1',
        request: {},
        origin: 'desktop',
        enqueuedAtMs: 1,
        admitting: true,
      },
    ]);

    const scan = await scanInterruptedWork([root], join(root, 'none'));

    expect(scan.chatScopes).toEqual([
      { projectId: 'ws-1', worktreeId: 'wt-1' },
    ]);
  });

  it('keeps an idle chat with no queued work out of recovery', async () => {
    await writeScope(root, []);

    const scan = await scanInterruptedWork([root], join(root, 'none'));

    expect(scan.chatScopes).toEqual([]);
  });

  it('recovered queues wait for the core to accept', async () => {
    const harness = createQueueHarness();
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'm1'),
      'row-1',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();

    expect(harness.dispatches).toEqual([]);
    expect(queuedRowIds(harness)).toContain('row-1');

    harness.service.releaseStartupDrainHold();
    await harness.flush();

    expect(harness.dispatches).toHaveLength(1);
    expect(harness.dispatches[0]).toMatchObject({
      request: { userMessageId: 'm1' },
      fromQueue: true,
    });
  });

  it('edits and cancels apply while drains wait', async () => {
    const harness = createQueueHarness();
    harness.service.holdDrainsForStartup();
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'm1'),
      'row-1',
      'desktop',
      1,
    );
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'm2'),
      'row-2',
      'desktop',
      2,
    );
    harness.service.releaseInputOwnership(target);

    await expect(harness.service.cancel(target, 'row-1')).resolves.toBe(
      'applied',
    );

    harness.service.releaseStartupDrainHold();
    await harness.flush();

    expect(harness.dispatches).toHaveLength(1);
    expect(harness.dispatches[0]?.request.userMessageId).toBe('m2');
  });

  it('releases recovered queues only after the chat dispatch hooks are installed', async () => {
    // Electron main's startup cannot run under Jest; pin the order instead.
    // A recovered queued Auto send that drained before `registerAllIpcHandlers`
    // installed `setAutoModelRoutingDispatcher` ran on its stored model.
    const source = await readFile(join(__dirname, '..', 'index.ts'), 'utf8');
    const runtimeInstalled = source.indexOf(
      'setDesktopCanopyRuntime(desktopCanopyRuntime);',
    );
    const handlersRegistered = source.indexOf(
      'closeChatStatePush = registerAllIpcHandlers(',
    );
    const released = source.indexOf('.releaseStartupDrainHold();');

    expect(runtimeInstalled).toBeGreaterThan(-1);
    expect(handlersRegistered).toBeGreaterThan(runtimeInstalled);
    expect(released).toBeGreaterThan(handlersRegistered);
    expect(source.indexOf('.releaseStartupDrainHold();', released + 1)).toBe(
      -1,
    );
  });
});

const CUSTOM_BOT = `${BOT_PROJECT_ID_PREFIX}01hzzzzzzzzzzzzzzzzzzzzzzz`;

describe('steer by default for typed Cowork sends (CAN-8967)', () => {
  const cowork = {
    projectId: STANDALONE_CHAT_PROJECT_ID,
    worktreeId: 'wt-1',
    chatId: 'chat-1',
  };
  const typed = (
    id: string,
    patch: Partial<ChatSendMessageRequest> = {},
  ): ChatSendMessageRequest => ({
    ...queuedRequest(cowork, id),
    sendWhileRunning: 'steer',
    steerTurnId: 'turn-1',
    ...patch,
  });
  const rowsOf = (
    harness: QueueHarness,
    projectId: string,
  ): (string | undefined)[][] =>
    harness.service
      .getWorktreeSnapshots(projectId, 'wt-1')
      .flatMap((event) => event.queue)
      .map((row) => [row.supersedesUserMessageId, row.waitingReason]);

  // R1: each admission condition false leaves the row queued, with its
  // reason when the flag is on; all true makes exactly one steer() call.
  // CAN-7356: a send that changes settings, or one made after the session's
  // settings changed, waits for the next turn with `settings_change`.
  it.each<{
    name: string;
    flag?: boolean;
    request?: ChatSendMessageRequest;
    queuedFirst?: boolean;
    sessionBlocked?: boolean;
    unknownSnapshot?: boolean;
    expected: unknown[][];
    steers: number;
  }>([
    {
      name: 'all conditions hold',
      expected: [['typed', 'steer_unavailable']],
      steers: 1,
    },
    {
      name: 'the flag is off',
      flag: false,
      expected: [['typed', undefined]],
      steers: 0,
    },
    {
      name: 'the send does not ask to steer',
      request: typed('typed', { sendWhileRunning: 'queue' }),
      expected: [['typed', undefined]],
      steers: 0,
    },
    {
      name: 'an automation sent it',
      request: typed('typed', { initiationSource: 'automation' }),
      expected: [['typed', undefined]],
      steers: 0,
    },
    {
      name: 'it names another turn',
      request: typed('typed', { steerTurnId: 'turn-0' }),
      expected: [['typed', 'steer_unavailable']],
      steers: 0,
    },
    {
      name: 'another row is queued',
      queuedFirst: true,
      expected: [
        ['earlier', undefined],
        ['typed', 'steer_unavailable'],
      ],
      steers: 0,
    },
    {
      name: 'the send turns tools off',
      request: typed('typed', { deferredToolsAllowed: false }),
      expected: [['typed', 'settings_change']],
      steers: 0,
    },
    {
      name: 'the session changed settings',
      sessionBlocked: true,
      expected: [['typed', 'settings_change']],
      steers: 0,
    },
    {
      // An unknown snapshot proves no change, so it stays steer_unavailable.
      name: "the turn's settings are unknown",
      unknownSnapshot: true,
      expected: [['typed', 'steer_unavailable']],
      steers: 0,
    },
    {
      name: 'the session changed settings and the flag is off',
      flag: false,
      sessionBlocked: true,
      expected: [['typed', undefined]],
      steers: 0,
    },
  ])('R1 admission: $name', async (row) => {
    const harness = createQueueHarness({
      typedSteeringEnabled: () => row.flag ?? true,
      readSteerBlockedReason: () =>
        row.sessionBlocked ? 'settings_change' : undefined,
    });
    const steer = jest
      .spyOn(harness.service, 'steer')
      .mockResolvedValue('applied');
    await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
    await harness.flush();
    if (row.unknownSnapshot)
      harness.service.notePluginSelectionsSent(
        cowork,
        'turn-1',
        null,
        undefined,
      );
    if (row.queuedFirst)
      await harness.service.submit(queuedRequest(cowork, 'earlier'), 'desktop');
    await harness.service.submit(row.request ?? typed('typed'), 'desktop');
    await harness.flush();
    expect(steer).toHaveBeenCalledTimes(row.steers);
    if (row.steers)
      expect(steer.mock.calls[0]?.[5]?.steerTurnId).toBe('turn-1');
    // The mocked steer leaves the row; a real one takes it at the claim.
    expect(rowsOf(harness, STANDALONE_CHAT_PROJECT_ID)).toEqual(row.expected);
  });

  it('R1 reason: a settings change after the send shows on the queued row', async () => {
    let blocked = false;
    const composer: string[] = [];
    const harness = createQueueHarness({
      typedSteeringEnabled: () => true,
      readSteerBlockedReason: () => (blocked ? 'settings_change' : undefined),
      publishSteerBlockedReason: (shown) => {
        composer.push(shown.chatId);
      },
    });
    jest.spyOn(harness.service, 'steer').mockResolvedValue('applied');
    await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
    await harness.flush();
    await harness.service.submit(typed('typed'), 'desktop');
    await harness.flush();
    expect(rowsOf(harness, STANDALONE_CHAT_PROJECT_ID)).toEqual([
      ['typed', 'steer_unavailable'],
    ]);
    const published = harness.broadcasts.length;
    blocked = true;
    const session = `${cowork.projectId}/${cowork.worktreeId}/${cowork.chatId}`;
    // The re-read runs as one job on the queue's this.dependencies.schedule
    // per burst of notifications; flush() runs it.
    harness.service.notifySteeringEligibility(session);
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(harness.broadcasts.length).toBeGreaterThan(published);
    expect(
      harness.broadcasts.at(-1)?.queue.map((row) => row.waitingReason),
    ).toEqual(['settings_change']);
    // The composer hears each change once, and nothing when nothing changed.
    expect(composer).toEqual([cowork.chatId]);
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([cowork.chatId]);
  });

  it('R1 reason: the composer gets a reason the runtime has not acknowledged', async () => {
    let labs = false;
    let failures = 1;
    let reason: 'settings_change' | undefined = 'settings_change';
    const composer: string[] = [];
    const harness = createQueueHarness({
      typedSteeringEnabled: () => labs,
      readSteerBlockedReason: () => reason,
      publishSteerBlockedReason: (shown) => {
        composer.push(shown.chatId);
        if (failures-- > 0) throw new Error('runtime write failed');
      },
    });
    await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
    await harness.flush();
    const session = `${cowork.projectId}/${cowork.worktreeId}/${cowork.chatId}`;
    // Labs off: nothing new reaches the runtime.
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([]);
    // Labs on mid-reply: the next notification publishes. The write fails,
    // so the one after it writes again.
    labs = true;
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([cowork.chatId]);
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([cowork.chatId, cowork.chatId]);
    // Acknowledged: no write until the reason changes.
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([cowork.chatId, cowork.chatId]);
    // Labs off, then a turn boundary replaces the runtime's capabilities
    // without the queue. Back on, the same reason is written again.
    labs = false;
    reason = undefined;
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    labs = true;
    reason = 'settings_change';
    harness.service.notifySteeringEligibility(session);
    await harness.flush();
    expect(composer).toEqual([cowork.chatId, cowork.chatId, cowork.chatId]);
  });

  // CAN-10287: a worktree chat of a registered Code project asks to steer
  // like a Cowork chat; a project the sidebar never registered stays queued.
  it.each<{
    name: string;
    type?: 'single-repo' | 'multi-repo';
    expected: unknown[][];
    steers: number;
  }>([
    {
      name: 'a single-repo worktree chat asks to steer',
      type: 'single-repo',
      expected: [['typed', 'steer_unavailable']],
      steers: 1,
    },
    {
      name: 'a multi-repo worktree chat asks to steer',
      type: 'multi-repo',
      expected: [['typed', 'steer_unavailable']],
      steers: 1,
    },
    {
      name: 'an unregistered project stays queued',
      expected: [['typed', undefined]],
      steers: 0,
    },
  ])('R1 admission: $name', async (row) => {
    registerWorkspaceTypes(
      new Map(row.type ? [[target.projectId, row.type]] : []),
    );
    try {
      const harness = createQueueHarness({ typedSteeringEnabled: () => true });
      const steer = jest
        .spyOn(harness.service, 'steer')
        .mockResolvedValue('applied');
      await harness.service.submit(queuedRequest(target, 'turn-1'), 'desktop');
      await harness.flush();
      await harness.service.submit({ ...typed('typed'), ...target }, 'desktop');
      await harness.flush();
      expect(steer).toHaveBeenCalledTimes(row.steers);
      if (row.steers)
        expect(steer.mock.calls[0]?.[5]?.steerTurnId).toBe('turn-1');
      expect(rowsOf(harness, target.projectId)).toEqual(row.expected);
    } finally {
      registerWorkspaceTypes(new Map());
    }
  });

  // CAN-8542, CAN-10288: every Bot's chats take the typed path; another
  // Bot's message to a Bot chat stays queued.
  it.each<{
    name: string;
    projectId: string;
    sent?: Partial<ChatSendMessageRequest>;
    expected: unknown[];
    steers: number;
  }>([
    {
      name: "an Orchestrator chat's typed send asks to steer",
      projectId: APP_ADVISOR_PROJECT_ID,
      expected: [['typed', 'steer_unavailable']],
      steers: 1,
    },
    {
      name: "a custom Bot chat's typed send asks to steer",
      projectId: CUSTOM_BOT,
      expected: [['typed', 'steer_unavailable']],
      steers: 1,
    },
    {
      name: "another Bot's message to a custom Bot chat stays queued",
      projectId: CUSTOM_BOT,
      sent: {
        agentSent: {
          kind: 'external_agent',
          connectionId: '123e4567-e89b-42d3-a456-426614174000',
          clientName: 'Another Bot',
          verified: true,
          userId: '123e4567-e89b-42d3-a456-426614174001',
        },
      },
      expected: [['typed', undefined]],
      steers: 0,
    },
  ])('R1 admission: $name', async ({ projectId, sent, expected, steers }) => {
    const harness = createQueueHarness({ typedSteeringEnabled: () => true });
    const steer = jest
      .spyOn(harness.service, 'steer')
      .mockResolvedValue('applied');
    const bot = { ...cowork, projectId };
    await harness.service.submit(queuedRequest(bot, 'turn-1'), 'desktop');
    await harness.flush();
    await harness.service.submit(
      { ...typed('typed'), ...bot, ...sent },
      'desktop',
    );
    await harness.flush();
    expect(steer).toHaveBeenCalledTimes(steers);
    expect(rowsOf(harness, projectId)).toEqual(expected);
  });

  // CAN-10289: a send from another computer or the web, held to its pairing
  // check, takes the same admission as one typed here: it steers once while
  // the check holds, and stays queued when it names another turn.
  it.each([
    { name: 'it names the running turn', turn: 'turn-1', steers: 1 },
    { name: 'it names another turn', turn: 'turn-0', steers: 0 },
  ])(
    'R1 admission: a paired send steers as a local one: $name',
    async (row) => {
      const harness = createQueueHarness({ typedSteeringEnabled: () => true });
      const steer = jest
        .spyOn(harness.service, 'steer')
        .mockResolvedValue('applied');
      await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
      await harness.flush();
      await harness.service.submit(
        typed('typed', { remoteInput: true, steerTurnId: row.turn }),
        'desktop',
        undefined,
        { canCommit: () => true },
      );
      await harness.flush();
      expect(steer).toHaveBeenCalledTimes(row.steers);
      expect(rowsOf(harness, STANDALONE_CHAT_PROJECT_ID)).toEqual([
        ['typed', 'steer_unavailable'],
      ]);
    },
  );

  // R4: the typed row stays in every queue save until the claim that creates
  // its delivery attempt takes it out. A send saved during the steer's checks
  // keeps it; a restart then recovers it. After the claim, saves omit it, so a
  // restart does not send it a second time.
  it('R4 durability: a restart before the claim recovers the typed row, and one after it does not repeat it', async () => {
    const harness = createQueueHarness({ typedSteeringEnabled: () => true });
    let releaseChecks: () => void = () => undefined;
    const checks = new Promise<void>((resolve) => {
      releaseChecks = resolve;
    });
    let claim: () => void = () => undefined;
    steerQueued = jest.fn(
      async (
        _request: ChatSendMessageRequest,
        _queuedIds: () => string[],
        _receipt: unknown,
        claimed: () => void,
      ) => {
        claim = claimed;
        await checks;
        return true;
      },
    );
    const recovered = (
      write: (typeof harness.persisted)[number] | undefined,
    ): string[] => {
      const restarted = createQueueHarness();
      for (const row of write?.queuedMessages ?? [])
        if (write?.queuedMessageIds.includes(row.id))
          restarted.service.hydratePersistedInput(
            row.request,
            row.id,
            row.origin,
            row.enqueuedAtMs,
          );
      return restarted.service
        .getWorktreeSnapshots(STANDALONE_CHAT_PROJECT_ID, 'wt-1')
        .flatMap((event) => event.queue)
        .map((row) => row.supersedesUserMessageId ?? '');
    };
    try {
      await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
      await harness.flush();
      await harness.service.submit(typed('typed'), 'desktop');
      await harness.flush();
      expect(steerQueued).toHaveBeenCalledTimes(1);
      // A second send is saved while the typed steer's checks run.
      await harness.service.submit(queuedRequest(cowork, 'second'), 'desktop');
      await harness.flush();
      expect(recovered(harness.persisted.at(-1))).toEqual(['typed', 'second']);
      // The claim's own write removes the row; later saves leave it out.
      claim();
      await harness.flush();
      await harness.service.submit(queuedRequest(cowork, 'third'), 'desktop');
      await harness.flush();
      expect(recovered(harness.persisted.at(-1))).toEqual(['second', 'third']);
    } finally {
      releaseChecks();
      await harness.flush();
      steerQueued = undefined;
      harness.service.resetForTests();
    }
  });

  // R3: a refused typed steer returns to the head, ahead of a row queued
  // after its claim, from its persisted intent alone, so also after a
  // restart between the cancel and the restore.
  it.each([
    ['in the same run', false],
    ['after a restart', true],
  ])(
    'R3 restore: a refused typed steer returns to the head %s',
    async (_n, restart) => {
      let harness = createQueueHarness();
      await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
      await harness.flush();
      await harness.service.submit(queuedRequest(cowork, 'later'), 'desktop');
      await harness.flush();
      if (restart) {
        harness.service.resetForTests();
        harness = createQueueHarness();
        harness.service.hydratePersistedInput(
          queuedRequest(cowork, 'later'),
          'entry-later',
          'desktop',
          1,
        );
      }
      await harness.service.restoreWithdrawnInput(
        typed('typed'),
        'typed',
        undefined,
        0,
        'desktop',
        undefined,
        { waitForQueue: true, intent: 'steer-restore:typed:attempt-1' },
      );
      await harness.flush();
      // The restore's own write, before any drain sends the head.
      const restoreIds = (rowId: string): readonly string[] | undefined =>
        harness.persisted.find(
          (write) =>
            write.mutation?.type === 'restore-input' &&
            write.mutation.rowId === rowId,
        )?.queuedMessageIds;
      expect(restoreIds('typed')).toEqual(['typed', expect.any(String)]);
      // A manual Steer's restore keeps its old place at the end.
      await harness.service.restoreWithdrawnInput(
        queuedRequest(cowork, 'manual'),
        'manual',
        undefined,
        0,
        'desktop',
        undefined,
        { waitForQueue: true, intent: 'steer-restore:attempt-2' },
      );
      await harness.flush();
      expect(restoreIds('manual')?.at(-1)).toBe('manual');
    },
  );

  // R5 (CAN-9857): a refused typed steer's row says why, by the refusal's
  // fixed code, only while the turn that refused it runs and nothing else
  // explains the wait. It is never saved, and an edit clears it.
  it('R5 reason: a refused typed steer says why while the turn that refused it runs', async () => {
    let blocked = false;
    const harness = createQueueHarness({
      typedSteeringEnabled: () => true,
      readSteerBlockedReason: () => (blocked ? 'settings_change' : undefined),
    });
    await harness.service.submit(queuedRequest(cowork, 'turn-1'), 'desktop');
    await harness.flush();
    const restore = (
      id: string,
      steerRefusal?: 'not-steerable',
      patch: Partial<ChatSendMessageRequest> = {},
    ): Promise<void> =>
      harness.service.restoreWithdrawnInput(
        typed(id, patch),
        id,
        undefined,
        0,
        'desktop',
        undefined,
        {
          waitForQueue: true,
          intent: `steer-restore:typed:attempt-${id}`,
          ...(steerRefusal ? { steerRefusal } : {}),
        },
      );
    const shown = (): unknown[][] =>
      harness.service
        .getWorktreeSnapshots(STANDALONE_CHAT_PROJECT_ID, 'wt-1')
        .flatMap((event) => event.queue)
        .map((row) => [
          row.supersedesUserMessageId,
          row.waitingReason,
          row.steerRefusal,
        ]);
    await restore('refused', 'not-steerable');
    // A restore with no proven refusal, and one for a turn that no longer
    // runs, keep the generic reason.
    await restore('unproven');
    await restore('stale', 'not-steerable', { steerTurnId: 'turn-0' });
    await harness.flush();
    expect(shown()).toEqual([
      ['stale', 'steer_unavailable', undefined],
      ['unproven', 'steer_unavailable', undefined],
      ['refused', 'steer_unavailable', 'not-steerable'],
    ]);
    // Runtime only: no queue save carries it.
    expect(JSON.stringify(harness.persisted)).not.toContain('not-steerable');
    // A settings change explains the wait instead.
    blocked = true;
    harness.service.notifySteeringEligibility(
      `${cowork.projectId}/${cowork.worktreeId}/${cowork.chatId}`,
    );
    await harness.flush();
    expect(shown().at(-1)).toEqual(['refused', 'settings_change', undefined]);
    blocked = false;
    harness.service.notifySteeringEligibility(
      `${cowork.projectId}/${cowork.worktreeId}/${cowork.chatId}`,
    );
    await harness.flush();
    expect(shown().at(-1)).toEqual([
      'refused',
      'steer_unavailable',
      'not-steerable',
    ]);
    // The edited message is a new request: its reason goes.
    const row = harness.service
      .getWorktreeSnapshots(STANDALONE_CHAT_PROJECT_ID, 'wt-1')
      .flatMap((event) => event.queue)
      .find((candidate) => candidate.supersedesUserMessageId === 'refused');
    await expect(
      harness.service.edit({ ...cowork, entryId: row?.id ?? '', text: 'new' }),
    ).resolves.toBe('applied');
    await harness.flush();
    expect(shown().at(-1)).toEqual(['refused', 'steer_unavailable', undefined]);
    harness.service.resetForTests();
  });
});

/*
 * CAN-9948: a Bot's main chat dispatched a watcher prompt one second before
 * its idle provider session ended. The session took the prompt and exited
 * without starting it, so no start or terminal ever came, and the accepted
 * dispatch held the turn gate for hours while the queue grew. The gate is
 * released only once no provider session could still start that prompt.
 */
describe('a turn gate whose accepted prompt died with its session (CAN-9948)', () => {
  let clock = 1_000;
  let sessionLive = true;
  let settled: (string | undefined)[] = [];
  let harness: QueueHarness;
  let unbindOwnership: () => void = () => undefined;
  /** The message ids of the D owners bound turn ownership holds. */
  let dispatchOwnerIds: () => (string | undefined)[] = () => [];
  /** Another turn, such as a wake, starts in the provider. */
  let startProviderTurn: () => void = () => undefined;
  /** The provider runs a prompt's whole turn, and the chat saves it. */
  let runTurnToItsEnd: (messageId: string) => void = () => undefined;
  /** Ownership forgets this chat, and the next `failures` reads of it fail. */
  let forgetOwnership: (failures: number) => void = () => undefined;
  let declines: unknown[] = [];
  let steered: string[] = [];
  /** Prompts whose turn the saved chat does not show as open. */
  let closedTurns = new Set<string>();

  beforeEach(async () => {
    clock = 1_000;
    sessionLive = true;
    settled = [];
    declines = [];
    steered = [];
    closedTurns = new Set();
    const { getChatTurnOwnership } =
      await import('../services/chat-turn-ownership');
    const { initialChatTurnState, serializeChatTurnState } =
      await import('@canopy/agent-transcript/turn');
    // Bound turn ownership, as in the app: the dispatch holds a D owner.
    const idle = serializeChatTurnState(initialChatTurnState());
    const ownership = getChatTurnOwnership();
    let turnState = idle;
    let failingReads = 0;
    unbindOwnership = ownership.bind(
      {
        getTurnState: () => turnState,
        onTurnStateChange: (listener) => {
          startProviderTurn = (): void => {
            turnState = {
              ...idle,
              phase: 'foreground',
              current: {
                id: 'wake-turn',
                origin: 'autonomous',
                startedAtMs: clock,
                pauses: [],
              },
            };
            listener({
              scope: target,
              state: turnState,
              effects: [],
              generation: 1,
              cause: 'lifecycle',
            });
          };
          forgetOwnership = (failures): void => {
            failingReads = failures;
            listener({
              scope: target,
              state: idle,
              effects: [],
              generation: 0,
              cause: 'reset',
            });
          };
          return (): void => undefined;
        },
        onTurnStateCommitted: (listener) => {
          runTurnToItsEnd = (messageId): void => {
            turnState = {
              ...idle,
              lastEnded: {
                id: `turn-${messageId}`,
                origin: 'user',
                userMessageId: messageId,
                startedAtMs: clock,
                endedAtMs: clock,
                durationMs: 0,
                outcome: 'completed',
                pauses: [],
              },
              endedTurnIds: [`turn-${messageId}`],
            };
            listener({
              scope: target,
              state: turnState,
              generation: 1,
              lifecycle: (['start', 'end'] as const).map((transition) => ({
                turnId: `turn-${messageId}`,
                generation: 1,
                transition,
                inputIds: [messageId],
              })),
            });
          };
          return (): void => undefined;
        },
      },
      () => {
        if (failingReads === 0) return Promise.resolve(idle);
        failingReads -= 1;
        return Promise.reject(new Error('state read failed'));
      },
    );
    await ownership.hydrate(target);
    ownership.markBackgroundFresh(target);
    dispatchOwnerIds = (): (string | undefined)[] =>
      ownership
        .getSnapshot(target)
        .dispatchOwners.map((owner) => owner.userMessageId);
    harness = createQueueHarness({
      ownership,
      now: () => clock,
      hasLiveProviderSession: () => sessionLive,
      isCanonicalTurnOpen: (_target, turnUserMessageId) =>
        Promise.resolve(!closedTurns.has(turnUserMessageId)),
      getActiveProviderPluginSelections: () => ({
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      }),
      settleCancelledTurn: (_target, turnUserMessageId) => {
        settled.push(turnUserMessageId);
        return Promise.resolve();
      },
      recordSessionDiagnostic: (record) => {
        if (record['kind'] === 'chat_queue_drain_declined')
          declines.push(record['queueDrainGuard']);
      },
      steerQueuedGenerated: (request) => {
        steered.push(request.userMessageId);
        return Promise.resolve({ status: 'fallback' });
      },
    });
  });

  afterEach(async () => {
    harness.service.resetForTests();
    unbindOwnership();
    const { getChatTurnOwnership } =
      await import('../services/chat-turn-ownership');
    getChatTurnOwnership().resetScopesForTests();
  });

  const dispatched = (): string[] =>
    harness.dispatches.map(({ request }) => request.userMessageId);

  /** The watcher prompt is accepted, and a later message queues behind it. */
  async function acceptThenQueue(): Promise<void> {
    await harness.service.submit(queuedRequest(target, 'watcher-1'), 'desktop');
    await harness.flush();
    expect(dispatched()).toEqual(['watcher-1']);
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    await harness.flush();
    expect(dispatched()).toEqual(['watcher-1']);
    expect(queuedRowIds(harness)).toHaveLength(1);
  }

  it('releases the gate once the session that took the prompt is gone, settles that turn and drains the queue', async () => {
    await acceptThenQueue();

    // The provider session ends without starting the accepted prompt.
    sessionLive = false;
    clock += 6_000;
    await harness.flush();

    expect(settled).toEqual(['watcher-1']);
    expect(dispatched()).toEqual(['watcher-1', 'person-1']);
    expect(queuedRowIds(harness)).toEqual([]);
    // The dead prompt's D is retired; only the running message's remains.
    expect(dispatchOwnerIds()).toEqual(['person-1']);
  });

  it('keeps the gate while another D is held, even with the session gone, and releases it once that D ends', async () => {
    await acceptThenQueue();
    // A continuation its holder admits later; nothing handed it to a session.
    harness.service.holdDirectDispatch(target, 'reload-continuation');

    sessionLive = false;
    clock += 6_000;
    await harness.flush();
    expect(settled).toEqual([]);
    expect(dispatched()).toEqual(['watcher-1']);

    harness.service.releaseDirectDispatchHold(target, 'reload-continuation');
    clock += 6_000;
    await harness.flush();
    expect(settled).toEqual(['watcher-1']);
    expect(dispatched()).toEqual(['watcher-1', 'person-1']);
  });

  it('keeps the gate while a provider session could still run the prompt, however long it takes', async () => {
    await acceptThenQueue();

    for (let tick = 0; tick < 20; tick += 1) {
      clock += 60_000;
      await harness.flush();
    }

    expect(settled).toEqual([]);
    expect(dispatched()).toEqual(['watcher-1']);
    expect(queuedRowIds(harness)).toHaveLength(1);
  });

  /*
   * CAN-9955: Send now on that chat released the gate but left the dead
   * prompt's D, so nothing could ever retire it. Every later drain took the
   * row out, found the chat owned, and put it back, for hours.
   */
  it('Send now retires a prompt whose session ended and sends the row', async () => {
    await acceptThenQueue();
    sessionLive = false;
    const [rowId = ''] = queuedRowIds(harness);

    await expect(harness.service.force(target, rowId)).resolves.toBe('applied');

    expect(settled).toEqual(['watcher-1']);
    expect(dispatched()).toEqual(['watcher-1', 'person-1']);
    expect(dispatchOwnerIds()).toEqual(['person-1']);
  });

  it('Send now leaves a prompt its session may still start alone, and the queue recovers once that session ends', async () => {
    await acceptThenQueue();
    const [rowId = ''] = queuedRowIds(harness);

    await expect(harness.service.force(target, rowId)).resolves.toBe('busy');
    await harness.flush();
    expect(settled).toEqual([]);
    expect(dispatched()).toEqual(['watcher-1']);
    expect(queuedRowIds(harness)).toEqual([rowId]);

    sessionLive = false;
    clock += 6_000;
    await harness.flush();
    expect(settled).toEqual(['watcher-1']);
    expect(dispatched()).toEqual(['watcher-1', 'person-1']);
    expect(dispatchOwnerIds()).toEqual(['person-1']);
  });

  it('Send now stops no other turn while the accepted prompt may still start', async () => {
    await acceptThenQueue();
    const [rowId = ''] = queuedRowIds(harness);
    startProviderTurn();

    await expect(harness.service.force(target, rowId)).resolves.toBe('busy');
    expect(harness.cancels).toEqual([]);
    expect(dispatchOwnerIds()).toEqual(['watcher-1']);
  });

  it('a queue blocked only by another D saves nothing, says why once, and sends its row once that D ends', async () => {
    harness.service.holdDirectDispatch(target, 'reload-continuation');
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    await harness.flush();
    const saves = harness.persisted.length;

    for (let wake = 0; wake < 5; wake += 1) {
      harness.service.reconcileSessionActivity();
      await harness.flush();
    }
    expect(dispatched()).toEqual([]);
    expect(harness.persisted).toHaveLength(saves);
    expect(declines).toEqual(['turn-ownership']);

    harness.service.releaseDirectDispatchHold(target, 'reload-continuation');
    await harness.flush();
    expect(dispatched()).toEqual(['person-1']);
  });

  it('sends a queued row once after reads of unknown ownership fail', async () => {
    forgetOwnership(6);
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    await harness.flush();

    expect(declines).toContain('turn-ownership');
    expect(dispatched()).toEqual(['person-1']);
    expect(queuedRowIds(harness)).toEqual([]);
  });

  it('a rolled-back deletion keeps an accepted prompt that may still start, and the queue recovers once it cannot', async () => {
    await acceptThenQueue();
    harness.service
      .beginWorktreeDeletion(target.projectId, target.worktreeId)
      .rollback({ sessionsDestroyed: true });
    await harness.flush();
    expect(dispatched()).toEqual(['watcher-1']);
    expect(dispatchOwnerIds()).toEqual(['watcher-1']);

    sessionLive = false;
    clock += 6_000;
    await harness.flush();
    expect(dispatched()).toEqual(['watcher-1', 'person-1']);
    expect(dispatchOwnerIds()).toEqual(['person-1']);
  });

  it('offers a queued watcher event to a turn only once the provider runs one', async () => {
    await acceptThenQueue();
    await harness.service.submit(
      {
        ...queuedRequest(target, 'watcher-2'),
        watcherFired: { kind: 'Workflow completion' },
      },
      'desktop',
    );
    for (let wake = 0; wake < 5; wake += 1) {
      harness.service.refreshTurnPhases();
      await harness.flush();
    }
    expect(steered).toEqual([]);

    startProviderTurn();
    await harness.flush();
    expect(steered).toEqual(['watcher-2']);
  });

  // CAN-10217: a Bot trigger event is its own turn: it never steers into the
  // reply that is running and two of them never merge into one row.
  it('never steers or merges a Bot trigger event, so each one runs as its own turn', async () => {
    await harness.service.submit(queuedRequest(target, 'watcher-1'), 'desktop');
    await harness.flush();
    for (const id of ['trigger-1', 'trigger-2'])
      await harness.service.submit(
        {
          ...queuedRequest(target, id),
          watcherFired: { kind: 'bot-trigger:v1:linear:live' },
        },
        'desktop',
      );
    startProviderTurn();
    for (let wake = 0; wake < 3; wake += 1) {
      harness.service.refreshTurnPhases();
      await harness.flush();
    }
    expect(steered).toEqual([]);
    expect(queuedRowIds(harness)).toHaveLength(2);

    // The running turn ends: the first event runs alone, the second waits.
    runTurnToItsEnd('watcher-1');
    sessionLive = false;
    clock += 6_000;
    await harness.flush();
    expect(dispatched()).toEqual(['watcher-1', 'trigger-1']);
    expect(harness.dispatches[1]?.request.watcherFired).toEqual({
      kind: 'bot-trigger:v1:linear:live',
    });
    expect(queuedRowIds(harness)).toHaveLength(1);
  });

  /*
   * CAN-9965: a prompt started without the queue (a hook, a rebase, Resume, the
   * continuation after a tools reload) that died with its session kept its D
   * forever, so the chat never sent again until a Stop or a restart. Such a
   * prompt shows no open turn before its first provider event.
   */
  async function startDirect(messageId: string): Promise<void> {
    closedTurns.add(messageId);
    await harness.service.runDirectDispatch(target, messageId, () =>
      Promise.resolve(true),
    );
  }

  async function endSession(): Promise<void> {
    sessionLive = false;
    clock += 6_000;
    await harness.flush();
  }

  it('frees a chat whose directly started prompt died with its session', async () => {
    await startDirect('hook-1');
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    await harness.flush();
    expect(dispatched()).toEqual([]);

    await endSession();

    expect(settled).toEqual(['hook-1']);
    expect(dispatched()).toEqual(['person-1']);
    expect(dispatchOwnerIds()).toEqual(['person-1']);
  });

  it('frees a chat whose resumed prompt died with its session, but only once the prompt was handed to it', async () => {
    closedTurns.add('stopped-1');
    const admission = await harness.service.admitDirectDispatch(
      target,
      'stopped-1',
    );
    harness.service.confirmTurnRevived(target, 'stopped-1');
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    // Its dispatcher is still preparing a session.
    await endSession();
    expect(settled).toEqual([]);
    expect(dispatched()).toEqual([]);

    admission?.handedOff();
    clock += 6_000;
    await harness.flush();
    expect(settled).toEqual(['stopped-1']);
    expect(dispatched()).toEqual(['person-1']);
  });

  it('keeps a directly started prompt its session may still start, whatever is sent', async () => {
    await harness.service.runDirectDispatch(target, 'hook-1', () =>
      Promise.resolve(true),
    );
    // A Codex send recovers a turn whose end was lost, never this prompt.
    await harness.service.submit(
      { ...queuedRequest(target, 'person-1'), executionHarness: 'codex' },
      'desktop',
    );
    for (let tick = 0; tick < 20; tick += 1) {
      clock += 60_000;
      await harness.flush();
    }
    const [rowId = ''] = queuedRowIds(harness);
    await expect(harness.service.force(target, rowId)).resolves.toBe('busy');

    expect(settled).toEqual([]);
    expect(dispatched()).toEqual([]);
    expect(dispatchOwnerIds()).toEqual(['hook-1']);
  });

  it('frees the chat after a revival of the directly started prompt was rolled back', async () => {
    await startDirect('hook-1');
    const revival = harness.service.acceptTurnRevival(target, 'hook-1');
    if (!revival.accepted) throw new Error('The revival was refused.');
    harness.service.rollbackTurnRevival(target, revival.lease);
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');

    await endSession();
    expect(settled).toEqual(['hook-1']);
    expect(dispatched()).toEqual(['person-1']);
  });

  it('leaves nothing behind when a directly started turn ends before its dispatcher returns', async () => {
    await harness.service.runDirectDispatch(target, 'hook-1', () => {
      harness.service.onTurnTerminal(target, 'complete', 'hook-1');
      return Promise.resolve(true);
    });
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    await harness.flush();

    expect(settled).toEqual([]);
    expect(dispatched()).toEqual(['person-1']);
  });

  it('frees the chat when a directly started turn ended but its terminal was lost, with the session still live', async () => {
    await startDirect('hook-1');
    await harness.service.submit(queuedRequest(target, 'person-1'), 'desktop');
    runTurnToItsEnd('hook-1');
    expect(dispatchOwnerIds()).toEqual([]);

    clock += 6_000;
    await harness.flush();
    expect(settled).toEqual([]);
    expect(dispatched()).toEqual(['person-1']);
  });

  it('offers a queued watcher event to a running directly started turn', async () => {
    await startDirect('hook-1');
    await harness.service.submit(
      {
        ...queuedRequest(target, 'watcher-2'),
        watcherFired: { kind: 'Workflow completion' },
      },
      'desktop',
    );
    startProviderTurn();
    await harness.flush();
    expect(steered).toEqual(['watcher-2']);
  });
});
