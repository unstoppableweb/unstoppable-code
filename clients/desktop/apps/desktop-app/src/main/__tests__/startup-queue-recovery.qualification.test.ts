import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import {
  initialChatTurnState,
  serializeChatTurnState,
} from '@canopy/agent-transcript/turn';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { registerStartupChatScanGolden } from '../lib/__tests__/startup-chat-scan-suite';
import { scanInterruptedWork } from '../lib/interrupted-work-scan-worker';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { createWorkspaceStartupBarrier } from '../lib/workspace-startup';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from '../services/__tests__/helpers/queue-harness';
import { getChatDispatchAuthorization } from '../services/chat-dispatch-authorization';
import type { CodexTurnEvidence } from '../services/chat-queue-service';
import { getChatTurnOwnership } from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import type * as QueueMirrorModule from '../../renderer/src/stores/chat/queue-mirror';
import type * as TabUtilsModule from '../../renderer/src/stores/chat/tab-utils';
import type { ChatMessage } from '../../renderer/src/stores/chat/types';

type Request = Partial<ChatSendMessageRequest>;
type Overrides = NonNullable<Parameters<typeof createQueueHarness>[0]>;
type Ownership = ReturnType<typeof getChatTurnOwnership>;
type TurnSource = Parameters<Ownership['bind']>[0];

const CHAT = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const COWORK = { ...CHAT, projectId: STANDALONE_CHAT_PROJECT_ID };
const CUSTOM_BOT = `${BOT_PROJECT_ID_PREFIX}01hzzzzzzzzzzzzzzzzzzzzzzz`;
const TYPED: Request = { sendWhileRunning: 'steer', steerTurnId: 'turn-1' };

let queue: QueueHarness;
const cleanups: (() => unknown)[] = [];

function open(overrides?: Overrides): QueueHarness {
  const opened = createQueueHarness(overrides);
  cleanups.push(() => opened.service.resetForTests());
  queue = opened;
  return opened;
}
async function send(id: string, patch: Request = {}, to = CHAT): Promise<void> {
  await queue.service.submit({ ...queuedRequest(to, id), ...patch }, 'desktop');
  await queue.flush();
}
const sent = (): string[] =>
  queue.dispatches.map(({ request }) => request.userMessageId);
const rows = (
  chat = CHAT,
): ReturnType<
  QueueHarness['service']['getWorktreeSnapshots']
>[number]['queue'] =>
  queue.service
    .getWorktreeSnapshots(chat.projectId, chat.worktreeId)
    .filter(({ chatId }) => chatId === chat.chatId)
    .flatMap((event) => event.queue);
const queued = (chat = CHAT): (string | undefined)[] =>
  rows(chat).map((row) => row.supersedesUserMessageId);
const reasons = (chat = CHAT): (string | undefined)[][] =>
  rows(chat).map((row) => [row.supersedesUserMessageId, row.waitingReason]);
async function sendNow(
  id: string,
  options?: Parameters<QueueHarness['service']['force']>[3],
): Promise<string> {
  const row = rows().find((each) => each.supersedesUserMessageId === id);
  const outcome = await queue.service.force(
    CHAT,
    row?.id ?? '',
    undefined,
    options,
  );
  await queue.flush();
  return outcome;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  registerWorkspaceTypes(new Map());
});

describe('starting the app', () => {
  it('keeps every window waiting until workspaces are ready, and shows a failure to windows opened later', async () => {
    const ready = createWorkspaceStartupBarrier();
    const mounted = jest.fn();
    const windows = [ready.wait().then(mounted), ready.wait().then(mounted)];
    await Promise.resolve();
    expect(mounted).not.toHaveBeenCalled();
    ready.complete();
    await Promise.all([...windows, ready.wait()]);
    expect(mounted).toHaveBeenCalledTimes(2);

    const failed = createWorkspaceStartupBarrier();
    failed.refuse(new Error('startup failed'));
    await Promise.resolve();
    await expect(failed.wait()).rejects.toThrow('startup failed');

    const quitting = createWorkspaceStartupBarrier();
    const settled = jest.fn();
    void quitting.wait().then(settled, settled);
    quitting.cancel();
    quitting.complete();
    quitting.refuse(new Error('late startup failure'));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
  });

  it('opens its window before the workspace work, and sends recovered messages only once chats can run', async () => {
    const source = await readFile(join(__dirname, '..', 'index.ts'), 'utf8');
    const startup = source.slice(source.indexOf('void app.whenReady().then'));
    const steps = [
      'await rendererOriginDecided;',
      'createWindowWithState(preferences);',
      'await w5Handoff;',
      'await migrateCoworkChatsToWorkEntries();',
      'await recoverInterruptedWorkAtStartup();',
      '.releaseStartupDrainHold();',
      'workspaceStartup.complete();',
    ];
    const at = steps.map((step) => startup.indexOf(step));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(startup.slice(at[0], at[1])).toContain('if (appIsQuitting) return;');
    expect(
      startup
        .slice(0, at[1])
        .split('getStartupChatQueue().holdDrainsForStartup();'),
    ).toHaveLength(2);
    const release = '.releaseStartupDrainHold();';
    const chatsCanRun = [
      'setDesktopCanopyRuntime(desktopCanopyRuntime);',
      'closeChatStatePush = registerAllIpcHandlers(',
      release,
    ].map((step) => source.indexOf(step));
    expect(chatsCanRun).not.toContain(-1);
    expect(chatsCanRun).toEqual([...chatsCanRun].sort((a, b) => a - b));
    expect(source.split(release)).toHaveLength(2);
  });

  it.each([
    ['finds a chat whose accepted message was never started', true],
    ['leaves an idle chat alone', false],
  ])('%s', async (_name, interrupted) => {
    const root = await mkdtemp(join(os.tmpdir(), 'startup-queue-recovery-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const queuedMessages = interrupted
      ? [
          {
            id: 'admission:m1',
            request: {},
            origin: 'desktop',
            enqueuedAtMs: 1,
            admitting: true,
          },
        ]
      : [];
    const manifests = join(root, 'ws-1', 'chat-storage-manifests');
    const scope = join(root, 'ws-1', 'chat-storage-v2', 'wt-1');
    await mkdir(manifests, { recursive: true });
    await mkdir(scope, { recursive: true });
    await writeFile(
      join(manifests, 'wt-1.json'),
      JSON.stringify({ version: 2, scopeId: 'wt-1' }),
    );
    await writeFile(
      join(scope, 'live-index.json'),
      JSON.stringify({
        version: 2,
        tabs: [],
        runtimeByChatId: {
          'chat-1': { status: 'idle', queuedMessageIds: [], queuedMessages },
        },
      }),
    );
    expect(
      (await scanInterruptedWork([root], join(root, 'none'))).chatScopes,
    ).toEqual(interrupted ? [{ projectId: 'ws-1', worktreeId: 'wt-1' }] : []);
  });

  it('holds recovered messages until chats can start, and still lets one be cancelled', async () => {
    open();
    queue.service.holdDrainsForStartup();
    for (const [at, id] of ['m1', 'm2'].entries())
      queue.service.hydratePersistedInput(
        queuedRequest(CHAT, id),
        `row-${id}`,
        'desktop',
        at,
      );
    queue.service.releaseInputOwnership(CHAT);
    await queue.flush();
    expect([sent(), queued()]).toEqual([[], ['m1', 'm2']]);
    expect(await queue.service.cancel(CHAT, 'row-m1')).toBe('applied');
    queue.service.releaseStartupDrainHold();
    await queue.flush();
    expect(queue.dispatches).toMatchObject([
      { request: { userMessageId: 'm2' }, fromQueue: true },
    ]);
  });
});

describe('a message typed while the agent is replying', () => {
  const session = Object.values(COWORK).join('/');
  const settingsChanged = async (): Promise<void> => {
    queue.service.notifySteeringEligibility(session);
    await queue.flush();
  };
  const refuse = (
    id: string,
    intent: string,
    patch: Request = {},
    steerRefusal?: 'not-steerable',
  ): Promise<void> =>
    queue.service.restoreWithdrawnInput(
      { ...queuedRequest(COWORK, id), ...patch },
      id,
      undefined,
      0,
      'desktop',
      undefined,
      {
        waitForQueue: true,
        intent: `steer-restore:${intent}`,
        ...(steerRefusal && { steerRefusal }),
      },
    );

  it.each<{
    name: string;
    chat?: string;
    type?: 'single-repo' | 'multi-repo';
    off?: true;
    patch?: Request;
    behind?: true;
    blocked?: true;
    unknown?: true;
    joins?: true;
    reason?: string;
  }>([
    { name: 'joins the reply', joins: true },
    { name: 'joins the reply from a paired device', joins: true },
    { name: 'waits when the setting is off', off: true },
    {
      name: 'waits when asked to queue',
      patch: { sendWhileRunning: 'queue' },
    },
    {
      name: 'waits when an automation sent it',
      patch: { initiationSource: 'automation' },
    },
    {
      name: 'waits when it was meant for another reply',
      patch: { steerTurnId: 'turn-0' },
      reason: 'steer_unavailable',
    },
    {
      name: 'waits behind an earlier message',
      behind: true,
      reason: 'steer_unavailable',
    },
    {
      name: 'waits when it turns tools off',
      patch: { deferredToolsAllowed: false },
      reason: 'settings_change',
    },
    {
      name: 'waits when settings changed since the reply began',
      blocked: true,
      reason: 'settings_change',
    },
    {
      name: 'gives no reason when settings changed but the setting is off',
      off: true,
      blocked: true,
    },
    {
      name: 'waits when the reply’s settings are unknown',
      unknown: true,
      reason: 'steer_unavailable',
    },
    {
      name: 'joins in a single-repo worktree chat',
      chat: 'ws-1',
      type: 'single-repo',
      joins: true,
    },
    {
      name: 'joins in a multi-repo worktree chat',
      chat: 'ws-1',
      type: 'multi-repo',
      joins: true,
    },
    { name: 'waits in an unregistered project', chat: 'ws-1' },
    {
      name: 'joins in an Orchestrator chat',
      chat: APP_ADVISOR_PROJECT_ID,
      joins: true,
    },
    { name: 'joins in a custom Bot chat', chat: CUSTOM_BOT, joins: true },
    {
      name: 'waits in a custom Bot chat when another Bot sent it',
      chat: CUSTOM_BOT,
      patch: {
        agentSent: {
          kind: 'external_agent',
          connectionId: '123e4567-e89b-42d3-a456-426614174000',
          clientName: 'Another Bot',
          verified: true,
          userId: '123e4567-e89b-42d3-a456-426614174001',
        },
      },
    },
  ])('$name', async ({ name, ...row }) => {
    const chat = { ...COWORK, projectId: row.chat ?? COWORK.projectId };
    if (row.type) registerWorkspaceTypes(new Map([[chat.projectId, row.type]]));
    open({
      typedSteeringEnabled: () => !row.off,
      readSteerBlockedReason: () =>
        row.blocked ? 'settings_change' : undefined,
    });
    const steer = jest
      .spyOn(queue.service, 'steer')
      .mockResolvedValue('applied');
    await send('turn-1', {}, chat);
    if (row.unknown)
      queue.service.notePluginSelectionsSent(chat, 'turn-1', null, undefined);
    if (row.behind) await send('earlier', {}, chat);
    const typed = { ...queuedRequest(chat, 'typed'), ...TYPED, ...row.patch };
    await (name.endsWith('paired device')
      ? queue.service.submit(
          { ...typed, remoteInput: true },
          'desktop',
          undefined,
          { canCommit: () => true },
        )
      : queue.service.submit(typed, 'desktop'));
    await queue.flush();
    expect(steer.mock.calls.map((call) => call[5]?.steerTurnId)).toEqual(
      row.joins ? ['turn-1'] : [],
    );
    expect(reasons(chat)).toEqual([
      ...(row.behind ? [['earlier', undefined]] : []),
      ['typed', row.joins ? 'steer_unavailable' : row.reason],
    ]);
  });

  it('shows a later settings change on the waiting message and in the composer, retrying until shown', async () => {
    let blocked = false;
    let failures = 1;
    const composer: string[] = [];
    open({
      typedSteeringEnabled: () => true,
      readSteerBlockedReason: () => (blocked ? 'settings_change' : undefined),
      publishSteerBlockedReason: ({ chatId }) => {
        composer.push(chatId);
        if (failures-- > 0) throw new Error('runtime write failed');
      },
    });
    jest.spyOn(queue.service, 'steer').mockResolvedValue('applied');
    await send('turn-1', {}, COWORK);
    await send('typed', TYPED, COWORK);
    expect(reasons(COWORK)).toEqual([['typed', 'steer_unavailable']]);
    blocked = true;
    for (const shown of [1, 2, 2]) {
      await settingsChanged();
      expect(composer).toHaveLength(shown);
    }
    expect(
      queue.broadcasts.at(-1)?.queue.map((row) => row.waitingReason),
    ).toEqual(['settings_change']);
    blocked = false;
    await settingsChanged();
    expect(composer).toHaveLength(3);
  });

  it('survives a restart until the reply takes it, and is never sent again after', async () => {
    let finish: () => void = () => undefined;
    const checks = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let claim: () => void = () => undefined;
    const steerQueued = jest.fn(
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
    open({ typedSteeringEnabled: () => true, steerQueued });
    const live = queue;
    const afterRestart = (): (string | undefined)[] => {
      const saved = live.persisted.at(-1);
      open();
      for (const row of saved?.queuedMessages ?? [])
        if (saved?.queuedMessageIds.includes(row.id))
          queue.service.hydratePersistedInput(
            row.request,
            row.id,
            row.origin,
            row.enqueuedAtMs,
          );
      const recovered = queued(COWORK);
      queue = live;
      return recovered;
    };
    await send('turn-1', {}, COWORK);
    await send('typed', TYPED, COWORK);
    await send('second', {}, COWORK);
    expect(afterRestart()).toEqual(['typed', 'second']);
    claim();
    await queue.flush();
    await send('third', {}, COWORK);
    expect(afterRestart()).toEqual(['second', 'third']);
    finish();
    await queue.flush();
  });

  it.each([
    ['in the same run', false],
    ['after a restart', true],
  ])(
    'goes back to the front of the queue when refused %s',
    async (_name, restart) => {
      open();
      await send('turn-1', {}, COWORK);
      await send('later', {}, COWORK);
      if (restart) {
        queue.service.resetForTests();
        open().service.hydratePersistedInput(
          queuedRequest(COWORK, 'later'),
          'entry-later',
          'desktop',
          1,
        );
      }
      await refuse('typed', 'typed:attempt-1', TYPED);
      await refuse('manual', 'attempt-2');
      await queue.flush();
      expect([...sent(), ...queued(COWORK)]).toEqual([
        ...(restart ? [] : ['turn-1']),
        'typed',
        'later',
        'manual',
      ]);
      expect(queue.persisted.at(-1)?.queuedMessageIds).toEqual(
        rows(COWORK).map(({ id }) => id),
      );
    },
  );

  it('says the reply refused it only while that is still why it waits', async () => {
    let blocked = false;
    open({
      typedSteeringEnabled: () => true,
      readSteerBlockedReason: () => (blocked ? 'settings_change' : undefined),
    });
    await send('turn-1', {}, COWORK);
    await refuse('refused', 'typed:1', TYPED, 'not-steerable');
    await refuse('unproven', 'typed:2', TYPED);
    await refuse(
      'stale',
      'typed:3',
      { ...TYPED, steerTurnId: 'turn-0' },
      'not-steerable',
    );
    await queue.flush();
    const refusals = (): (string | undefined)[][] =>
      rows(COWORK).map((row) => [
        row.supersedesUserMessageId,
        row.waitingReason,
        row.steerRefusal,
      ]);
    const refused = ['refused', 'steer_unavailable', 'not-steerable'];
    expect(refusals()).toEqual([
      ['stale', 'steer_unavailable', undefined],
      ['unproven', 'steer_unavailable', undefined],
      refused,
    ]);
    blocked = true;
    await settingsChanged();
    expect(refusals().at(-1)).toEqual([
      'refused',
      'settings_change',
      undefined,
    ]);
    blocked = false;
    await settingsChanged();
    expect(refusals().at(-1)).toEqual(refused);
    const entryId = rows(COWORK).at(-1)?.id ?? '';
    expect(await queue.service.edit({ ...COWORK, entryId, text: 'new' })).toBe(
      'applied',
    );
    await queue.flush();
    expect(refusals().at(-1)).toEqual([
      'refused',
      'steer_unavailable',
      undefined,
    ]);
  });
});

describe('messages queued behind a reply', () => {
  const idle = serializeChatTurnState(initialChatTurnState());
  let clock: number;
  let sessionLive: boolean;
  let settled: (string | undefined)[];
  let steered: string[];
  let closed: Set<string>;
  let codex: CodexTurnEvidence;
  let decision: 'question' | 'approval' | undefined;
  let heldBack: Set<string>;
  let arriving: (() => void) | undefined;
  let memoryHeld: boolean;
  let memoryChanged: () => void;
  let turn: typeof idle;
  let failingReads: number;
  let changed: Parameters<TurnSource['onTurnStateChange']>[0];
  let committed: Parameters<TurnSource['onTurnStateCommitted']>[0];

  beforeEach(async () => {
    clock = 1_000;
    sessionLive = true;
    settled = [];
    steered = [];
    closed = new Set();
    codex = { holdsTurn: false };
    decision = undefined;
    heldBack = new Set();
    arriving = undefined;
    memoryHeld = false;
    turn = idle;
    failingReads = 0;
    const ownership = getChatTurnOwnership();
    const unbind = ownership.bind(
      {
        getTurnState: () => turn,
        onTurnStateChange: (listener) => {
          changed = listener;
          return (): undefined => undefined;
        },
        onTurnStateCommitted: (listener) => {
          committed = listener;
          return (): undefined => undefined;
        },
      },
      () =>
        failingReads-- > 0
          ? Promise.reject(new Error('state read failed'))
          : Promise.resolve(idle),
    );
    cleanups.push(() => {
      unbind();
      ownership.resetScopesForTests();
    });
    await ownership.hydrate(CHAT);
    ownership.markBackgroundFresh(CHAT);
    open({
      ownership,
      now: () => clock,
      hasLiveProviderSession: () => sessionLive,
      isCanonicalTurnOpen: (_chat, id) => Promise.resolve(!closed.has(id)),
      getActiveProviderPluginSelections: () => ({
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      }),
      settleCancelledTurn: (_chat, id) => {
        settled.push(id);
        return Promise.resolve();
      },
      steerQueuedGenerated: ({ userMessageId }) => {
        steered.push(userMessageId);
        return Promise.resolve({ status: 'fallback' });
      },
      hasPendingUserDecision: () => decision !== undefined,
      pendingUserDecisionKind: () => decision,
      holdsHostDelivery: ({ userMessageId }) =>
        heldBack.has(userMessageId ?? ''),
      revalidateAgentSenderRequest: () => Promise.resolve(),
      agentSendTargetReadiness: () => Promise.resolve('ready'),
      withAgentSenderAuthority: async (_request, handoff) => await handoff(),
      getCodexTurnEvidence: () => codex,
      observeCodexTurnTerminal: (_session, id) => {
        if (codex.terminal?.turnUserMessageId === id)
          codex = { holdsTurn: false };
      },
      drainProviderEvents: () => {
        const apply = arriving;
        arriving = undefined;
        apply?.();
        return Promise.resolve();
      },
      memoryHold: {
        isHeld: () => memoryHeld,
        subscribe: (listener) => {
          memoryChanged = listener;
          return (): undefined => undefined;
        },
      },
    });
  });

  async function wait(seconds: number): Promise<void> {
    clock += seconds * 1_000;
    await queue.flush();
  }
  function replyStarts(): void {
    turn = {
      ...idle,
      phase: 'foreground',
      current: {
        id: 'wake-turn',
        origin: 'autonomous',
        startedAtMs: clock,
        pauses: [],
      },
    };
    changed({
      scope: CHAT,
      state: turn,
      effects: [],
      generation: 1,
      cause: 'lifecycle',
    });
  }
  function ownReplyEnds(): void {
    turn = { ...idle, endedTurnIds: ['wake-turn'] };
    committed({ scope: CHAT, state: turn, generation: 2 });
  }
  function replyEnds(id: string): void {
    turn = {
      ...idle,
      lastEnded: {
        id: `turn-${id}`,
        origin: 'user',
        userMessageId: id,
        startedAtMs: clock,
        endedAtMs: clock,
        durationMs: 0,
        outcome: 'completed',
        pauses: [],
      },
      endedTurnIds: [`turn-${id}`],
    };
    committed({
      scope: CHAT,
      state: turn,
      generation: 1,
      lifecycle: (['start', 'end'] as const).map((transition) => ({
        turnId: `turn-${id}`,
        generation: 1,
        transition,
        inputIds: [id],
      })),
    });
  }
  async function startDirectly(id: string): Promise<void> {
    closed.add(id);
    await queue.service.runDirectDispatch(CHAT, id, () =>
      Promise.resolve(true),
    );
  }
  function resume(id: string): { undo(): void } {
    const revival = queue.service.acceptTurnRevival(CHAT, id);
    if (!revival.accepted) throw new Error('The revival was refused.');
    return {
      undo: () => queue.service.rollbackTurnRevival(CHAT, revival.lease),
    };
  }

  it.each<[string, () => Promise<void>, string[]]>([
    ['a sent message', (): Promise<void> => send('first'), ['first']],
    [
      'a message started without the queue',
      (): Promise<void> => startDirectly('first'),
      [],
    ],
    [
      'a message whose resume was undone',
      async (): Promise<void> => {
        await startDirectly('first');
        resume('first').undo();
      },
      [],
    ],
    [
      'a message in a worktree whose deletion was undone',
      async (): Promise<void> => {
        await send('first');
        queue.service
          .beginWorktreeDeletion(CHAT.projectId, CHAT.worktreeId)
          .rollback({ sessionsDestroyed: true });
      },
      ['first'],
    ],
  ])(
    'wait while the agent may still answer %s, and start once its session is gone',
    async (_name, begin, before) => {
      await begin();
      await send('next');
      for (let minute = 0; minute < 20; minute += 1) await wait(60);
      expect(await sendNow('next')).toBe('busy');
      expect([sent(), queued(), settled]).toEqual([before, ['next'], []]);
      queue.service.holdDirectDispatch(CHAT, 'reload');
      sessionLive = false;
      await wait(6);
      expect([sent(), settled]).toEqual([before, []]);
      queue.service.releaseDirectDispatchHold(CHAT, 'reload');
      await wait(6);
      expect([sent(), queued(), settled]).toEqual([
        [...before, 'next'],
        [],
        ['first'],
      ]);
    },
  );

  it('wait for a resumed message until it was handed to a session that then ended', async () => {
    closed.add('first');
    const admission = await queue.service.admitDirectDispatch(CHAT, 'first');
    queue.service.confirmTurnRevived(CHAT, 'first');
    await send('next');
    sessionLive = false;
    await wait(6);
    expect([sent(), settled]).toEqual([[], []]);
    admission?.handedOff();
    await wait(6);
    expect([sent(), settled]).toEqual([['next'], ['first']]);
  });

  it('start when a reply ended early or its ending was lost, though its session is live', async () => {
    await queue.service.runDirectDispatch(CHAT, 'first', () => {
      queue.service.onTurnTerminal(CHAT, 'complete', 'first');
      return Promise.resolve(true);
    });
    await send('second');
    expect(sent()).toEqual(['second']);
    queue.finishTurn(CHAT);
    await startDirectly('hook');
    await send('third');
    replyEnds('hook');
    await wait(6);
    expect([sent(), settled]).toEqual([['second', 'third'], []]);
  });

  it('start once after reading who holds the chat fails several times', async () => {
    failingReads = 6;
    changed({
      scope: CHAT,
      state: idle,
      effects: [],
      generation: 0,
      cause: 'reset',
    });
    await send('next');
    expect([sent(), queued()]).toEqual([['next'], []]);
  });

  it.each([
    ['', false],
    [' that was resumed', true],
  ])(
    'are sent by Send now past a reply%s whose session ended',
    async (_name, resumed) => {
      await send('first');
      await send('next');
      if (resumed) resume('first');
      sessionLive = false;
      expect(await sendNow('next')).toBe('applied');
      expect([sent(), queued(), settled]).toEqual([
        ['first', 'next'],
        [],
        ['first'],
      ]);
    },
  );

  it.each<[string, () => unknown]>([
    [
      'the user stops the chat',
      (): void => queue.service.invalidatePendingInputOperations(CHAT),
    ],
    ['the reply resumes', (): { undo(): void } => resume('first')],
    ['the agent starts another reply by itself', (): void => replyStarts()],
    [
      'the reply is replaced by one the agent started',
      (): void => {
        queue.service.onTurnTerminal(CHAT, 'complete', 'first');
        expect(queue.service.onTurnRevived(CHAT, 'other')).toBe(true);
        replyStarts();
      },
    ],
    [
      'another reply takes the chat',
      async (): Promise<void> => {
        queue.service.onTurnTerminal(CHAT, 'complete', 'first');
        await startDirectly('hook');
        replyEnds('hook');
      },
    ],
  ])('stay queued when %s during Send now', async (_name, interrupt) => {
    await send('first');
    await send('second');
    await send('third');
    expect(queue.service.onTurnRevived(CHAT, 'first')).toBe(true);
    replyEnds('first');
    sessionLive = false;
    const admitForce = async (): Promise<() => void> => {
      await interrupt();
      return () => undefined;
    };
    expect(await sendNow('third', { admitForce })).toBe('busy');
    expect(sent()).not.toContain('third');
    expect([queue.cancels, settled]).toEqual([[], []]);
  });

  it('are sent in the order chosen with Send now after a resumed reply’s ending was lost', async () => {
    await send('first');
    await send('second');
    await send('third');
    queue.service.onTurnRevived(CHAT, 'first');
    replyEnds('first');
    sessionLive = false;
    expect(await sendNow('third')).toBe('applied');
    expect([sent(), queued()]).toEqual([['first', 'third'], ['second']]);
  });

  it.each([
    ['once', 1],
    ['twice', 2],
  ])(
    'are sent in the order chosen when the reply’s ending arrives %s during Send now',
    async (_name, times) => {
      for (const id of ['first', 'second', 'third']) await send(id);
      replyEnds('first');
      const pressed = sendNow('third');
      for (let time = 0; time < times; time += 1)
        queue.service.onTurnTerminal(CHAT, 'complete', 'first');
      expect(await pressed).toBe('applied');
      expect([sent(), queued(), queue.cancels, settled]).toEqual([
        ['first', 'third'],
        ['second'],
        [],
        [],
      ]);
    },
  );

  it('keep their place when a sign-in stops Send now while an earlier one is cancelled', async () => {
    for (const id of ['first', 'second', 'third', 'fourth']) await send(id);
    replyEnds('first');
    queue.service.onTurnTerminal(CHAT, 'complete', 'first');
    const [second] = rows();
    const pressed = sendNow('third');
    const cancelled = queue.service.cancel(CHAT, second?.id ?? '');
    await queue.service.pauseForAuthentication(CHAT, 'login');
    expect([await cancelled, await pressed]).toEqual(['applied', 'busy']);
    expect([sent(), queued()]).toEqual([['first'], ['third', 'fourth']]);
    expect(queue.persisted.at(-1)?.queuedMessageIds).toEqual(
      rows().map(({ id }) => id),
    );
    queue.service.releaseAuthenticationPause(CHAT, 'login');
    await queue.flush();
    expect([sent(), queued()]).toEqual([['first', 'third'], ['fourth']]);
  });

  it.each([
    ['are sent', false],
    ['wait when the user stops the chat', true],
  ])(
    '%s after Send now behind a resumed reply that is gone',
    async (_name, stopped) => {
      sessionLive = false;
      const admission = await queue.service.admitDirectDispatch(CHAT, 'gone');
      queue.service.confirmTurnRevived(CHAT, 'gone');
      admission?.release();
      await send('next');
      expect(sent()).toEqual([]);
      const admitForce = (): Promise<() => void> => {
        if (stopped) queue.service.invalidatePendingInputOperations(CHAT);
        return Promise.resolve(() => undefined);
      };
      expect(await sendNow('next', { admitForce })).toBe(
        stopped ? 'busy' : 'applied',
      );
      expect(sent()).toEqual(stopped ? [] : ['next']);
    },
  );

  it.each([
    ['without stopping a reply the agent started that just ended', true],
    ['after stopping a reply the agent started', false],
  ])('are sent by Send now %s', async (_name, over) => {
    const stopped = jest.fn();
    open({
      ownership: getChatTurnOwnership(),
      cancel: async (_chat, options): Promise<void> => {
        await Promise.resolve();
        if (over) ownReplyEnds();
        else
          await queue.service.submit(queuedRequest(CHAT, 'later'), 'desktop');
        options?.beforeInterrupt?.();
        stopped();
        ownReplyEnds();
      },
    });
    for (const id of ['earlier', 'chosen'])
      queue.service.hydratePersistedInput(
        queuedRequest(CHAT, id),
        id,
        'desktop',
        clock,
      );
    replyStarts();
    if (over)
      await queue.service.submit(queuedRequest(CHAT, 'later'), 'desktop');
    const outcome = await queue.service.force(CHAT, 'chosen');
    expect([outcome, stopped.mock.calls.length, sent(), queued()]).toEqual([
      'applied',
      over ? 0 : 1,
      ['chosen'],
      ['earlier', 'later'],
    ]);
  });

  it('never stop another running reply through Send now', async () => {
    await send('first');
    await send('next');
    replyStarts();
    expect(await sendNow('next')).toBe('busy');
    expect(queue.cancels).toEqual([]);
  });

  it('let a watcher event join a running reply, but give each Bot trigger its own turn', async () => {
    const event = (kind: string): Request => ({ watcherFired: { kind } });
    await startDirectly('first');
    await send('watcher', event('Workflow completion'));
    const trigger = event('bot-trigger:v1:linear:live');
    await send('trigger-1', trigger);
    await send('trigger-2', trigger);
    queue.service.refreshTurnPhases();
    await queue.flush();
    expect(steered).toEqual([]);
    replyStarts();
    await queue.flush();
    expect(steered).toEqual(['watcher']);
    await queue.service.cancel(CHAT, rows()[0]?.id ?? '');
    replyEnds('first');
    sessionLive = false;
    await wait(6);
    expect(queue.dispatches.map(({ request }) => request)).toMatchObject([
      { userMessageId: 'trigger-1', ...trigger },
    ]);
    expect(queued()).toEqual(['trigger-2']);
  });

  describe('when a Codex reply finished but its result was refused', () => {
    const agents = ['agent-1', 'agent-2', 'agent-3'];
    const fromAgent: Request = {
      executionHarness: 'codex',
      agentSent: {
        sender: {
          kind: 'bot',
          botId: 'sender-bot',
          taskId: 'sender-task',
          chatId: 'sender-chat',
        },
        chatTitle: 'Sender',
        projectLabel: 'Sender',
      },
    };
    const codexEnds = (
      id: string,
      outcome: 'completed' | 'failed' = 'completed',
    ): void => {
      codex = {
        holdsTurn: false,
        terminal: { turnUserMessageId: id, outcome, endedAtMs: clock },
      };
    };
    const refusedResult = (id: string): void => {
      replyEnds(id);
      closed.add(id);
      codexEnds(id);
    };
    const stalls = (): unknown[] =>
      rows().flatMap((row) =>
        row.queueStall
          ? [{ row: row.supersedesUserMessageId, ...row.queueStall }]
          : [],
      );

    beforeEach(async () => {
      await send('root', fromAgent);
      codex = { holdsTurn: true };
      for (const id of agents) await send(id, fromAgent);
      await wait(600);
      expect([sent(), stalls()]).toEqual([['root'], []]);
    });

    it('starts each queued message once, in order and as sent, after the one the user chose', async () => {
      await send('person', { executionHarness: 'codex' });
      refusedResult('root');
      expect(await sendNow('person')).toBe('applied');
      for (const id of ['person', ...agents]) {
        codex = { holdsTurn: true };
        await wait(5);
        expect(sent().at(-1)).toBe(id);
        refusedResult(id);
        await wait(5);
      }
      expect(sent()).toEqual(['root', 'person', ...agents]);
      expect(queue.dispatches.slice(2).map(({ request }) => request)).toEqual(
        agents.map((id) => ({ ...queuedRequest(CHAT, id), ...fromAgent })),
      );
      expect([queued(), settled, queue.cancels, stalls()]).toEqual([
        [],
        [],
        [],
        [],
      ]);
    });

    it.each([
      ['closes a reply the saved chat still shows running', false, ['root']],
      ['uses the reply’s own ending when it arrives late', true, []],
    ])('%s, then starts one message', async (_name, late, closedByQueue) => {
      replyEnds('root');
      codexEnds('root');
      if (late)
        arriving = (): void => {
          closed.add('root');
          queue.service.onTurnTerminal(CHAT, 'complete', 'root');
        };
      await wait(5);
      await wait(300);
      expect([sent(), settled]).toEqual([['root', 'agent-1'], closedByQueue]);
    });

    it.each<{
      name: string;
      hold: () => void;
      release?: () => void;
      reason?: string;
    }>([
      {
        name: 'the reply failed',
        hold: (): void => codexEnds('root', 'failed'),
        reason: 'turn_failed',
      },
      {
        name: 'only another reply is known to have ended',
        hold: (): void => codexEnds('other'),
        reason: 'turn_not_released',
      },
      {
        name: 'a question is open',
        hold: (): void => {
          decision = 'question';
        },
        release: (): void => {
          decision = undefined;
        },
        reason: 'question',
      },
      {
        name: 'an approval is open',
        hold: (): void => {
          decision = 'approval';
        },
        release: (): void => {
          decision = undefined;
        },
        reason: 'approval',
      },
      {
        name: 'another send is starting',
        hold: (): void => queue.service.holdDirectDispatch(CHAT, 'reload'),
        release: (): void =>
          queue.service.releaseDirectDispatchHold(CHAT, 'reload'),
        reason: 'dispatch_starting',
      },
      {
        name: 'the session still runs the reply',
        hold: (): void => {
          codex = { ...codex, holdsTurn: true };
        },
        release: (): void => {
          codex = { ...codex, holdsTurn: false };
        },
      },
      {
        name: 'memory is high',
        hold: (): void => {
          memoryHeld = true;
          memoryChanged();
        },
        release: (): void => {
          memoryHeld = false;
          memoryChanged();
        },
      },
    ])(
      'waits while $name, says why after 30 seconds, and can still start',
      async ({ hold, release, reason }) => {
        refusedResult('root');
        hold();
        await wait(5);
        await wait(20);
        expect(stalls()).toEqual([]);
        await wait(10);
        await wait(60);
        expect(stalls()).toEqual(
          reason
            ? [
                {
                  row: 'agent-1',
                  reason,
                  ...(!release && { canStartNow: true }),
                },
              ]
            : [],
        );
        expect(sent()).toEqual(['root']);
        if (release) {
          release();
          await wait(5);
        } else expect(await sendNow('agent-1')).toBe('applied');
        expect([sent(), stalls()]).toEqual([['root', 'agent-1'], []]);
      },
    );

    it('explains the wait on the message that goes next, past one that is held back', async () => {
      heldBack.add('agent-1');
      refusedResult('root');
      codexEnds('root', 'failed');
      await wait(5);
      await wait(30);
      expect(stalls()).toMatchObject([{ row: 'agent-2' }]);
      expect(await sendNow('agent-2')).toBe('applied');
      expect([sent(), stalls()]).toEqual([['root', 'agent-2'], []]);
    });

    it('lets a reload of that reply go on, until the user stops it', async () => {
      queue.service.holdDirectDispatch(CHAT, 'reload');
      refusedResult('root');
      sessionLive = false;
      const admission = await queue.service.admitDirectDispatchWhenAllowed(
        CHAT,
        'root',
        new AbortController().signal,
        'reload',
      );
      const authorization = admission?.authorization;
      if (!authorization) throw new Error('Missing reload authorization');
      const registry = getChatDispatchAuthorization();
      const allowed = (): string =>
        registry.checkCurrentDispatch(authorization).kind;
      expect(
        registry.consume(authorization, { ...CHAT, userMessageId: 'root' })
          .kind,
      ).toBe('authorized');
      await wait(5);
      expect([allowed(), settled, sent()]).toEqual([
        'authorized',
        [],
        ['root'],
      ]);
      queue.service.onTurnTerminal(CHAT, 'cancelled');
      expect(allowed()).toBe('refused');
    });
  });
});

describe('Send now while a reply is running', () => {
  const ends =
    (...how: Parameters<QueueHarness['service']['onTurnTerminal']>) =>
    (): void => {
      queue.setProviderTurnActive(CHAT, false);
      queue.service.onTurnTerminal(...how);
    };

  it.each<[string, () => void, 'sent' | 'waits']>([
    ['is still going', (): void => undefined, 'sent'],
    ['just finished', ends(CHAT, 'complete', 'first'), 'sent'],
    ['just failed', ends(CHAT, 'error', 'first'), 'sent'],
    ['was just cancelled', ends(CHAT, 'cancelled', 'first'), 'sent'],
    [
      'is gone without an ending',
      (): void => queue.setProviderTurnActive(CHAT, false),
      'sent',
    ],
    ['was stopped by the user', ends(CHAT, 'cancelled'), 'waits'],
    [
      'just ran out of credits',
      ends(CHAT, 'error', 'first', 'insufficient_credits'),
      'waits',
    ],
    [
      'gave way to a newer one',
      (): void => {
        ends(CHAT, 'complete', 'first')();
        queue.setProviderTurnActive(CHAT, true);
        expect(queue.service.onTurnRevived(CHAT, 'other')).toBe(true);
      },
      'waits',
    ],
  ])(
    'stops only the reply it was pressed on: when that reply %s',
    async (name, happens, outcome) => {
      const stopped: string[] = [];
      open({
        settleCancelledTurn: () => {
          stopped.push('settled');
          return Promise.resolve();
        },
        cancel: async (_chat, options) => {
          await Promise.resolve();
          happens();
          options?.beforeInterrupt?.();
          stopped.push('interrupted');
          queue.setProviderTurnActive(CHAT, false);
        },
      });
      await send('first');
      queue.setProviderTurnActive(CHAT, true);
      await send('chosen');
      expect(await queue.service.force(CHAT, rows()[0]?.id ?? '')).toBe(
        outcome === 'sent' ? 'applied' : 'busy',
      );
      expect(stopped).toEqual(
        name === 'is still going' ? ['interrupted', 'settled'] : [],
      );
      expect([sent(), queued().at(-1)]).toEqual(
        outcome === 'sent'
          ? [['first', 'chosen'], undefined]
          : [['first'], 'chosen'],
      );
    },
  );

  it('leaves the next reply running when the queue moved on while the sender was checked', async () => {
    const check = Promise.withResolvers<void>();
    const revalidate = jest.fn(() => Promise.resolve());
    open({ revalidateAgentSenderRequest: revalidate });
    await send('first');
    await send('next');
    await send('chosen', {
      agentSent: {
        kind: 'external_agent',
        connectionId: '123e4567-e89b-42d3-a456-426614174000',
        clientName: 'Another Bot',
        verified: true,
        userId: '123e4567-e89b-42d3-a456-426614174001',
      },
    });
    queue.setProviderTurnActive(CHAT, true);
    revalidate.mockReturnValueOnce(check.promise);
    const pressed = sendNow('chosen');
    ends(CHAT, 'complete', 'first')();
    await queue.flush();
    queue.setProviderTurnActive(CHAT, true);
    check.resolve();
    expect(await pressed).toBe('busy');
    expect([sent(), queued(), queue.cancels]).toEqual([
      ['first', 'next'],
      ['chosen'],
      [],
    ]);
  });

  it('never ends a newer reply the agent started while the pressed one stopped', async () => {
    const settle = jest.fn();
    open({
      settleCancelledTurn: settle,
      cancel: async (_chat, options) => {
        options?.beforeInterrupt?.();
        queue.setProviderTurnActive(CHAT, false);
        queue.setProviderTurnActive(CHAT, true);
        await queue.service.submit(queuedRequest(CHAT, 'later'), 'desktop');
      },
    });
    queue.service.hydratePersistedInput(
      queuedRequest(CHAT, 'chosen'),
      'chosen',
      'desktop',
      1,
    );
    queue.setProviderTurnActive(CHAT, true);
    expect(await queue.service.force(CHAT, 'chosen')).toBe('busy');
    expect(settle).not.toHaveBeenCalled();
    expect([sent(), queued()]).toEqual([[], ['chosen', 'later']]);
  });
});

describe('while memory is high', () => {
  let held: boolean;
  let changed: () => void;
  const memoryHold: Overrides['memoryHold'] = {
    isHeld: () => held,
    subscribe: (listener) => {
      changed = listener;
      return () => undefined;
    },
  };
  const setHeld = async (next: boolean): Promise<void> => {
    held = next;
    changed();
    await queue.flush();
  };
  beforeEach(() => {
    held = false;
  });

  it('a running reply finishes, what is queued says why it waits, and Start now starts only the oldest', async () => {
    open({ memoryHold });
    await send('m1');
    await setHeld(true);
    await send('m2');
    await send('m3');
    queue.finishTurn(CHAT);
    await queue.flush();
    expect(sent()).toEqual(['m1']);
    expect(
      rows().map((row) => [row.waitingReason, row.forceLocked === true]),
    ).toEqual([
      ['memory', false],
      ['memory', true],
    ]);
    expect(await sendNow('m3')).toBe('busy');
    expect(await sendNow('m2')).toBe('applied');
    queue.finishTurn(CHAT);
    await queue.flush();
    expect([sent(), reasons()]).toEqual([['m1', 'm2'], [['m3', 'memory']]]);
    await setHeld(false);
    expect(sent()).toEqual(['m1', 'm2', 'm3']);
  });

  it('a new worktree’s first message waits after setup ends', async () => {
    open({ memoryHold });
    queue.service.holdForWorktreeSetup(CHAT, 'm1');
    queue.service.releaseWorktreeSetupHold(CHAT, { firstUserMessageId: 'm1' });
    await setHeld(true);
    await send('m1');
    expect([sent(), reasons()]).toEqual([[], [['m1', 'memory']]]);
    await setHeld(false);
    expect(sent()).toEqual(['m1']);
  });

  it('chats wait, then start one at a time once startup is done, agent results last, skipping one waiting for sign-in', async () => {
    const timers: { run: () => void; delayMs: number }[] = [];
    open({
      memoryHold,
      isDelegationDeliveryActive: () => true,
      schedule: (run, delayMs) => {
        timers.push({ run, delayMs });
        const timer = setTimeout(() => undefined, 0);
        clearTimeout(timer);
        return timer;
      },
    });
    const runTimers = async (upToMs: number): Promise<string[]> => {
      for (let round = 0; round < 20; round += 1) {
        await queue.flush();
        for (const timer of timers.filter((each) => each.delayMs <= upToMs)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.run();
        }
      }
      return sent();
    };
    const chat = (chatId: string): typeof CHAT => ({ ...CHAT, chatId });
    queue.service.holdDrainsForStartup();
    await setHeld(true);
    await queue.service.pauseForAuthentication(chat('sign-in'), 'attempt-1');
    await send('signed-out', {}, chat('sign-in'));
    for (const id of ['result-1', 'result-2'])
      await send(id, { managedDelegationDeliveryId: id }, chat(id));
    for (const id of ['m1', 'm2', 'm3']) await send(id, {}, chat(id));
    await setHeld(false);
    expect(await runTimers(5_000)).toEqual([]);
    queue.service.releaseStartupDrainHold();
    expect(await runTimers(0)).toEqual(['m1']);
    expect(await runTimers(2_000)).toEqual(['m1', 'm2']);
    await setHeld(true);
    expect(await runTimers(Infinity)).toEqual(['m1', 'm2']);
    await setHeld(false);
    expect(await runTimers(0)).toEqual(['m1', 'm2', 'm3']);
    expect(await runTimers(2_000)).toEqual(['m1', 'm2', 'm3', 'result-1']);
    expect((await runTimers(4_000)).at(-1)).toBe('result-2');
  });

  it('a message held in an idle chat shows as queued, not as running', async () => {
    const { attachHostQueueMirror, hostQueueViewsToQueuedMessages } =
      jest.requireActual<typeof QueueMirrorModule>(
        '../../renderer/src/stores/chat/queue-mirror',
      );
    const { createEmptyTab } = jest.requireActual<typeof TabUtilsModule>(
      '../../renderer/src/stores/chat/tab-utils',
    );
    open({ memoryHold });
    await setHeld(true);
    await send('m1');
    const echo: ChatMessage = {
      id: 'm1',
      role: 'user',
      blocks: [{ type: 'text', text: 'Add a test for the empty-cart case.' }],
      timestamp: 1,
    };
    const timerMessage: ChatMessage = {
      id: 'm1-timer',
      role: 'assistant',
      blocks: [{ type: 'turn_timer', startedAt: 1, completedAt: null }],
      timestamp: 1,
    };
    const [tab] = attachHostQueueMirror(
      [
        {
          ...createEmptyTab(),
          id: 'chat-1',
          status: 'idle',
          messages: [echo, timerMessage],
          pendingUserMessages: [echo],
          pendingTurn: { userMessageId: 'm1', timerMessage },
        },
      ],
      new Map([['chat-1', hostQueueViewsToQueuedMessages(rows())]]),
    );
    expect([tab?.messages, tab?.pendingTurn, tab?.pendingUserMessages]).toEqual(
      [[], undefined, undefined],
    );
    expect(tab?.queuedMessages).toMatchObject([
      { supersedesUserMessageId: 'm1', waitingReason: 'memory' },
    ]);
  }, 60_000);
});

registerStartupChatScanGolden();
