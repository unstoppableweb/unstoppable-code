/**
 * CAN-9908 L2 migration golden suite: main's own host-initiated chat sends (a
 * usage-limit Resume, a watcher delivery, a delegate's request) under the
 * daemon chat route, over the REAL path: main's `routeChatSendToDaemon`, the
 * daemon chat host's `core.chat.message.send` and `core.chat.turn.launch`
 * handlers on a real chat repository, the real turn hand-off and launch
 * builder. Only the worker that would run the provider is scripted.
 * Registered through core-chat-command-adapter.test.ts.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type {
  CanopyCallerDescriptor,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from '../../../../../core-daemon/src/agent-host-worker';
import type { DaemonChatTurnAttempts } from '../../../../../core-daemon/src/chat-turn-launch';
import type * as DaemonChatHostModule from '../../../../../core-daemon/src/chat-host';
import type * as DaemonMessagingModule from '../../../../../core-daemon/src/chat-host-messaging';
import type * as DaemonLaunchModule from '../../../../../core-daemon/src/chat-turn-launch';
import type * as DaemonHandoffModule from '../../../../../core-daemon/src/chat-turn-handoff';
import type * as DaemonOwnershipModule from '../../../../../core-daemon/src/chat-turn-ownership';
import type * as DaemonRowsModule from '../../../../../core-daemon/src/worktree-row-source';
import type * as DaemonPortsModule from '../../../../../core-daemon/src/chat-host-ports';
import type * as DaemonOperationsModule from '@canopy/core-runtime/node/operations/daemon';
import { routeChatMessagingInstructions } from '../daemon-chat-messaging-route';
import {
  routeChatSendToDaemon,
  type TrustedHostSend,
} from '../daemon-chat-send-launch';

/** The agent send grant only main's proven peer holds (chat-host-ports.ts). */
const PROVEN_PEER_GRANT = 'core.chat.agentSend';
// A seeded single-repo workspace and its worktree row.
const WORKSPACE_ID = 'ws-s29a-queue';
const WORKTREE_UUID = '00000000-0000-4000-8000-000000002901';
const SCOPE = { projectId: WORKSPACE_ID, worktreeId: WORKTREE_UUID } as const;
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const WORKTREE_KEY = 'wt-s29a-main';

/** The operation ledger on the daemon, as daemon.ts composes it. */
const LEDGER_DAEMON_ROWS: readonly StorageOwnershipRow[] =
  STORAGE_OWNERSHIP.map(
    (row): StorageOwnershipRow =>
      row.id === 'operation_ledger'
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
  );

/** Every agent host namespace on the daemon too: the chat host's rows. */
function allDaemonRows(): readonly StorageOwnershipRow[] {
  const agentIds = new Set<string>(AGENT_HOST_NAMESPACES);
  const existing = new Set<string>(LEDGER_DAEMON_ROWS.map((row) => row.id));
  return [
    ...LEDGER_DAEMON_ROWS.map(
      (row): StorageOwnershipRow =>
        agentIds.has(row.id)
          ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
          : row,
    ),
    ...AGENT_HOST_NAMESPACES.filter((id) => !existing.has(id)).map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
}
const ALL_DAEMON_ROWS = allDaemonRows();

/** A single-repo workspace with its one worktree row. */
async function seedWorkspace(root: string): Promise<void> {
  const dir = join(root, 'workspaces', WORKSPACE_ID);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'workspace.json'),
    JSON.stringify({ version: 1, id: WORKSPACE_ID, type: 'single-repo' }),
    'utf8',
  );
  await writeFile(
    join(dir, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: WORKTREE_UUID,
          storageKey: WORKTREE_KEY,
          displayName: WORKTREE_KEY,
          branchName: 'main',
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  );
}

/**
 * The daemon's modules in their own registry: main's modules this golden
 * file loads already hold the process-wide chat ports, as main and the
 * daemon each hold theirs in their own process.
 */
async function loadDaemon(): Promise<{
  readonly chatHost: typeof DaemonChatHostModule;
  readonly messaging: typeof DaemonMessagingModule;
  readonly launch: typeof DaemonLaunchModule;
  readonly handoff: typeof DaemonHandoffModule;
  readonly ownership: typeof DaemonOwnershipModule;
  readonly rows: typeof DaemonRowsModule;
  readonly ports: typeof DaemonPortsModule;
  readonly operations: typeof DaemonOperationsModule;
}> {
  let loaded: Awaited<ReturnType<typeof loadDaemon>> | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = {
      chatHost: await import('../../../../../core-daemon/src/chat-host'),
      messaging:
        await import('../../../../../core-daemon/src/chat-host-messaging'),
      launch: await import('../../../../../core-daemon/src/chat-turn-launch'),
      handoff: await import('../../../../../core-daemon/src/chat-turn-handoff'),
      ownership:
        await import('../../../../../core-daemon/src/chat-turn-ownership'),
      rows: await import('../../../../../core-daemon/src/worktree-row-source'),
      ports: await import('../../../../../core-daemon/src/chat-host-ports'),
      operations: await import('@canopy/core-runtime/node/operations/daemon'),
    };
  });
  if (!loaded) throw new Error('Expected the daemon modules');
  return loaded;
}

const CHAT_ID = 'chat-host-send';

/** The `desktop-main:<feature>` caller main mints for its own send. */
const featureCaller = (feature: string): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId: `desktop-main:${feature}`,
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
});

/** One of main's own windows: an ordinary composer caller. */
const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

/** Main's handler context for `caller`'s dispatch. */
function mainContext(
  caller: CanopyCallerDescriptor,
  idempotencyKey: string,
): CanopyHandlerContext {
  return {
    requestId: `main-${idempotencyKey}`,
    caller,
    metadata: { idempotencyKey },
    signal: new AbortController().signal,
  };
}

/** A renderer relay surface of main's own window. */
const RELAY_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

/** The daemon-side caller: main's proven peer, or a wire client without it. */
function daemonContext(
  commandId: string,
  provenPeer: boolean,
): CanopyHandlerContext {
  return {
    requestId: `req-${commandId}`,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: provenPeer ? 'electron-main-peer' : 'remote-wire',
      authorityId: 'daemon',
      interfaceKind: 'desktop',
      grants: provenPeer
        ? ['core.chat.write', PROVEN_PEER_GRANT]
        : ['core.chat.write'],
    },
    metadata: { idempotencyKey: commandId },
    signal: new AbortController().signal,
  };
}

type Handler = (params: unknown, context: unknown) => Promise<unknown>;

interface Harness {
  /** Main's real route over the real daemon host. */
  readonly route: (
    req: ChatSendMessageRequest,
    options?: {
      readonly caller?: CanopyCallerDescriptor;
      readonly trusted?: TrustedHostSend;
    },
  ) => Promise<unknown>;
  /**
   * Main's chat messaging route (`core.chat.message.send`), dispatched by
   * `caller` as main's dispatcher would for a window or relay surface.
   */
  readonly dispatch: (
    params: Record<string, unknown>,
    caller: CanopyCallerDescriptor,
  ) => Promise<unknown>;
  /** Marks the chat's turn running (a send then queues) or settled. */
  readonly setRunning: (running: boolean) => Promise<void>;
  /**
   * The daemon queue's drain of `messageId`'s parked row: the call its queue
   * makes once the chat is free (`launchQueued`).
   */
  readonly launchQueued: (messageId: string) => Promise<unknown>;
  /** Ends the bound run of `messageId`, as its worker would. */
  readonly finish: (messageId: string) => void;
  /** The daemon's own handler, called by a wire caller directly. */
  readonly call: (
    name: string,
    params: unknown,
    provenPeer: boolean,
  ) => Promise<unknown>;
  readonly binds: Parameters<DaemonAgentWorker['bindTurn']>[];
  readonly revision: () => Promise<number>;
  readonly message: (id: string) => Promise<Record<string, unknown> | null>;
}

async function withHostSendHarness(
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-host-send-')),
  );
  const worktree = join(dataRoot, 'wt-host-send');
  const attachments = join(dataRoot, 'attachments-host-send');
  await mkdir(worktree, { recursive: true });
  await mkdir(attachments, { recursive: true });
  const daemon = await loadDaemon();
  const { composeDaemonChatHost, DAEMON_CHAT_HOST_SEAMS } = daemon.chatHost;
  const { createDaemonChatTurnEnd } = daemon.messaging;
  const { createDaemonChatTurnAttempts } = daemon.launch;
  const { createDaemonChatTurnHandoffs } = daemon.handoff;
  const { daemonChatTurnParking } = daemon.ownership;
  const { installDaemonWorktreeRowSource } = daemon.rows;
  const { createDaemonOperationService } = daemon.operations;
  await seedWorkspace(dataRoot);
  const binds: Parameters<DaemonAgentWorker['bindTurn']>[] = [];
  const ends = new Map<string, () => void>();
  let composed: DaemonChatTurnAttempts | undefined;
  const handoffs = createDaemonChatTurnHandoffs({
    worker: () => ({
      bindTurn: (...args): ReturnType<DaemonAgentWorker['bindTurn']> => {
        binds.push(args);
        return Promise.resolve({
          consume: () => Promise.resolve('accepted' as const),
          revoke: () => ({ consumed: false }),
          // The run ends only when the test finishes it.
          result: new Promise((done) => {
            ends.set(args[0].turnId, () =>
              done({
                turnRunId: args[0].turnRunId,
                status: 'completed',
                eventCount: 0,
              }),
            );
          }),
        });
      },
    }),
    chatStateRevision: () => 0,
  });
  const releaseRows = installDaemonWorktreeRowSource(dataRoot);
  const ops = createDaemonOperationService({
    dataRoot,
    ownership: LEDGER_DAEMON_ROWS,
  });
  const host = composeDaemonChatHost(
    {
      canonicalDataRoot: dataRoot,
      ownership: ALL_DAEMON_ROWS,
      operations: ops,
    },
    {
      ...DAEMON_CHAT_HOST_SEAMS,
      repositoryOptions: { now: () => NOW },
      // As daemon.ts composes it, with the real hand-off and builder.
      turnAttemptsFrom: ({
        getRepository,
        ownership,
        getTurns,
      }): DaemonChatTurnAttempts =>
        (composed = createDaemonChatTurnAttempts({
          getRepository,
          ...daemonChatTurnParking(ownership),
          modelPolicy: () => Promise.resolve('allowed'),
          // CAN-6995 G2-b: main's default for a launch that names no model.
          modelDefault: (): Promise<string> =>
            Promise.resolve('main-default-model'),
          endTurn: createDaemonChatTurnEnd(() => NOW),
          // L0's layer 4 (native_auth) is #12932's: its credential fact is
          // composed proven here, as the launch goldens compose it.
          facts: {
            noSecrets: ({ attemptRef }) =>
              Promise.resolve({
                attemptRef,
                current: 'absent',
                allChats: 'absent',
                files: 'absent',
                ambient: 'absent',
              }),
            ambient: ({ attemptRef }) =>
              Promise.resolve({ attemptRef, ambientTurn: 'no' }),
            credential: ({ attemptRef }) =>
              Promise.resolve({
                attemptRef,
                defaultProfile: true,
                equivalentCredentials: true,
              }),
          },
          fileRoots: {
            resolveFileRoot: (_scope, id) =>
              id === 'root-a' ? worktree : null,
            resolveAttachmentsRoot: () => Promise.resolve(attachments),
          },
          handoff: handoffs.handoff({ getRepository, ownership, getTurns }),
          // As daemon.ts wires it: a launch behind a held foreground parks.
          foregroundBlocker: handoffs.foreground(ownership).blocker,
        })),
    },
  );
  const handler = (name: string): Handler => {
    const found = host.modules
      ?.map(
        (candidate) =>
          (
            candidate.handlers.instructions as Record<
              string,
              Handler | undefined
            >
          )[name],
      )
      .find((each) => each !== undefined);
    if (!found) throw new Error(`No handler for ${name}`);
    return found;
  };
  const signal = new AbortController().signal;
  // Main's chat messaging route, on the daemon route, over the real daemon
  // send; the in-process body is never reached here.
  const messaging = routeChatMessagingInstructions(
    {
      'core.chat.message.send': () =>
        Promise.reject(new Error('The in-process send must not run')),
    },
    (_scope, work) => work(),
    {
      route: () => 'daemon',
      platform: () => 'win32',
      daemon: {
        send: (params, attempt, _signal, metadata) => {
          attempt.markReached();
          attempt.markDispatched();
          return handler('core.chat.message.send')(
            params,
            daemonContext(metadata?.idempotencyKey ?? params.commandId, true),
          ) as never;
        },
      },
    },
  );
  try {
    await host.service.start?.(signal);
    const repository = host.repository();
    if (!repository) throw new Error('Expected a repository');
    await repository.transact(
      SCOPE,
      [
        {
          type: 'tab.created',
          tab: {
            id: CHAT_ID,
            title: 'Host send chat',
            createdAt: '2026-12-21T00:00:00.000Z',
            messages: [],
            providerType: 'codex',
          },
        },
      ],
      { source: 'automation', mutationId: 'seed-host-send' },
    );
    await run({
      dispatch: async (params, caller) =>
        await messaging['core.chat.message.send'](
          params as never,
          mainContext(caller, String(params.commandId)),
        ),
      setRunning: async (running) => {
        await repository.transactWith(
          SCOPE,
          (current) => [
            {
              type: 'runtime.patched',
              chatId: CHAT_ID,
              runtime: {
                ...(current.runtimeByChatId[CHAT_ID] ?? {
                  queuedMessageIds: [],
                }),
                status: running ? 'streaming' : 'idle',
                ...(running
                  ? {
                      activeTurn: {
                        userMessageId: 'msg-running',
                        startedAt: NOW,
                      },
                    }
                  : { activeTurn: undefined }),
              },
            },
          ],
          { source: 'automation', chatIds: [CHAT_ID] },
        );
      },
      finish: (messageId) => {
        ends.get(messageId)?.();
      },
      launchQueued: async (messageId) => {
        const record = new daemon.ports.ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts(SCOPE),
          0,
        ).forMessage(CHAT_ID, messageId);
        if (!record?.queueEntryId || !composed)
          throw new Error(`Expected a parked row for ${messageId}`);
        return composed.launchQueued(
          {
            scope: SCOPE,
            chatId: CHAT_ID,
            messageId,
            eventNamespace: 'initial',
            admissionGeneration: record.admissionGeneration,
          },
          record.queueEntryId,
        );
      },
      binds,
      route: (req, options = {}) =>
        routeChatSendToDaemon(req, {
          caller: () => options.caller ?? featureCaller('usage-resume'),
          // As production: main's dispatcher through its chat messaging
          // route, on main's proven peer session to the daemon.
          send: async (params, { caller, metadata }) =>
            (await messaging['core.chat.message.send'](
              params,
              mainContext(caller, metadata.idempotencyKey),
            )) as never,
          findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
          resolveCwd: () => worktree,
          approvalRevision: () => 0,
          route: () => 'daemon',
          platform: () => 'win32',
          writes: {
            launch: (params, attempt, _signal, metadata) => {
              attempt.markDispatched();
              return handler('core.chat.turn.launch')(
                params,
                daemonContext(
                  metadata?.idempotencyKey ?? params.launchRequestId,
                  true,
                ),
              ) as never;
            },
          },
          ...(options.trusted ? { trustedHostSend: options.trusted } : {}),
        }),
      call: (name, params, provenPeer) =>
        handler(name)(
          params,
          daemonContext(
            (params as { commandId?: string }).commandId ?? name,
            provenPeer,
          ),
        ),
      revision: () => repository.getRevision(SCOPE),
      message: async (id) => {
        const state = await repository.getState(SCOPE, { chatIds: [CHAT_ID] });
        const tab = state.tabsFile.tabs.find((each) => each.id === CHAT_ID);
        const found = tab?.messages.find((each) => each.id === id);
        return found ? { ...found } : null;
      },
    });
  } finally {
    // As the daemon chat suites tear their host down.
    await host.service.stop?.[5]?.(signal);
    ops.close();
    releaseRows();
    await rm(dataRoot, { recursive: true, force: true });
  }
}

const request = (
  userMessageId: string,
  extra: Partial<ChatSendMessageRequest> = {},
): ChatSendMessageRequest => ({
  projectId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
  chatId: CHAT_ID,
  userMessageId,
  text: `Prompt ${userMessageId}`,
  providerType: 'codex',
  initiationSource: 'automation',
  ...extra,
});

async function boundTurn(
  binds: Harness['binds'],
  messageId: string,
): Promise<WorkerAgentTurnRunParams> {
  for (let tries = 0; tries < 250; tries += 1) {
    const found = binds.find(([params]) => params.turnId === messageId);
    if (found) return found[0];
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Expected a launched turn for ${messageId}`);
}

async function refusal(promise: Promise<unknown>): Promise<{
  readonly kind: string;
  readonly details?: Record<string, unknown>;
}> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(CanopyOperationError);
  return (error as CanopyOperationError).payload as never;
}

export function registerDaemonHostSendRouteSuite(): void {
  describe("main's own chat sends reach core-daemon and launch a turn over the real route (CAN-9908 L2 host sends)", () => {
    it('a usage-limit Resume commits as an auto resume, launches its turn, and its retry under the same message id never sends twice', async () => {
      await withHostSendHarness(async ({ route, binds, message }) => {
        const resume = request('m-resume', {
          autoResume: { reason: 'usage_limit', resendsUserMessage: false },
          resumesInterruptedTurn: true,
        });
        const trusted: TrustedHostSend = {
          feature: 'usage-resume',
          initiator: 'local',
          preserveUsageLimitRegistry: true,
        };
        await expect(route(resume, { trusted })).resolves.toEqual({
          disposition: 'dispatched',
        });
        const turn = await boundTurn(binds, 'm-resume');
        expect(turn.providerId).toBe('codex');
        await expect(message('m-resume')).resolves.toMatchObject({
          userMessageSource: 'auto_resume',
          autoResume: { reason: 'usage_limit', resendsUserMessage: false },
        });
        // A retried Resume under the same id replays: one message, one turn.
        await expect(route(resume, { trusted })).resolves.toEqual({
          disposition: 'already_accepted',
        });
        expect(
          binds.filter(([params]) => params.turnId === 'm-resume'),
        ).toHaveLength(1);
      });
    });

    it("a watcher delivery commits as the watcher's and its turn gets the hidden event ahead of the prompt", async () => {
      await withHostSendHarness(async ({ route, binds, message }) => {
        await expect(
          route(
            request('m-watcher', {
              watcherFired: { kind: 'CI watcher' },
              watcherDeliveryId: 'delivery-1',
              hiddenContext: {
                kind: 'canopy-watcher-event',
                text: 'Hidden CI event payload',
              },
            }),
            {
              caller: featureCaller('watcher-delivery'),
              trusted: { feature: 'watcher-delivery', initiator: 'local' },
            },
          ),
        ).resolves.toEqual({ disposition: 'dispatched' });
        const turn = await boundTurn(binds, 'm-watcher');
        expect(turn.launch?.prompt.blocks).toEqual([
          { type: 'text', text: 'Hidden CI event payload' },
          { type: 'text', text: 'Prompt m-watcher' },
        ]);
        const stored = await message('m-watcher');
        expect(stored).toMatchObject({
          userMessageSource: 'watcher',
          watcherFired: { kind: 'CI watcher' },
        });
        // Provider-only: the event never reaches the transcript.
        expect(JSON.stringify(stored)).not.toContain('Hidden CI event payload');
      });
    });

    it("a delegate's request commits with its managed delegate sender and launches its parent's turn", async () => {
      await withHostSendHarness(async ({ route, binds, message }) => {
        await expect(
          route(
            request('m-delegate', {
              agentSent: {
                kind: 'managed_delegate',
                delegationId: 'delegation-1',
                title: 'Fix the flaky test',
              },
              internalRow: {
                kind: 'delegation-request',
                delegationId: 'delegation-1',
                displayLine: 'Delegate asks for guidance',
              },
              managedDelegationDeliveryId: 'm-delegate',
            }),
            {
              caller: featureCaller('delegation'),
              trusted: { feature: 'delegation', initiator: 'local' },
            },
          ),
        ).resolves.toEqual({ disposition: 'dispatched' });
        await boundTurn(binds, 'm-delegate');
        await expect(message('m-delegate')).resolves.toMatchObject({
          agentSent: { kind: 'managed_delegate', delegationId: 'delegation-1' },
        });
      });
    });

    it.each([
      ['an automation source', { initiationSource: 'automation' as const }],
      [
        'hidden context',
        {
          initiationSource: 'user' as const,
          hiddenContext: {
            kind: 'canopy-watcher-event' as const,
            text: 'Injected',
          },
        },
      ],
      [
        'an internal row',
        {
          initiationSource: 'user' as const,
          internalRow: {
            kind: 'delegation-request' as const,
            delegationId: 'd-1',
            displayLine: 'Injected',
          },
        },
      ],
      [
        'an agent sender',
        {
          initiationSource: 'user' as const,
          agentSent: {
            kind: 'managed_delegate' as const,
            delegationId: 'd-1',
            title: 'Injected',
          },
        },
      ],
      [
        'an auto resume',
        {
          initiationSource: 'user' as const,
          autoResume: {
            reason: 'usage_limit' as const,
            resendsUserMessage: false,
          },
        },
      ],
    ])(
      "a window's send carrying %s is refused typed and nothing is committed",
      async (_label, extra) => {
        await withHostSendHarness(async ({ route, binds, revision }) => {
          const before = await revision();
          await expect(
            refusal(
              route(request('m-window', extra), { caller: WINDOW_CALLER }),
            ),
          ).resolves.toMatchObject({
            kind: 'capability_unavailable',
            details: { reason: 'host_send_untrusted' },
          });
          expect(await revision()).toBe(before);
          expect(binds).toHaveLength(0);
        });
      },
    );

    it("a trusted host send under another feature's caller, a Remote Control bridge or a wire caller without the proven peer is refused typed", async () => {
      await withHostSendHarness(async ({ route, call, binds, revision }) => {
        const before = await revision();
        const watcher = request('m-wrong', {
          hiddenContext: { kind: 'canopy-watcher-event', text: 'Injected' },
        });
        // Main's wiring for one feature, but another feature's caller.
        await expect(
          refusal(
            route(watcher, {
              caller: featureCaller('usage-resume'),
              trusted: { feature: 'watcher-delivery', initiator: 'local' },
            }),
          ),
        ).resolves.toMatchObject({
          details: { reason: 'host_send_untrusted' },
        });
        // A Remote Control bridge (another device's principal on its
        // bridge client) is never main's own caller.
        await expect(
          refusal(
            route(watcher, {
              caller: {
                ...featureCaller('watcher-delivery'),
                principalId: 'remote-device:controller-1',
                clientInstanceId: 'remote-bridge:3',
              },
              trusted: { feature: 'watcher-delivery', initiator: 'local' },
            }),
          ),
        ).resolves.toMatchObject({
          details: { reason: 'remote_authorization_unbound' },
        });
        // A Resume pressed on another device is refused, never sent as local.
        await expect(
          refusal(
            route(watcher, {
              caller: featureCaller('watcher-delivery'),
              trusted: { feature: 'watcher-delivery', initiator: 'remote' },
            }),
          ),
        ).resolves.toMatchObject({
          details: { reason: 'remote_host_send_unwired' },
        });
        // The daemon refuses main's facts from any caller but its proven peer
        // (Remote Control, Portal, MCP, CLI and other wire clients).
        await expect(
          call(
            'core.chat.message.send',
            {
              scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
              commandId: 'wire-host-send',
              chatId: CHAT_ID,
              messageId: 'm-wire',
              text: 'Injected',
              hostSend: {
                feature: 'watcher-delivery',
                hiddenContext: {
                  kind: 'canopy-watcher-event',
                  text: 'Injected',
                },
              },
              _meta: { idempotencyKey: 'wire-host-send' },
            },
            false,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: { reason: 'host_send_untrusted' },
          },
        });
        expect(await revision()).toBe(before);
        expect(binds).toHaveLength(0);
      });
    });

    it("a window, renderer relay or main feature caller dispatching hostSend through main's messaging route is refused typed, never relayed on main's peer", async () => {
      await withHostSendHarness(async ({ dispatch, binds, revision }) => {
        const before = await revision();
        const forged = (commandId: string): Record<string, unknown> => ({
          scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
          commandId,
          chatId: CHAT_ID,
          messageId: `m-${commandId}`,
          text: 'Injected',
          hostSend: {
            feature: 'watcher-delivery',
            hiddenContext: { kind: 'canopy-watcher-event', text: 'Injected' },
            agentSent: {
              kind: 'managed_delegate',
              delegationId: 'd-forged',
              title: 'Impersonated delegate',
            },
          },
          _meta: { idempotencyKey: commandId },
        });
        // Outside main's own trusted host send, even its feature's caller.
        for (const [id, caller] of [
          ['forged-relay', RELAY_CALLER],
          ['forged-window', WINDOW_CALLER],
          ['forged-feature', featureCaller('watcher-delivery')],
        ] as const)
          await expect(dispatch(forged(id), caller)).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: { reason: 'host_send_untrusted' },
            },
          });
        expect(await revision()).toBe(before);
        expect(binds).toHaveLength(0);
      });
    });

    it("a delegate's request to a chat whose turn runs is refused typed, never queued for a drain that cannot recheck its delivery", async () => {
      await withHostSendHarness(
        async ({ route, setRunning, binds, revision }) => {
          await setRunning(true);
          const before = await revision();
          await expect(
            refusal(
              route(
                request('m-delegate-busy', {
                  agentSent: {
                    kind: 'managed_delegate',
                    delegationId: 'delegation-2',
                    title: 'Busy parent',
                  },
                  managedDelegationDeliveryId: 'm-delegate-busy',
                }),
                {
                  caller: featureCaller('delegation'),
                  trusted: { feature: 'delegation', initiator: 'local' },
                },
              ),
            ),
          ).resolves.toMatchObject({
            details: { reason: 'delegate_request_queue_unserved' },
          });
          expect(await revision()).toBe(before);
          expect(binds).toHaveLength(0);
          // Nor while another daemon turn holds the chat's foreground.
          await setRunning(false);
          const trusted: TrustedHostSend = {
            feature: 'delegation',
            initiator: 'local',
          };
          const caller = featureCaller('delegation');
          await route(request('m-holder'), { caller, trusted });
          await boundTurn(binds, 'm-holder');
          const held = await revision();
          await expect(
            refusal(
              route(
                request('m-delegate-held', {
                  agentSent: {
                    kind: 'managed_delegate',
                    delegationId: 'delegation-3',
                    title: 'Held parent',
                  },
                }),
                { caller, trusted },
              ),
            ),
          ).resolves.toMatchObject({
            details: { reason: 'delegate_request_queue_unserved' },
          });
          expect(await revision()).toBe(held);
        },
      );
    });

    it('a watcher delivery parked behind a running turn keeps its hidden event through the queue drain', async () => {
      await withHostSendHarness(
        async ({ route, finish, launchQueued, binds, message }) => {
          const trusted: TrustedHostSend = {
            feature: 'watcher-delivery',
            initiator: 'local',
          };
          const caller = featureCaller('watcher-delivery');
          // A first turn runs on the daemon and holds the chat.
          await expect(
            route(request('m-first'), { caller, trusted }),
          ).resolves.toEqual({ disposition: 'dispatched' });
          await boundTurn(binds, 'm-first');
          await expect(
            route(
              request('m-watcher-queued', {
                watcherFired: { kind: 'CI watcher' },
                hiddenContext: {
                  kind: 'canopy-watcher-event',
                  text: 'Queued CI event payload',
                },
              }),
              { caller, trusted },
            ),
          ).resolves.toEqual({ disposition: 'dispatched' });
          // Parked behind the running turn: not launched yet.
          expect(
            binds.some(([params]) => params.turnId === 'm-watcher-queued'),
          ).toBe(false);
          finish('m-first');
          // The queue drains the parked row once the chat is free.
          await expect(launchQueued('m-watcher-queued')).resolves.toMatchObject(
            { disposition: 'accepted' },
          );
          const turn = await boundTurn(binds, 'm-watcher-queued');
          expect(turn.launch?.prompt.blocks).toEqual([
            { type: 'text', text: 'Queued CI event payload' },
            { type: 'text', text: 'Prompt m-watcher-queued' },
          ]);
          await expect(message('m-watcher-queued')).resolves.not.toBeNull();
        },
      );
    });

    it('a Resume bound to an account-proxy connection is refused typed, never launched on native billing', async () => {
      await withHostSendHarness(async ({ route, binds, revision }) => {
        const before = await revision();
        await expect(
          refusal(
            route(
              request('m-proxy', {
                autoResume: {
                  reason: 'usage_limit',
                  resendsUserMessage: false,
                },
              }),
              {
                trusted: {
                  feature: 'usage-resume',
                  initiator: 'local',
                  requiredAccountProxyConnectionId: 'proxy-1',
                },
              },
            ),
          ),
        ).resolves.toMatchObject({
          kind: 'capability_unavailable',
          details: { reason: 'account_proxy_unwired' },
        });
        expect(await revision()).toBe(before);
        expect(binds).toHaveLength(0);
      });
    });
  });
}
