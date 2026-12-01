jest.mock(
  '@/lib/prisma',
  () =>
    jest.requireActual<typeof import('./helpers/agent-action-db-fake')>(
      './helpers/agent-action-db-fake',
    ).prismaModule,
);

import {
  createInMemoryAgentMemoryPort,
  createLimitCommitFailures,
  createWriteHolds,
  runAgentActionConformance,
  createReferenceDelegationBackend,
  runDelegatedChildConformance,
  loadConformanceWorld,
  runManagedDelegationConformance,
  type AgentConformanceHost,
} from '@canopy/agent-actions/conformance';
import type { DelegatedChildGrant } from '@canopy/agent-actions';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { WebAgentActionHost } from '../host-context';
import { webAgentActionCall } from '../host-context';
import { WEB_AGENT_ACTION_CAPABILITIES } from '../web-capabilities';
import { createWebEnvironmentPort } from '../web-environment-port';
import { createWebFeedPort } from '../web-feed-port';
import { createWebSettingsPort } from '../web-settings-port';
import { createWebAgentActionSurface } from '../web-host';
import { createWebLimitsPort } from '../web-limits-port';
import { createWebManagedDelegationPort } from '../web-managed-delegation-port';
import { createWebProjectWrites } from '../web-project-write-port';
import { createWebPullRequestStatusPort } from '../web-pull-request-status-port';
import { createCloudPullRequestStatusReader } from '@/lib/cloud/cloud-pull-request-status';
import { createWebTranscriptReadPort } from '../web-transcript-read-port';
import {
  createWebAgentActionReceipts,
  receiptPostOutcomes,
} from '../web-receipt-store';
import {
  apiUser,
  createFakeBackend,
  createFakeFeedLedger,
  createFakeDelegationWebCore,
  createFakeSettingsGateways,
  createFakeGitHub,
  createFakeTranscriptSource,
  createFakeWatcherPort,
  webHost,
} from './fixtures';
import { agentActionDb } from './helpers/agent-action-db-fake';

const DEFAULT_ACTOR = 'conformance-actor';

/** A live Cowork project of the caller's owner, for the creation limits. */
const CREATION_PROJECT: CloudWorkspaceSummary = {
  externalId: '7d1f3c2a-5b4e-4c6d-8e9f-0a1b2c3d4e5f',
  name: 'Conformance creations',
  description: null,
  color: null,
  coreSandboxId: null,
  createdAtMs: 0,
  retainedChatCount: 0,
  deletionRetentionDays: 30,
  ownerOrganizationId: null,
  chats: [],
};

runAgentActionConformance<WebAgentActionHost>(
  { describe, it },
  (world): AgentConformanceHost<WebAgentActionHost> => {
    agentActionDb.reset();
    // The owner belongs to the world's organizations, which settings links
    // may name (CAN-6315).
    const memberships = world.organizations.map(
      (organization) => organization.organizationId,
    );
    const host = webHost(world, {
      user: apiUser({ organizationExternalIds: memberships }),
    });
    // A cloud actor is a chat owner: each conformance actor is its own user.
    const users = new Map<string, number>([[DEFAULT_ACTOR, host.user.id]]);
    const hostFor = (
      actorKey: string,
      callingChatId: string | undefined,
    ): WebAgentActionHost => {
      let userId = users.get(actorKey);
      if (userId === undefined) {
        userId = host.user.id + users.size;
        users.set(actorKey, userId);
      }
      const calling =
        callingChatId === undefined
          ? undefined
          : world.chats.find((chat) => chat.chatId === callingChatId);
      if (callingChatId !== undefined && !calling) {
        throw new Error(`Unknown calling chat ${callingChatId}.`);
      }
      if (userId === host.user.id && !calling) return host;
      // The trusted scope is the calling chat's own workspace and task.
      const scope = calling
        ? {
            workspaceId: world.workspace.workspaceId,
            worktreeId: calling.worktreeId,
            chatId: calling.chatId,
          }
        : host.scope;
      return webHost(world, {
        user: apiUser({ id: userId, organizationExternalIds: memberships }),
        scope,
        chat: { ...host.chat, chatId: scope.chatId },
      });
    };
    const backend = createFakeBackend(world);
    let startedTurns = 0;
    const watchers = createFakeWatcherPort({
      turnFinished: (clientRequestId) => backend.turnFinished(clientRequestId),
      projectChat: (address) => backend.projectChat(address),
      projectScope: (scope) => backend.projectScope(scope),
      now: () => agentActionDb.clock.now,
    });
    const transcripts = createFakeTranscriptSource(world, backend);
    const holds = createWriteHolds();
    const commitFailures = createLimitCommitFailures();
    const now = (): Date => new Date(agentActionDb.clock.now);
    const github = createFakeGitHub(world);
    const feed = createFakeFeedLedger();
    const limits = commitFailures.wrap(
      createWebLimitsPort({
        userId: host.user.id,
        now,
      }),
    );
    const receipts = createWebAgentActionReceipts({ now });
    const surface = createWebAgentActionSurface({
      backend,
      environment: holds.wrap(
        createWebEnvironmentPort(backend, undefined, receiptPostOutcomes),
      ),
      transcripts: createWebTranscriptReadPort(transcripts.source),
      postOutcomes: receiptPostOutcomes,
      limits,
      receipts,
      // The cloud project actions accept only UUID ids, so the limit cases
      // create their tasks in one live project that resolves to the seeded
      // backend.
      projectWrites: createWebProjectWrites({
        backend,
        receipts,
        limits,
        watchers,
        keepReservation: () => Promise.resolve(),
        source: {
          listProjects: () => Promise.resolve([CREATION_PROJECT]),
        },
        now,
      }),
      watchers,
      brand: world.brand,
      pullRequestStatus: createWebPullRequestStatusPort(
        createCloudPullRequestStatusReader({
          openGitHub: github.openGitHub,
          now: () => agentActionDb.clock.now,
        }),
        () => true,
      ),
      // The web memory port reads Postgres; the suite runs the surface's
      // memory tools over the kit's in-memory synced user memory.
      memory: createInMemoryAgentMemoryPort(),
      feed: createWebFeedPort(feed.ledger),
      // Settings links and gateway reads (CAN-6315) over the hosted reads'
      // fake; the port has no gateway write to make.
      settings: createWebSettingsPort({
        aiGateway: true,
        gateways: createFakeSettingsGateways(world),
        origin: () => 'https://app.example',
      }),
      // The world's chat may delegate (CAN-6301), over the delegation web
      // core the port calls in process.
      managedDelegation: {
        parentTools: true,
        requestSteering: false,
        port: createWebManagedDelegationPort(
          createFakeDelegationWebCore(createReferenceDelegationBackend().port),
        ),
      },
    });
    return {
      surface,
      capabilities: WEB_AGENT_ACTION_CAPABILITIES,
      creationProjectId: CREATION_PROJECT.externalId,
      control: {
        ...backend.control,
        transcriptReadCount: (): number =>
          backend.control.transcriptReadCount() + transcripts.readCount(),
        pullRequestReadCount: (): number => github.readCount(),
        feedWriteCount: (): number => feed.writeCount(),
        gatewayWriteCount: (): number => 0,
        disconnectGitHub: (): Promise<void> => {
          github.disconnect();
          return Promise.resolve();
        },
        advanceClock: (ms): Promise<void> => {
          agentActionDb.clock.now += ms;
          return Promise.resolve();
        },
        holdNextChatStart: () => holds.holdNextChatStart(),
        holdNextMessagePost: () => holds.holdNextMessagePost(),
        failNextLimitCommit: (): Promise<void> => {
          commitFailures.failNextCommit();
          return Promise.resolve();
        },
        completeTurn: (chatId): Promise<readonly string[]> => {
          const finished = backend.finishTurn(chatId);
          return Promise.resolve(
            finished === undefined ? [] : watchers.fire(chatId, finished),
          );
        },
        firedWatchers: (): Promise<readonly string[]> =>
          Promise.resolve([...watchers.firedLog]),
        fireDueWakeups: (): Promise<readonly string[]> =>
          Promise.resolve(watchers.fireDueWakeups()),
        // chat.get and chat.send_message are retired, and the cloud project
        // actions cannot address the seeded (non-UUID) chats.
        chatState: async (chatId) =>
          (await backend.findChat(host, chatId))?.state ?? null,
        startTurn: async (chatId, text) => {
          startedTurns += 1;
          await backend.postMessage(
            host,
            {
              chatId,
              text,
              fromCallingChat: true,
              clientRequestId: `conformance-started-turn-${String(startedTurns)}`,
            },
            () => undefined,
          );
        },
        startProjectChat: (taskId) => {
          const address = backend.startPersonChat(taskId);
          return Promise.resolve({
            address,
            firedWatchers: watchers.chatStarted(address),
          });
        },
      },
      call: (identity) => {
        const { turnKey, ...call } = webAgentActionCall(
          hostFor(identity.actorKey, identity.callingChatId),
          { turnKey: identity.turnKey ?? '', toolUseId: identity.toolUseId },
        );
        // A call without a turn carries no turn key at all.
        return identity.turnKey === undefined ? call : { ...call, turnKey };
      },
    };
  },
);

// CAN-6302: a managed delegation child gets the cloud surface narrowed to
// its grant, over the same backend, so refused calls must leave no write.
runDelegatedChildConformance<WebAgentActionHost>({ describe, it }, (world) => {
  agentActionDb.reset();
  const host = webHost(world);
  const backend = createFakeBackend(world);
  let controls = 0;
  const counted: typeof backend = {
    ...backend,
    stopTurns: (caller, input) => {
      controls += 1;
      return backend.stopTurns(caller, input);
    },
    archiveChat: (caller, chatId) => {
      controls += 1;
      return backend.archiveChat(caller, chatId);
    },
  };
  const watchers = createFakeWatcherPort({
    turnFinished: (clientRequestId) => backend.turnFinished(clientRequestId),
    now: () => agentActionDb.clock.now,
  });
  const memory = createInMemoryAgentMemoryPort<WebAgentActionHost>();
  const feed = createFakeFeedLedger();
  const surface = (
    grant?: DelegatedChildGrant,
  ): ReturnType<typeof createWebAgentActionSurface> =>
    createWebAgentActionSurface({
      backend: counted,
      transcripts: createWebTranscriptReadPort(
        createFakeTranscriptSource(world, backend).source,
      ),
      postOutcomes: receiptPostOutcomes,
      limits: createWebLimitsPort({ userId: host.user.id }),
      receipts: createWebAgentActionReceipts(),
      watchers,
      brand: world.brand,
      memory,
      feed: createWebFeedPort(feed.ledger),
      settings: createWebSettingsPort({
        aiGateway: true,
        gateways: createFakeSettingsGateways(world),
        origin: () => 'https://app.example',
      }),
      ...(grant === undefined ? {} : { delegatedChild: grant }),
      managedDelegation: {
        parentTools: grant === undefined || grant.nestedAllowed,
        requestSteering: grant !== undefined,
        port: createWebManagedDelegationPort(
          createFakeDelegationWebCore(createReferenceDelegationBackend().port),
        ),
      },
    });
  return {
    root: surface(),
    child: (grant) => surface(grant),
    call: (identity) =>
      webAgentActionCall(host, {
        ...(identity.turnKey === undefined
          ? {}
          : { turnKey: identity.turnKey }),
        ...(identity.toolUseId === undefined
          ? {}
          : { toolUseId: identity.toolUseId }),
      }),
    writeCount: () =>
      backend.creates.length +
      backend.posts.length +
      backend.forks.length +
      controls +
      memory.saveCount() +
      feed.writeCount(),
  };
});

// CAN-6301: the delegation tools over the cloud port, which runs the
// `core.managedDelegation.*` web core operations in process; here a fake web
// core answers them from the suite's in-memory delegations.
runManagedDelegationConformance<WebAgentActionHost>(
  { describe, it },
  (world) => {
    agentActionDb.reset();
    const host = webHost(loadConformanceWorld());
    const backend = createReferenceDelegationBackend(world);
    const surface = (role: 'parent' | 'delegate') =>
      createWebAgentActionSurface({
        backend: createFakeBackend(loadConformanceWorld()),
        postOutcomes: receiptPostOutcomes,
        limits: createWebLimitsPort({ userId: host.user.id }),
        receipts: createWebAgentActionReceipts(),
        watchers: createFakeWatcherPort({ now: () => agentActionDb.clock.now }),
        brand: host.brand,
        ...(role === 'delegate'
          ? {
              delegatedChild: {
                writeGrant: 'read_only' as const,
                nestedAllowed: false,
              },
            }
          : {}),
        managedDelegation: {
          parentTools: role === 'parent',
          requestSteering: role === 'delegate',
          port: createWebManagedDelegationPort(
            createFakeDelegationWebCore(backend.port),
          ),
        },
      });
    return {
      parent: surface('parent'),
      delegate: surface('delegate'),
      // Core names the running turn after the chat's session, and a
      // conversation (protocol 2) turn by its inference run's source key.
      call: (identity) =>
        webAgentActionCall(host, {
          ...(identity.turnKey === undefined
            ? {}
            : {
                turnKey: `${host.chat.coreAgentSessionId}:conversation-turn:${identity.turnKey}:generation:1`,
              }),
          ...(identity.toolUseId === undefined
            ? {}
            : { toolUseId: identity.toolUseId }),
        }),
      writes: backend.writes,
      spawns: backend.spawns,
    };
  },
);
