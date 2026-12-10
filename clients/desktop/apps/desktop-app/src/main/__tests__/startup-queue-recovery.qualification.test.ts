import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { scanInterruptedWork } from '../lib/interrupted-work-scan-worker';
import { createWorkspaceStartupBarrier } from '../lib/workspace-startup';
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

  it('R1 admission: a Worktree chat stays queued', async () => {
    const harness = createQueueHarness({ typedSteeringEnabled: () => true });
    const steer = jest.spyOn(harness.service, 'steer');
    await harness.service.submit(queuedRequest(target, 'turn-1'), 'desktop');
    await harness.flush();
    await harness.service.submit({ ...typed('typed'), ...target }, 'desktop');
    await harness.flush();
    expect(steer).not.toHaveBeenCalled();
    expect(rowsOf(harness, 'ws-1')).toEqual([['typed', undefined]]);
  });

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
});
