import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CLOUD_MODEL_UNCONFIRMED_CODE,
  CORE_INSTRUCTION_DEFINITIONS,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_START_UNCERTAIN,
  createCloudPipelineRunSession,
  launchCloudPipelineRun,
  type CloudRunControlKeys,
} from '@canopy/app-state/cloud-pipeline-runs';
import {
  isUnknownKeyedWriteOutcome,
  KEYED_WRITE_OUTCOME_SHAPES,
} from '@canopy/app-state/core-cowork';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeSummary,
  webCoreTestSession,
} from '@/lib/web-core/__tests__/outcome';
import { getWebCoreWorktree } from '@/lib/web-core/workspaces';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  ConversationCommandRecoveredError,
  createConversationV2Store,
} from '@/lib/cloud-client/session-v2/store';
import {
  createConversationV2Persistence,
  type ConversationV2CacheRecord,
  type ConversationV2Persistence,
} from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import {
  ConversationTransportError,
  conversationRequestBound,
  type ConversationBinding,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import {
  createConversationV2FailureTracker,
  deliveryFailureNotice,
  QUEUE_COMMAND_UNCONFIRMED_NOTICE,
  QUEUE_EDIT_UNCONFIRMED_NOTICE,
  QUEUE_EDIT_UNREAD_NOTICE,
  queueCommandFailureNotice,
  SEND_MAY_HAVE_SENT_NOTICE,
} from '@/lib/cloud-client/session-v2/send-failure-notices';
import {
  CloudRequestError,
  GENERIC_FAILURE_MESSAGE,
} from '../cloud-request-error';
import { readChatSummary } from '../use-cloud-workspaces';
import { cloudItemGroupStateSchema } from '@/lib/cloud/cloud-item-group-contract';
import {
  changeArchivedOverWebCore,
  listArchivedOverWebCore,
} from '../archived/web-core-archive';
import {
  archiveWorktreeOverWebCore,
  createChat,
  forkChat,
  interruptTurnOverWebCore,
  keyedParams,
  runSetupOverWebCore,
  savePluginSelectionsOverWebCore,
  saveWorkspaceSettingsEdit,
  saveWorkspaceSettingsOverWebCore,
  savesWorkspaceSettingsOverWebCore,
  setChatAutoModelOverWebCore,
  closeChatOverWebCore,
  servesChatModelClear,
  servesTabClose,
  setChatModelOverWebCore,
  SETUP_EARLY_READ_MS,
  stopSetupOverWebCore,
  updateWorktreeOverWebCore,
  webCoreRequest,
  withdrawFirstMessageOverWebCore,
  WorkspaceSettingsSaveError,
} from '../web-core-requests';
import {
  RECIPIENT_QUEUE_REFUSAL,
  webCoreQueueRoute,
} from '../web-core-queue-route';
import { webCoreCommandScope } from '../web-core-cloud-chat-thread';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { QUEUED_EDIT_HOLD_REJECTIONS } from '@/lib/cloud/queued-edit-hold-rejections';
import {
  createConversationV2QueueCommands,
  projectConversationV2QueuedMessages,
  queueCommandStateOf,
} from '../conversation-v2-host-commands';
import { answerOfMeter, createAnswerRecorder } from '../answer-recorder';
import { createTurnEndGate } from '../turn-end-gate';
import type { WebCoreQueue } from '@/lib/cloud-client/conversation-host-binding';
import type { ConversationCommandInput } from '@/lib/cloud/conversation-v2-wire';
import {
  initialConversationV2State,
  reduceConversationV2,
} from '@/lib/cloud-client/session-v2/reducer';

// The cloud project and worktree actions /chat sends over the web core
// connection (CAN-6093): the real browser
// connection (WEB_CORE_CLIENT_DEFINITIONS, connectCanopyHttp, the client
// lease) against a test web core. The worktree each reads back comes over
// core.worktree.get too, so none calls GET /cloud/worktrees/<id>.

/** GET /cloud/worktrees/<id> calls, which the flag-on path never makes. */
const reads: string[] = [];
/** The worktrees read back over core.worktree.get. */
const gets: string[] = [];
let worktree: CloudWorktreeSummaryDto;
/** The routes' requests with a body, as sent (CAN-6924). */
const routeSends: { path: string; method?: string; body: unknown }[] = [];
/** The chat a `/cloud/chats` route answers (CAN-6924). */
let routeChat: unknown;
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string, init?: RequestInit): Promise<Response> => {
    reads.push(path);
    if (typeof init?.body === 'string')
      routeSends.push({
        path,
        method: init.method,
        body: JSON.parse(init.body),
      });
    return Promise.resolve(
      Response.json(
        path.startsWith('/cloud/chats/') || path.endsWith('/chats')
          ? { chat: routeChat }
          : { worktree: JSON.parse(JSON.stringify(worktree)) },
      ),
    );
  },
}));

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const REPOSITORY = '44444444-4444-4444-8444-444444444444';
const COMMAND_RESULT = {
  worktreeId: WORKTREE,
  workspaceId: PROJECT,
  name: 'feature',
  state: 'ready',
  revision: 8,
  baseBranch: 'main',
  branch: 'feature',
  createdAt: '2026-11-01T00:00:00.000Z',
};

/** A Trash worktree as the web core lists it, with its own ids in `scope`. */
const CONTAINER = {
  archiveId: `worktree:${WORKTREE}`,
  kind: 'worktree',
  workspaceId: PROJECT,
  workspaceName: 'Website',
  revision: 3,
  name: 'feature',
  branchName: null,
  archivedAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2026-11-08T00:00:00.000Z',
  locked: false,
  lockedAt: null,
  chatCount: 0,
  archivedChatCount: 0,
  executionCount: 0,
  partiallyRestored: false,
  checkpointUnavailable: false,
  scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
} as const;

/** `core.workspace.update`'s answer: the project as its read projects it. */
const SETTINGS_PROJECT = {
  workspaceId: PROJECT,
  name: 'Website',
  kind: 'cowork',
  repositorySources: [],
  settings: {},
  revision: 4,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-12T00:00:00.000Z',
};

const CHAT = '66666666-6666-4666-8666-666666666666';
const TASK = '77777777-7777-4777-8777-777777777777';
const TURN = '88888888-8888-4888-8888-888888888888';
const MESSAGE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
/** The connection advertises core.chat.fork's revision 2 (CAN-6924). */
let advertiseForkRevision = true;
/** A fork's receipt fields beyond the command's own (CAN-6924). */
let forkAnswer: Record<string, unknown> = {};
/** The connection advertises core.chat.create's revision 2 (CAN-6924). */
let advertiseCreateRevision = true;
/** A create's receipt fields beyond the command's own (CAN-6924). */
let createAnswer: Record<string, unknown> = {};
/** The chat's model as `core.chat.update`'s set_model answers it (CAN-6092). */
let modelAnswer: unknown;
let capabilitiesAnswer: unknown;
/** The connection advertises core.chat.update's revision 2 (CAN-6092). */
let advertiseUpdateRevision = true;
/** The `core.chat.update` revision advertised; 3 serves the model clear. */
let updateRevision = 2;
/** Whether `core.chat.delete` revision 2, the tab-scoped close, is advertised. */
let advertiseDeleteRevision = false;
/** The chat's state as `core.chat.turn.cancel` answers it. */
let cancelState = 'running';
/** `core.chat.turn.cancel`'s fields beyond the chat, as a withdrawal's. */
let cancelAnswer: Record<string, unknown> = {};
/** `core.worktree.get` fails, as a read after a withdrawal can (CAN-6924). */
let worktreeGetFails = false;
/** The connection advertises the instructions save's revision 2 (CAN-6093). */
let advertiseInstructionsRevision = true;
/** What each settings operation answers beside its receipt (CAN-6093). */
let settingsWarnings: Record<string, string[]> = {};
/** The one settings operation that refuses (CAN-6093). */
let settingsRefusal: {
  method: string;
  payload: CanopyErrorPayload;
} | null = null;
/** A queued entry's receipt fields beyond the command's own (CAN-6092). */
let queueAnswer: Record<string, unknown> = {};
/** The connection advertises core.chat.message.send's revision 2 (CAN-6092). */
let advertiseSendRevision = true;
/** The send revision it advertises: 4 adds the thinking reset and uncertain retry. */
let sendRevision = 2;
/** core.chat.queue.entry.force's advertised revision: 2 adds Send now's options. */
let forceRevision: number | null = null;
/** The `core.chat.events` revision advertised; 6 names recipients' chats (CAN-6924). */
let eventsRevision: number | null = null;
/** A send's receipt fields beyond the command's own (CAN-6092). */
let sendAnswer: Record<string, unknown> = {};
/** The sends the core accepted, so a resend under its key replays. */
const sent = new Set<unknown>();
/** What `core.archive.container.list` answers. */
let listedContainers: readonly unknown[] = [CONTAINER];
/** The connection advertises core.archive.container.list revision 2 (CAN-6792). */
let advertiseArchiveListRevision = false;

const calls: { method: string; params: Record<string, unknown> }[] = [];
let refusal: CanopyErrorPayload | null = null;
/**
 * The task scope the core takes a send under, refusing any other as its
 * chat-scope check does (CAN-6924); null takes any.
 */
let currentScope: { workspaceId: string; worktreeId: string } | null = null;
/**
 * A cloud run start the test web core refuses for its models first, so the
 * Run dialog reads the model preflight next (CAN-7470).
 */
let startNeedsModels = false;
/** An answer a client can't read: no declared result field (CAN-7470). */
const GARBLED = { unexpected: 'reply' };
/** How long the core takes to answer, as a setup call waits for its run. */
let answerAfterMs = 0;
const owners: WebCoreConnection[] = [];
/** Each JSON-RPC POST as the browser sent it, then as its answer arrived. */
const posts: {
  readonly method: unknown;
  readonly event: 'sent' | 'answered';
  readonly init?: RequestInit;
}[] = [];

const rpcMethod = (init?: RequestInit): unknown => {
  if (typeof init?.body !== 'string') return undefined;
  const body: unknown = JSON.parse(init.body);
  return typeof body === 'object' && body !== null
    ? Reflect.get(body, 'method')
    : undefined;
};

function open({ down = false } = {}): WebCoreConnection {
  const core = new FakeLeaseCore();
  const handler =
    (method: string, result: unknown) =>
    (params: Record<string, unknown>): unknown => {
      calls.push({ method, params });
      const answer = (): unknown => {
        if (refusal) throw new CanonicalCoreError(refusal);
        return result;
      };
      return answerAfterMs === 0
        ? answer()
        : new Promise((resolve) => setTimeout(resolve, answerAfterMs)).then(
            answer,
          );
    };
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        // The web core's own projection, so the browser maps it back
        // exactly; never refused, as the read-back runs after a refusal.
        'core.worktree.get': (params: Record<string, unknown>) => {
          gets.push(String(params.worktreeId));
          if (worktreeGetFails)
            throw new CanonicalCoreError({
              kind: 'internal',
              message: 'The read failed.',
              retry: { kind: 'never' },
            });
          return getWebCoreWorktree(
            webCoreTestSession(1),
            { worktreeId: String(params.worktreeId) },
            {
              readListing: jest.fn(),
              readWorkspace: jest.fn(),
              listWorkspaces: jest.fn(),
              getWorktree: async () => ({
                ...worktree,
                creation: { pending: false, chat: null },
              }),
            },
          );
        },
        'core.workspace.reorder': handler('core.workspace.reorder', {
          acknowledged: true,
        }),
        'core.worktree.update': handler('core.worktree.update', COMMAND_RESULT),
        'core.worktree.archive': handler('core.worktree.archive', {
          ...COMMAND_RESULT,
          state: 'archived',
        }),
        'worker.script.execute': handler('worker.script.execute', {
          executionId: '55555555-5555-4555-8555-555555555555',
          status: 'success',
          exitCode: 0,
          timedOut: false,
          durationMs: 900,
          outputBytes: 12,
          outputTruncated: false,
          recorded: true,
        }),
        'worker.script.execution.cancel': handler(
          'worker.script.execution.cancel',
          { stopped: [] },
        ),
        // A cloud run's start, control and model preflight, each answered
        // with a result the browser's client can't read (CAN-7470).
        'core.pipeline.execution.start': (params: Record<string, unknown>) => {
          calls.push({ method: 'core.pipeline.execution.start', params });
          if (startNeedsModels)
            throw new CanonicalCoreError({
              kind: 'failed_precondition',
              code: CLOUD_MODEL_UNCONFIRMED_CODE,
              message: 'Choose cloud models for the steps that need them.',
              retry: { kind: 'never' },
            });
          return GARBLED;
        },
        'worker.pipeline.execution.retry': handler(
          'worker.pipeline.execution.retry',
          GARBLED,
        ),
        'core.pipeline.cloudModels.preflight': handler(
          'core.pipeline.cloudModels.preflight',
          GARBLED,
        ),
        // A cloud chat's Stop and model (CAN-6092).
        'core.chat.update': (params: Record<string, unknown>) =>
          handler('core.chat.update', {
            commandId: params.commandId,
            revision: 5,
            outcome: 'applied',
            entityId: CHAT,
            ...(modelAnswer === undefined ? {} : { model: modelAnswer }),
            ...(capabilitiesAnswer === undefined
              ? {}
              : { capabilities: capabilitiesAnswer }),
          })(params),
        'core.chat.delete': (params: Record<string, unknown>) =>
          handler('core.chat.delete', {
            commandId: params.commandId,
            revision: 0,
            outcome: 'applied',
            entityId: CHAT,
          })(params),
        'core.chat.turn.cancel': (params: Record<string, unknown>) =>
          handler('core.chat.turn.cancel', {
            chatId: CHAT,
            workspaceId: PROJECT,
            worktreeId: TASK,
            title: 'Chat',
            state: cancelState,
            revision: 5,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
            ...cancelAnswer,
          })(params),
        // A cloud chat's New Task and tab + (CAN-6924).
        'core.chat.create': (params: Record<string, unknown>) =>
          handler('core.chat.create', {
            commandId: params.commandId,
            revision: 0,
            outcome: 'applied',
            ...createAnswer,
          })(params),
        // A cloud chat's continue and branch fork (CAN-6924).
        'core.chat.fork': (params: Record<string, unknown>) =>
          handler('core.chat.fork', {
            commandId: params.commandId,
            revision: 0,
            outcome: 'applied',
            ...forkAnswer,
          })(params),
        // A cloud chat's sends (CAN-6092).
        'core.chat.message.send': (params: Record<string, unknown>) => {
          const scope: unknown = params.scope;
          if (
            currentScope !== null &&
            (typeof scope !== 'object' ||
              scope === null ||
              Reflect.get(scope, 'workspaceId') !== currentScope.workspaceId ||
              Reflect.get(scope, 'worktreeId') !== currentScope.worktreeId)
          ) {
            calls.push({ method: 'core.chat.message.send', params });
            throw new CanonicalCoreError({
              kind: 'not_found',
              message: 'The chat was not found.',
              retry: { kind: 'never' },
            });
          }
          const replayed = sent.has(params.commandId);
          sent.add(params.commandId);
          return handler('core.chat.message.send', {
            commandId: params.commandId,
            revision: 9,
            outcome: replayed ? 'already_applied' : 'applied',
            entityId: TURN,
            messageId: MESSAGE,
            ...sendAnswer,
          })(params);
        },
        // A cloud project's settings Save (CAN-6093), each answering its
        // warnings; the one named by `settingsRefusal` refuses instead.
        ...Object.fromEntries(
          [
            'core.workspace.cowork.update',
            'core.workspace.plugins.update',
            'core.workspace.update',
            'core.workspace.instructions.update',
          ].map((method) => [
            method,
            (params: Record<string, unknown>) => {
              calls.push({ method, params });
              if (settingsRefusal?.method === method)
                throw new CanonicalCoreError(settingsRefusal.payload);
              const warnings = settingsWarnings[method];
              const receipt =
                method === 'core.workspace.instructions.update'
                  ? {}
                  : method === 'core.workspace.update'
                    ? { ...SETTINGS_PROJECT }
                    : method === 'core.workspace.plugins.update'
                      ? { workspaceId: PROJECT, written: true }
                      : { workspaceId: PROJECT };
              return warnings === undefined
                ? receipt
                : { ...receipt, warnings };
            },
          ]),
        ),
        // A cloud chat's queued messages (CAN-6092).
        ...Object.fromEntries(
          [
            'core.chat.queue.entry.cancel',
            'core.chat.queue.entry.force',
            'core.chat.queue.entry.update',
          ].map((method) => [
            method,
            (params: Record<string, unknown>) =>
              handler(method, {
                commandId: params.commandId,
                revision: 5,
                outcome: 'applied',
                entityId: params.entryId,
                ...queueAnswer,
              })(params),
          ]),
        ),
        // The Archived and deleted page (CAN-6109).
        'core.archive.container.list': handler('core.archive.container.list', {
          workspaceId: null,
          containers: listedContainers,
        }),
        // The update answers the container at its next revision.
        'core.archive.container.update': handler(
          'core.archive.container.update',
          { container: { ...CONTAINER, revision: 4 } },
        ),
        'core.archive.container.restore': handler(
          'core.archive.container.restore',
          {
            operation: {
              operationId: 'restore-1',
              kind: 'core.archive.container.restore',
              status: 'completed',
            },
            restoredScope: { workspaceId: PROJECT, worktreeId: WORKTREE },
          },
        ),
        'core.archive.container.delete': handler(
          'core.archive.container.delete',
          { archiveId: CONTAINER.archiveId, deleted: true, revision: 3 },
        ),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.worktree.get',
            'core.workspace.reorder',
            'core.worktree.update',
            'core.worktree.archive',
            'worker.script.execute',
            'worker.script.execution.cancel',
            'core.chat.update',
            'core.chat.delete',
            'core.chat.create',
            'core.chat.fork',
            'core.chat.turn.cancel',
            'core.chat.message.send',
            'core.chat.queue.entry.cancel',
            'core.chat.queue.entry.force',
            'core.chat.queue.entry.update',
            'core.archive.container.list',
            'core.archive.container.update',
            'core.archive.container.restore',
            'core.archive.container.delete',
            'core.workspace.cowork.update',
            'core.workspace.plugins.update',
            'core.workspace.update',
            'core.workspace.instructions.update',
            'core.pipeline.execution.start',
            'worker.pipeline.execution.retry',
            'core.pipeline.cloudModels.preflight',
          ],
          events: [],
          streams: [],
          schemaRevisions: {
            ...(advertiseUpdateRevision
              ? { 'core.chat.update': updateRevision }
              : {}),
            ...(advertiseDeleteRevision ? { 'core.chat.delete': 2 } : {}),
            ...(advertiseForkRevision ? { 'core.chat.fork': 2 } : {}),
            ...(advertiseCreateRevision ? { 'core.chat.create': 2 } : {}),
            ...(advertiseSendRevision
              ? { 'core.chat.message.send': sendRevision }
              : {}),
            ...(forceRevision === null
              ? {}
              : { 'core.chat.queue.entry.force': forceRevision }),
            ...(eventsRevision === null
              ? {}
              : { 'core.chat.events': eventsRevision }),
            ...(advertiseArchiveListRevision
              ? { 'core.archive.container.list': 2 }
              : {}),
            ...(advertiseInstructionsRevision
              ? { 'core.workspace.instructions.update': 2 }
              : {}),
          },
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  // The default definitions: the operations /chat calls.
  const owner = createWebCoreConnection({
    fetch: (path, init) => {
      if (down) return Promise.reject(new TypeError('Failed to fetch'));
      const method = rpcMethod(init);
      if (method === undefined) return http.fetch(`/api${path}`, init);
      posts.push({ method, event: 'sent', init });
      return http.fetch(`/api${path}`, init).then((response) => {
        posts.push({ method, event: 'answered' });
        return response;
      });
    },
  });
  owners.push(owner);
  return owner;
}

function reach(owner: WebCoreConnection, state: string): Promise<void> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === state) return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== state) return;
      stop();
      resolve();
    });
  });
}

const reorder = (owner: WebCoreConnection): Promise<unknown> =>
  webCoreRequest(
    owner,
    'core.workspace.reorder',
    keyedParams({
      activeWorkspaceId: PROJECT,
      overWorkspaceId: OTHER,
      visibleWorkspaceIds: [PROJECT, OTHER],
    }),
  );

beforeEach(() => {
  calls.length = 0;
  currentScope = null;
  posts.length = 0;
  reads.length = 0;
  routeSends.length = 0;
  routeChat = undefined;
  advertiseForkRevision = true;
  forkAnswer = {};
  advertiseCreateRevision = true;
  createAnswer = {};
  gets.length = 0;
  refusal = null;
  startNeedsModels = false;
  answerAfterMs = 0;
  modelAnswer = undefined;
  capabilitiesAnswer = undefined;
  advertiseUpdateRevision = true;
  updateRevision = 2;
  advertiseDeleteRevision = false;
  cancelState = 'running';
  cancelAnswer = {};
  worktreeGetFails = false;
  advertiseInstructionsRevision = true;
  settingsWarnings = {};
  settingsRefusal = null;
  queueAnswer = {};
  advertiseSendRevision = true;
  sendRevision = 2;
  forceRevision = null;
  eventsRevision = null;
  sendAnswer = {};
  listedContainers = [CONTAINER];
  advertiseArchiveListRevision = false;
  sent.clear();
  worktree = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 2,
  });
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('cloud project actions over the web core (CAN-6093)', () => {
  it('reorders under a fresh key among every listed project', async () => {
    const owner = open();
    await reach(owner, 'online');
    await expect(reorder(owner)).resolves.toEqual({ acknowledged: true });
    expect(calls).toEqual([
      {
        method: 'core.workspace.reorder',
        params: {
          activeWorkspaceId: PROJECT,
          overWorkspaceId: OTHER,
          visibleWorkspaceIds: [PROJECT, OTHER],
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
    ]);
  });

  it('answers a refusal as the route error the page copy reads', async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'conflict',
      message: 'The worktree changed. Reread and retry.',
      code: 'core.workspace.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
    };
    const conflict = await reorder(owner).catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(CloudRequestError);
    expect(conflict).toMatchObject({
      status: 409,
      code: 'cloud-worktree-changed',
    });
    // The cloud's own code survives, with the route's 402 for credits.
    refusal = {
      kind: 'failed_precondition',
      message: 'Add credits to continue.',
      code: 'core.workspace.invalidState',
      details: { reason: 'insufficient_credits', cloudCode: 'cloud-credits' },
      retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
    };
    await expect(reorder(owner)).rejects.toMatchObject({
      status: 402,
      code: 'cloud-credits',
      message: 'Add credits to continue.',
    });
  });

  it("reads any uncoded refusal with REST's generic copy, as the route's flat error reads (CAN-6924)", async () => {
    const owner = open();
    await reach(owner, 'online');
    // A web core code the page has no copy for, or none at all: REST's flat
    // body shows neither its text nor a code.
    for (const code of ['core.workspace.notFound', undefined] as const) {
      refusal = {
        kind: 'not_found',
        message: 'Workspace 5678 not found for account 1234.',
        ...(code === undefined ? {} : { code }),
        retry: { kind: 'never' },
      };
      await expect(reorder(owner)).rejects.toMatchObject({
        status: 404,
        code: null,
        message: GENERIC_FAILURE_MESSAGE,
      });
    }
  });

  it('fails unavailable while offline, calling neither the core nor a route', async () => {
    const owner = open({ down: true });
    await reach(owner, 'offline');
    await expect(
      archiveWorktreeOverWebCore(owner, WORKTREE, 7),
    ).rejects.toMatchObject({ status: 503 });
    await expect(reorder(owner)).rejects.toMatchObject({ status: 503 });
    expect(calls).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('edits a repository base at the revision just read and answers the worktree read after', async () => {
    const owner = open();
    await reach(owner, 'online');
    const answer = await updateWorktreeOverWebCore(owner, WORKTREE, {
      label: 'Renamed',
      hidden: true,
      baseBranch: 'develop',
      repoId: REPOSITORY,
    });
    expect(calls).toEqual([
      {
        method: 'core.worktree.update',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          patch: {
            label: 'Renamed',
            hidden: true,
            trackedRepoBaseBranches: { [REPOSITORY]: 'develop' },
          },
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
    ]);
    expect(reads).toEqual([]);
    expect(gets).toEqual([WORKTREE, WORKTREE]);
    expect(answer.worktree.externalId).toBe(WORKTREE);
    // The root's base is the catalog's tracked base.
    calls.length = 0;
    await updateWorktreeOverWebCore(owner, WORKTREE, { baseBranch: 'main' });
    expect(calls[0]?.params.patch).toEqual({ trackedBaseBranch: 'main' });
  });

  it("keeps the cloud's code from a patch refused with the desktop's reason (CAN-9498)", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'invalid_argument',
      message: 'That branch name is not valid.',
      details: {
        reason: 'invalid-patch',
        cloudCode: 'cloud-worktree-branch-invalid',
      },
      retry: { kind: 'never' },
    };
    await expect(
      updateWorktreeOverWebCore(owner, WORKTREE, { baseBranch: 'bad..branch' }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'cloud-worktree-branch-invalid',
      message: 'That branch name is not valid.',
    });
  });

  it('archives at the aggregate revision and answers pending while the job runs', async () => {
    const owner = open();
    await reach(owner, 'online');
    worktree = { ...worktree, state: 'ARCHIVING' };
    const answer = await archiveWorktreeOverWebCore(owner, WORKTREE, 7);
    expect(calls).toEqual([
      {
        method: 'core.worktree.archive',
        params: { worktreeId: WORKTREE, expectedRevision: 7, archived: true },
      },
    ]);
    expect(answer).toEqual({
      body: {
        worktree: expect.objectContaining({ state: 'ARCHIVING' }),
        pending: true,
      },
      retryAfterSeconds: null,
    });
    expect(reads).toEqual([]);
    expect(gets).toEqual([WORKTREE]);
  });

  it('answers a checkpoint block with the blocked worktree, as the route does', async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'failed_precondition',
      message: 'The checkpoint is off for this project.',
      code: 'core.worktree.invalidState',
      details: {
        reason: 'checkpoint_blocked',
        cloudCode: 'cloud-worktree-checkpoint-disabled',
      },
      retry: { kind: 'after_refresh', resource: 'core.worktree' },
    };
    worktree = {
      ...worktree,
      state: 'ARCHIVING',
      archive: {
        attempt: 1,
        step: 'CHECKPOINT_BLOCKED',
        block: {
          code: 'cloud-worktree-checkpoint-disabled',
          repositoryId: null,
          message: 'The checkpoint is off for this project.',
          retryable: false,
          details: null,
          choices: ['discard', 'cancel'],
        },
      },
    };
    const answer = await archiveWorktreeOverWebCore(owner, WORKTREE, 7);
    expect(answer).toMatchObject({
      body: {
        pending: false,
        worktree: { archive: { step: 'CHECKPOINT_BLOCKED' } },
      },
    });
    // A stale revision stays the conflict, even when another tab's archive
    // reads back blocked meanwhile.
    refusal = {
      kind: 'conflict',
      message: 'The worktree changed. Reread and retry.',
      code: 'core.worktree.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
    };
    await expect(
      archiveWorktreeOverWebCore(owner, WORKTREE, 7),
    ).rejects.toMatchObject({ status: 409, code: 'cloud-worktree-changed' });
    // Any other refusal stays the refusal once the read-back is not blocked.
    refusal = {
      kind: 'failed_precondition',
      message: 'Archive the worktrees first.',
      code: 'core.worktree.invalidState',
      details: {
        reason: 'cloud_refused',
        cloudCode: 'cloud-worktree-archive-first',
      },
      retry: { kind: 'after_refresh', resource: 'core.worktree' },
    };
    worktree = { ...worktree, archive: null };
    const getsBefore = gets.length;
    await expect(
      archiveWorktreeOverWebCore(owner, WORKTREE, 7),
    ).rejects.toMatchObject({
      status: 409,
      code: 'cloud-worktree-archive-first',
    });
    expect(gets.length).toBe(getsBefore + 1);
    expect(reads).toEqual([]);
  });

  describe('setup scripts', () => {
    const script = () =>
      ({
        scriptKey: `workspace-repo:${REPOSITORY}:setup`,
        name: 'acme/app: Setup',
        repository: { ...worktree.repositories[0]!, externalId: REPOSITORY },
        setup: {
          status: 'failed',
          exitCode: 1,
          output: null,
          command: 'pnpm i',
        },
      }) as const;

    it('runs the stored command under a new UUID run id and answers the worktree read after', async () => {
      const owner = open();
      await reach(owner, 'online');
      const early = jest.fn();
      const body = await runSetupOverWebCore(
        owner,
        worktree,
        script(),
        new AbortController().signal,
        early,
      );
      expect(calls).toEqual([
        {
          method: 'worker.script.execute',
          params: {
            scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
            executionId: expect.stringMatching(
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            ),
            context: { kind: 'workspace-repo', repoId: REPOSITORY },
            command: 'pnpm i',
            shellStartup: 'interactive',
            timeoutMs: null,
            priority: 'normal',
            record: {
              script: {
                scriptKey: `workspace-repo:${REPOSITORY}:setup`,
                scriptName: 'setup',
                label: 'acme/app: Setup',
                command: 'pnpm i',
                lifecycle: 'setup',
                target: 'workspace-repo',
                repoId: REPOSITORY,
                repoName: 'acme/app',
              },
              invocation: 'manual-run',
            },
            _meta: { idempotencyKey: expect.any(String) },
          },
        },
      ]);
      // Answered at once: the one early read was cleared, never fired.
      await new Promise((resolve) =>
        setTimeout(resolve, SETUP_EARLY_READ_MS + 200),
      );
      expect(early).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
      expect(gets).toEqual([WORKTREE]);
      expect(body).toMatchObject({ worktree: { externalId: WORKTREE } });
    });

    it('shows a waiting run once, and reads on when it is still running', async () => {
      const owner = open();
      await reach(owner, 'online');
      answerAfterMs = SETUP_EARLY_READ_MS + 300;
      refusal = {
        kind: 'deadline_exceeded',
        message: 'The run is still going.',
        retry: { kind: 'same_idempotency_key' },
      };
      const early = jest.fn();
      const body = await runSetupOverWebCore(
        owner,
        worktree,
        script(),
        new AbortController().signal,
        early,
      );
      expect(early).toHaveBeenCalledTimes(1);
      expect(reads).toEqual([]);
      expect(gets).toHaveLength(2);
      expect(body).toMatchObject({ worktree: { externalId: WORKTREE } });
      // A later run replacing it (a Run right after a Stop) reads on too.
      refusal = {
        kind: 'failed_precondition',
        message: 'A later setup run replaced this one.',
        code: 'worker.script.contextUnavailable',
        details: { reason: 'run_replaced' },
        retry: { kind: 'after_refresh', resource: 'worker.script' },
      };
      answerAfterMs = 0;
      await expect(
        stopSetupOverWebCore(
          owner,
          worktree,
          script(),
          new AbortController().signal,
          early,
        ),
      ).resolves.toMatchObject({ worktree: { externalId: WORKTREE } });
      // Any other refusal is the refusal.
      refusal = {
        ...refusal,
        details: { reason: 'setup_blocked' },
      };
      answerAfterMs = 0;
      await expect(
        runSetupOverWebCore(
          owner,
          worktree,
          script(),
          new AbortController().signal,
          early,
        ),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('stops the current run by key, with no early read once its lifetime ended', async () => {
      const owner = open();
      await reach(owner, 'online');
      answerAfterMs = SETUP_EARLY_READ_MS + 300;
      const lifetime = new AbortController();
      const early = jest.fn();
      const stop = stopSetupOverWebCore(
        owner,
        worktree,
        script(),
        lifetime.signal,
        early,
      );
      lifetime.abort();
      // The read after the answer is cut short with the ended lifetime, which
      // the page drops either way.
      await stop.catch(() => undefined);
      expect(calls).toEqual([
        {
          method: 'worker.script.execution.cancel',
          params: {
            scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
            scriptKey: `workspace-repo:${REPOSITORY}:setup`,
            _meta: { idempotencyKey: expect.any(String) },
          },
        },
      ]);
      expect(early).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
    });
  });
});

// The Archived and deleted page over the web core (CAN-6109):
// the real browser connection sends its list and each change.
describe('archived items over the web core (CAN-6109)', () => {
  it('lists an item by its scope and sends each change at its listed revision', async () => {
    const owner = open();
    await reach(owner, 'online');
    const [item] = await listArchivedOverWebCore(owner);
    expect(item).toMatchObject({
      kind: 'worktree',
      externalId: WORKTREE,
      workspaceExternalId: PROJECT,
      state: 'deleted',
      expiresAtMs: Date.UTC(2026, 10, 8),
      lifecycleRevision: 3,
      archive: { archiveId: CONTAINER.archiveId, revision: 3 },
    });
    for (const state of ['archived', 'deleted', 'active', 'purged'] as const)
      await changeArchivedOverWebCore(owner, item.archive, state);
    const key = { idempotencyKey: expect.any(String) };
    const target = { archiveId: CONTAINER.archiveId, expectedRevision: 3 };
    expect(calls).toEqual([
      { method: 'core.archive.container.list', params: {} },
      {
        method: 'core.archive.container.update',
        params: { workspaceId: PROJECT, ...target, locked: true, _meta: key },
      },
      {
        method: 'core.archive.container.update',
        params: { workspaceId: PROJECT, ...target, locked: false, _meta: key },
      },
      {
        method: 'core.archive.container.restore',
        params: {
          ...target,
          destinationScope: { workspaceId: PROJECT },
          conflictPolicy: 'fail',
          _meta: key,
        },
      },
      {
        method: 'core.archive.container.delete',
        params: { workspaceId: PROJECT, ...target, _meta: key },
      },
    ]);
    expect(reads).toEqual([]);
  });

  // CAN-6792: the web core names no placeholder for a task with no title.
  it('labels an untitled task the way the web sidebar does, and keeps a real title', async () => {
    const task = (chatId: string, name: string): unknown => ({
      ...CONTAINER,
      archiveId: `work-entry:${chatId}`,
      kind: 'work-entry',
      name,
      checkpointUnavailable: undefined,
      scope: { workspaceId: PROJECT, chatId },
    });
    listedContainers = [
      task('11111111-1111-4111-8111-111111111111', ''),
      task('22222222-2222-4222-8222-222222222222', 'Untitled chat'),
    ];
    // The page asks for the revision that sends an untitled task's empty
    // name only where the connection advertises it.
    advertiseArchiveListRevision = true;
    const owner = open();
    await reach(owner, 'online');
    const items = await listArchivedOverWebCore(owner);
    expect(calls).toContainEqual({
      method: 'core.archive.container.list',
      params: { revision: 2 },
    });
    // The web sidebar's label for an untitled task (cloud-snapshot titleOf).
    expect(items.map((item) => item.title)).toEqual([
      'New task',
      'Untitled chat',
    ]);
  });

  it("sends no delete when a stale row's unlock answers a revision conflict", async () => {
    const owner = open();
    await reach(owner, 'online');
    const [item] = await listArchivedOverWebCore(owner);
    calls.length = 0;
    refusal = {
      kind: 'conflict',
      message: 'The item changed. Reload and try again.',
      code: 'core.archive.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.archive.container.list' },
    };
    await expect(
      changeArchivedOverWebCore(
        owner,
        { ...item.archive, locked: true },
        'purged',
      ),
    ).rejects.toMatchObject({ status: 409, code: 'cloud-worktree-changed' });
    expect(calls.map((call) => call.method)).toEqual([
      'core.archive.container.update',
    ]);
  });

  it('deletes an Archived item for good by unlocking it first, as the route purges it', async () => {
    const owner = open();
    await reach(owner, 'online');
    const [item] = await listArchivedOverWebCore(owner);
    calls.length = 0;
    await changeArchivedOverWebCore(
      owner,
      { ...item.archive, locked: true },
      'purged',
    );
    const key = { idempotencyKey: expect.any(String) };
    expect(calls).toEqual([
      {
        method: 'core.archive.container.update',
        params: {
          workspaceId: PROJECT,
          archiveId: CONTAINER.archiveId,
          locked: false,
          expectedRevision: 3,
          _meta: key,
        },
      },
      // At the revision the unlock answered.
      {
        method: 'core.archive.container.delete',
        params: {
          workspaceId: PROJECT,
          archiveId: CONTAINER.archiveId,
          expectedRevision: 4,
          _meta: key,
        },
      },
    ]);
  });
});

describe("a cloud chat's Stop and model over the web core (CAN-6092)", () => {
  const target = { workspaceId: PROJECT, worktreeId: TASK, chatId: CHAT };

  it("sets the model in the chat's task scope and answers the model the chat now has", async () => {
    const owner = open();
    await reach(owner, 'online');
    // A gateway row's first pick answers its new Core id (CAN-3464).
    modelAnswer = {
      id: 'core-model-1',
      thinkingLevel: 'high',
      fastMode: false,
    };
    await expect(
      setChatModelOverWebCore(owner, target, 'gateway-row-1', 'codex'),
    ).resolves.toEqual({
      modelDefinitionId: 'core-model-1',
      thinkingLevel: 'high',
      fastMode: false,
    });
    expect(calls).toEqual([
      {
        method: 'core.chat.update',
        params: {
          projectId: PROJECT,
          worktreeId: TASK,
          commandId: expect.any(String),
          _meta: { idempotencyKey: expect.any(String) },
          action: {
            type: 'chat.set_model',
            tabId: CHAT,
            model: 'gateway-row-1',
            providerType: 'codex',
          },
        },
      },
    ]);
  });

  it("clears the chat's model with a null model at revision 3, served only where advertised (CAN-6924)", async () => {
    const before = open();
    await reach(before, 'online');
    expect(servesChatModelClear(before)).toBe(false);
    updateRevision = 3;
    const owner = open();
    await reach(owner, 'online');
    expect(servesChatModelClear(owner)).toBe(true);
    modelAnswer = { id: null, thinkingLevel: null };
    await expect(
      setChatModelOverWebCore(owner, target, null, undefined),
    ).resolves.toEqual({ modelDefinitionId: null, thinkingLevel: null });
    expect(calls).toEqual([
      {
        method: 'core.chat.update',
        params: {
          projectId: PROJECT,
          worktreeId: TASK,
          commandId: expect.any(String),
          _meta: { idempotencyKey: expect.any(String) },
          revision: 3,
          action: {
            type: 'chat.set_model',
            tabId: CHAT,
            model: null,
            providerType: 'claude',
          },
        },
      },
    ]);
  });

  it("closes one tab of a task with a tab-scoped close at revision 2, served only where advertised, as the REST DELETE's scope=tab does (CAN-6924)", async () => {
    const before = open();
    await reach(before, 'online');
    expect(servesTabClose(before)).toBe(false);
    advertiseDeleteRevision = true;
    const owner = open();
    await reach(owner, 'online');
    expect(servesTabClose(owner)).toBe(true);
    await expect(closeChatOverWebCore(owner, target, 'tab')).resolves.toEqual({
      body: expect.objectContaining({ outcome: 'applied' }),
      retryAfterSeconds: null,
    });
    expect(calls).toEqual([
      {
        method: 'core.chat.delete',
        params: {
          projectId: PROJECT,
          worktreeId: TASK,
          commandId: expect.any(String),
          _meta: { idempotencyKey: expect.any(String) },
          revision: 2,
          action: {
            type: 'chat.close_tab',
            tabId: CHAT,
            mode: 'archive',
            scope: 'tab',
          },
        },
      },
    ]);
  });

  it('answers null when the update carries no model, as an unreadable chat', async () => {
    const owner = open();
    await reach(owner, 'online');
    await expect(
      setChatModelOverWebCore(owner, target, 'model-1', undefined),
    ).resolves.toBeNull();
    expect(calls[0]?.params.action).toMatchObject({ providerType: 'claude' });
  });

  it("saves plugin selections as a tab setting and answers the PUT's capability state", async () => {
    const owner = open();
    await reach(owner, 'online');
    const selections = {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [{ marketplaceId: 'm', pluginName: 'p' }],
    };
    capabilitiesAnswer = {
      capabilityBundles: { pendingBundle: { version: 1, digest: 'sha256:p' } },
      capabilityBundleStateVersion: 9,
      outcome: 'staged',
      capabilitySelections: selections,
      warnings: [],
    };
    await expect(
      savePluginSelectionsOverWebCore(owner, target, selections),
    ).resolves.toEqual(capabilitiesAnswer);
    expect(calls).toEqual([
      {
        method: 'core.chat.update',
        params: expect.objectContaining({
          projectId: PROJECT,
          worktreeId: TASK,
          revision: 2,
          action: {
            type: 'chat.patch_tab_settings',
            tabId: CHAT,
            patch: { pluginSelections: selections },
          },
        }),
      },
    ]);
  });

  it('leaves the save to the PUT, sending nothing, when revision 2 is not advertised', async () => {
    advertiseUpdateRevision = false;
    const owner = open();
    await reach(owner, 'online');
    await expect(
      savePluginSelectionsOverWebCore(owner, target, { collectionIds: [] }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('leaves a selection beyond the JSON detail bound to the PUT, sending nothing', async () => {
    const owner = open();
    await reach(owner, 'online');
    // 200 refs the PUT accepts (each field up to 256 characters).
    const pluginRefs = Array.from({ length: 200 }, (_, index) => ({
      marketplaceId: `marketplace-${index}-${'m'.repeat(100)}`,
      pluginName: `plugin-${index}-${'p'.repeat(100)}`,
    }));
    const selections = { collectionIds: [], skillRefs: [], pluginRefs };
    expect(JSON.stringify(selections).length).toBeGreaterThan(32_768);
    await expect(
      savePluginSelectionsOverWebCore(owner, target, selections),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('answers null when the save carries no capability state', async () => {
    const owner = open();
    await reach(owner, 'online');
    await expect(
      savePluginSelectionsOverWebCore(owner, target, {}),
    ).resolves.toBeNull();
  });

  it('turns Auto on as a tab setting', async () => {
    const owner = open();
    await reach(owner, 'online');
    await setChatAutoModelOverWebCore(owner, target);
    expect(calls).toEqual([
      {
        method: 'core.chat.update',
        params: expect.objectContaining({
          projectId: PROJECT,
          worktreeId: TASK,
          action: {
            type: 'chat.patch_tab_settings',
            tabId: CHAT,
            patch: { modelSelectionMode: 'auto' },
          },
        }),
      },
    ]);
  });

  it("stops the exact turn as the user's Stop, answering as the interrupt route does", async () => {
    const owner = open();
    await reach(owner, 'online');
    await expect(interruptTurnOverWebCore(owner, CHAT, TURN)).resolves.toEqual({
      outcome: 'interrupt_requested',
    });
    expect(calls).toEqual([
      {
        method: 'core.chat.turn.cancel',
        params: { chatId: CHAT, turnId: TURN, reason: 'user' },
      },
    ]);
    // A turn that already ended answers its chat idle.
    cancelState = 'idle';
    await expect(interruptTurnOverWebCore(owner, CHAT, TURN)).resolves.toEqual({
      outcome: 'already_terminal',
    });
  });

  it('reads a locked model as the route error the add-credits prompt maps', async () => {
    const owner = open();
    await reach(owner, 'online');
    // As the web core refuses a model the caller cannot pick.
    refusal = {
      kind: 'permission_denied',
      message: 'This model needs an AI Credit purchase.',
      retry: { kind: 'never' },
      details: {
        cloudCode: 'model_locked',
        code: 'model_locked',
        recovery: 'add_credits',
      },
    };
    await expect(
      setChatModelOverWebCore(owner, target, 'model-1', undefined),
    ).rejects.toMatchObject({ status: 403, code: 'model_locked' });
  });

  it("answers a refusal as the route error, so Stop's failure still shows", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'not_found',
      message: 'The chat was not found.',
      retry: { kind: 'never' },
    };
    await expect(
      interruptTurnOverWebCore(owner, CHAT, TURN),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("withdraws New Task's first message and reads its worktree, from the route when the read fails", async () => {
    const owner = open();
    await reach(owner, 'online');
    cancelAnswer = { firstMessage: { withdrawn: true, text: 'Fix the build' } };
    const routeWorktree = JSON.parse(JSON.stringify(worktree));
    await expect(
      withdrawFirstMessageOverWebCore(owner, CHAT, 'stop', WORKTREE),
    ).resolves.toMatchObject({
      withdrawn: true,
      text: 'Fix the build',
      worktree: { externalId: WORKTREE },
    });
    expect(reads).toEqual([]);
    // The composer reads Send and Edit from the row: a failed read takes
    // the route, and the cancel is not sent again.
    calls.length = 0;
    worktreeGetFails = true;
    // A Dismiss answers no text: the message is discarded.
    cancelAnswer = { firstMessage: { withdrawn: true } };
    await expect(
      withdrawFirstMessageOverWebCore(owner, CHAT, 'dismiss', WORKTREE),
    ).resolves.toEqual({
      withdrawn: true,
      text: null,
      worktree: routeWorktree,
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain(WORKTREE);
    expect(calls).toEqual([
      {
        method: 'core.chat.turn.cancel',
        params: { chatId: CHAT, firstMessage: 'dismiss', reason: 'user' },
      },
    ]);
  });
});

describe("a cloud chat's continue and branch fork over the web core (CAN-6924)", () => {
  const target = { workspaceId: PROJECT, worktreeId: TASK, chatId: CHAT };
  const CLAIM = '99999999-9999-4999-8999-999999999999';
  const continueFork = {
    mode: 'continue',
    sourceAgentSessionId: 'session-ended',
    fastMode: true,
  } as const;
  const branchFork = {
    mode: 'branch',
    sourceAgentSessionId: 'session-seen',
    externalId: CLAIM,
  } as const;
  const summary = { externalId: CHAT, title: 'Chat', fastMode: true };

  it('continues in place at revision 2 with the session the client saw, answering the chat, calling no route', async () => {
    const owner = open();
    await reach(owner, 'online');
    forkAnswer = { entityId: CHAT, chat: summary };
    await expect(forkChat(owner, target, CHAT, continueFork)).resolves.toEqual(
      summary,
    );
    expect(calls).toEqual([
      {
        method: 'core.chat.fork',
        params: {
          projectId: PROJECT,
          worktreeId: TASK,
          commandId: expect.any(String),
          _meta: { idempotencyKey: expect.any(String) },
          revision: 2,
          action: {
            type: 'chat.fork_tab',
            sourceTabId: CHAT,
            targetTabId: CHAT,
            sourceSdkSessionId: 'session-ended',
            cloneMode: 'in-place',
            fastMode: true,
          },
        },
      },
    ]);
    expect(reads).toEqual([]);
  });

  it('branch-forks the session the client saw under its claim, calling no route', async () => {
    const owner = open();
    await reach(owner, 'online');
    const forked = { ...summary, externalId: OTHER };
    forkAnswer = { entityId: OTHER, chat: forked };
    await expect(forkChat(owner, target, CHAT, branchFork)).resolves.toEqual(
      forked,
    );
    expect(calls).toEqual([
      {
        method: 'core.chat.fork',
        params: {
          projectId: PROJECT,
          worktreeId: TASK,
          commandId: CLAIM,
          _meta: { idempotencyKey: CLAIM },
          revision: 2,
          action: {
            type: 'chat.fork_tab',
            sourceTabId: CHAT,
            targetTabId: CLAIM,
            sourceSdkSessionId: 'session-seen',
          },
        },
      },
    ]);
    expect(reads).toEqual([]);
  });

  it('reads a fork answered without its chat once from the route, never forking again', async () => {
    const owner = open();
    await reach(owner, 'online');
    forkAnswer = { entityId: OTHER };
    routeChat = { ...summary, externalId: OTHER };
    await expect(forkChat(owner, target, CHAT, branchFork)).resolves.toEqual(
      routeChat,
    );
    expect(calls.map((call) => call.method)).toEqual(['core.chat.fork']);
    expect(reads).toEqual([`/cloud/chats/${OTHER}`]);
    expect(routeSends).toEqual([]);
  });

  it.each([
    ['a refused connection', () => null, target],
    ['a chat off the web core', () => open(), null],
    [
      'a connection without revision 2',
      () => {
        advertiseForkRevision = false;
        return open();
      },
      target,
    ],
  ])(
    'forks on the route exactly as before with %s',
    async (_label, connect, chatTarget) => {
      const owner = connect();
      if (owner !== null) await reach(owner, 'online');
      routeChat = summary;
      await expect(
        forkChat(owner, chatTarget, CHAT, continueFork),
      ).resolves.toEqual(summary);
      await expect(
        forkChat(owner, chatTarget, CHAT, branchFork),
      ).resolves.toEqual(summary);
      expect(calls).toEqual([]);
      expect(routeSends).toEqual([
        {
          path: `/cloud/chats/${CHAT}/fork`,
          method: 'POST',
          body: {
            mode: 'continue',
            sourceAgentSessionId: 'session-ended',
            fastMode: true,
          },
        },
        {
          path: `/cloud/chats/${CHAT}/fork`,
          method: 'POST',
          body: {
            mode: 'branch',
            sourceAgentSessionId: 'session-seen',
            externalId: CLAIM,
          },
        },
      ]);
    },
  );

  it.each([
    [
      'continuation_receipt_conflict',
      "This chat can't continue here. Fork it to keep working.",
    ],
    [
      'terminal_chat_state_changed',
      'This chat is no longer timed out. Reload and try again.',
    ],
  ])("reads the %s conflict with the route's copy", async (code, message) => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'conflict',
      code: 'core.chat.revisionConflict',
      message: 'The chat changed since that session ended; read it again.',
      details: { cloudCode: code },
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
    };
    const error: unknown = await forkChat(
      owner,
      target,
      CHAT,
      continueFork,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudRequestError);
    expect(error).toMatchObject({ status: 409, code, message });
    expect(reads).toEqual([]);
  });

  it.each([
    ['continue', continueFork],
    ['branch', branchFork],
  ] as const)(
    "reads an uncoded %s refusal with REST's generic copy, as the route's flat error reads",
    async (_mode, request) => {
      const owner = open();
      await reach(owner, 'online');
      refusal = {
        kind: 'not_found',
        message: 'Chat 1234 not found in workspace 5678.',
        details: { reason: 'cloud_refused' },
        retry: { kind: 'never' },
      };
      const error: unknown = await forkChat(owner, target, CHAT, request).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CloudRequestError);
      expect(error).toMatchObject({
        status: 404,
        code: null,
        details: { reason: 'cloud_refused' },
        message: 'Something went wrong. Try again.',
      });
    },
  );
});

describe("a cloud chat's New Task and tab + create over the web core (CAN-6924)", () => {
  const SURFACE = { 'X-Canopy-Client-Surface': 'web' };
  const summary = {
    externalId: CHAT,
    title: null,
    coreAgentSessionId: 'session-1',
    createdAtMs: 0,
  };
  const groups = {
    revision: 3,
    groups: [
      {
        id: 'grp-work',
        name: 'Work',
        color: 'neutral',
        collapsed: false,
        memberIds: [CHAT],
      },
    ],
  };
  const newTask = {
    externalId: CHAT,
    sidebarItemGroupId: 'grp-work',
    modelDefinitionId: 'model-1',
    thinkingLevel: null,
    fastMode: true,
    pluginSelections: { collectionIds: ['collection-1'] },
  } as const;

  it("creates a New Task at revision 2 with the route's fields and headers, answering its chat and groups, calling no route", async () => {
    const owner = open();
    await reach(owner, 'online');
    const invoke = jest.spyOn(owner.invoker, 'request');
    createAnswer = { entityId: CHAT, chat: summary, itemGroups: groups };
    const answer = await createChat(owner, PROJECT, newTask, SURFACE);
    expect(answer).toEqual({ chat: summary, itemGroups: groups });
    // What New Task reads it with: a summary it adopts and groups it applies.
    expect(readChatSummary(answer.chat)).toMatchObject({ externalId: CHAT });
    expect(cloudItemGroupStateSchema.parse(answer.itemGroups)).toEqual(groups);
    expect(calls).toEqual([
      {
        method: 'core.chat.create',
        params: {
          projectId: PROJECT,
          worktreeId: CHAT,
          commandId: expect.any(String),
          _meta: { idempotencyKey: expect.any(String) },
          revision: 2,
          action: {
            type: 'chat.create_tab',
            tabId: CHAT,
            model: 'model-1',
            modelConfig: { thinkingLevel: null, fastMode: true },
            pluginSelections: { collectionIds: ['collection-1'] },
            sidebarItemGroupId: 'grp-work',
          },
        },
      },
    ]);
    expect(invoke).toHaveBeenCalledWith('core.chat.create', expect.anything(), {
      headers: SURFACE,
    });
    expect(reads).toEqual([]);
  });

  it("creates a repository row's Auto tab under a minted id in the row's task", async () => {
    const owner = open();
    await reach(owner, 'online');
    createAnswer = { chat: summary };
    await expect(
      createChat(
        owner,
        PROJECT,
        {
          worktreeId: WORKTREE,
          taskChatExternalId: TASK,
          modelSelectionMode: 'AUTO',
        },
        SURFACE,
      ),
    ).resolves.toEqual({ chat: summary });
    expect(calls).toEqual([
      {
        method: 'core.chat.create',
        params: expect.objectContaining({
          worktreeId: TASK,
          action: {
            type: 'chat.create_tab',
            tabId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            modelSelectionMode: 'auto',
            cloudWorktreeId: WORKTREE,
          },
        }),
      },
    ]);
  });

  it.each([
    ['a refused connection', () => null],
    [
      'a connection without revision 2',
      () => {
        advertiseCreateRevision = false;
        return open();
      },
    ],
  ])(
    'creates on the route exactly as before with %s',
    async (_label, connect) => {
      const owner = connect();
      if (owner !== null) await reach(owner, 'online');
      routeChat = summary;
      await expect(
        createChat(owner, PROJECT, newTask, SURFACE),
      ).resolves.toEqual({ chat: summary });
      expect(calls).toEqual([]);
      expect(routeSends).toEqual([
        {
          path: `/cloud/workspaces/${PROJECT}/chats`,
          method: 'POST',
          body: newTask,
        },
      ]);
    },
  );

  it('refuses a tab id another chat holds as a conflict, creating nothing', async () => {
    const owner = open();
    await reach(owner, 'online');
    createAnswer = {
      outcome: 'conflict',
      entityId: CHAT,
      reason: 'Another chat already uses this tab id.',
    };
    const error: unknown = await createChat(
      owner,
      PROJECT,
      newTask,
      SURFACE,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudRequestError);
    expect(error).toMatchObject({
      status: 409,
      message: 'Another chat already uses this tab id.',
    });
    expect(reads).toEqual([]);
  });

  it("reads the own-key cap's reset date the route's body carries", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'resource_exhausted',
      message: 'Refused.',
      details: {
        reason: 'cloud_refused',
        cloudCode: 'OWN_KEY_COMPUTE_LIMIT',
        resetsAt: '2026-12-01T00:00:00.000Z',
      },
      retry: { kind: 'never' },
    };
    const error: unknown = await createChat(
      owner,
      PROJECT,
      newTask,
      SURFACE,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      ownKeyLimit: { resetsAt: '2026-12-01T00:00:00.000Z' },
    });
  });

  it.each([
    ['CLOUD_WORKSPACE_PROVISIONING', 'unavailable', 2],
    ['INSUFFICIENT_CREDITS', 'resource_exhausted', null],
  ] as const)(
    "reads the route's %s refusal with its code",
    async (cloudCode, kind, retryAfterSeconds) => {
      const owner = open();
      await reach(owner, 'online');
      refusal = {
        kind,
        message: 'Refused.',
        details: { reason: 'cloud_refused', cloudCode },
        retry:
          retryAfterSeconds === null
            ? { kind: 'never' }
            : { kind: 'same_idempotency_key', delayMs: 2000 },
      };
      const error: unknown = await createChat(
        owner,
        PROJECT,
        newTask,
        SURFACE,
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CloudRequestError);
      expect(error).toMatchObject({ code: cloudCode, retryAfterSeconds });
      expect(reads).toEqual([]);
    },
  );

  it("reads an uncoded refusal with REST's generic copy, keeping its status, details and wait", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'unavailable',
      message: 'Core answered 502: upstream connect error.',
      details: { reason: 'cloud_refused' },
      retry: { kind: 'same_idempotency_key', delayMs: 3000 },
    };
    const error: unknown = await createChat(
      owner,
      PROJECT,
      newTask,
      SURFACE,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudRequestError);
    expect(error).toMatchObject({
      status: 503,
      code: null,
      details: { reason: 'cloud_refused' },
      message: 'Something went wrong. Try again.',
      retryAfterSeconds: 3,
    });
  });

  it('keeps the message of a coded refusal the client does not map, as REST does', async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'failed_precondition',
      message: 'Pick a model first.',
      details: { reason: 'cloud_refused', cloudCode: 'SOME_NEW_CODE' },
      retry: { kind: 'never' },
    };
    const error: unknown = await createChat(
      owner,
      PROJECT,
      newTask,
      SURFACE,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'SOME_NEW_CODE',
      message: 'Pick a model first.',
    });
  });
});

describe("a cloud project's settings Save over the web core (CAN-6093)", () => {
  const selections = {
    collectionIds: ['collection-1'],
    skillRefs: [],
    pluginRefs: [],
  };

  it('sends each changed field to its operation in order, and answers the warnings of every call once', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsWarnings = {
      'core.workspace.update': ['The sandbox ports did not sync.'],
      'core.workspace.instructions.update': ['The sandbox ports did not sync.'],
    };
    const edit = {
      name: 'Website',
      color: '#336699',
      description: null,
      defaultModelDefinitionId: null,
      defaultAgentInstructions: null,
      defaultPluginSelections: selections,
      hostModeEnabled: true,
      hostPorts: [3000],
      egressAllowedHosts: ['api.example.com'],
    };
    expect(savesWorkspaceSettingsOverWebCore(owner, edit)).toBe(true);
    await expect(
      saveWorkspaceSettingsOverWebCore(owner, PROJECT, edit, 6),
    ).resolves.toEqual({
      // Every call retries the same pending sync; REST shows its warning once.
      warnings: ['The sandbox ports did not sync.'],
    });
    const key = { idempotencyKey: expect.any(String) };
    expect(calls).toEqual([
      // A model refusal is the likeliest, so it goes first and lands nothing.
      {
        method: 'core.workspace.cowork.update',
        params: {
          workspaceId: PROJECT,
          // REST clears a blank description; the operation takes no null.
          settings: { description: '', defaultModel: null },
          _meta: key,
        },
      },
      // The defaults revision the settings read, never the project revision.
      {
        method: 'core.workspace.plugins.update',
        params: {
          workspaceId: PROJECT,
          change: {
            kind: 'setDefaults',
            defaultPluginSelections: selections,
            expectedDefaultPluginSelectionsRevision: 6,
          },
          _meta: key,
        },
      },
      {
        method: 'core.workspace.update',
        params: {
          workspaceId: PROJECT,
          patch: {
            name: 'Website',
            color: '#336699',
            hostModeEnabled: true,
            hostPorts: [3000],
            egressAllowedHosts: ['api.example.com'],
          },
          _meta: key,
        },
      },
      // Inherent, so no key; revision 2 carries the warning.
      {
        method: 'core.workspace.instructions.update',
        params: { workspaceId: PROJECT, content: '', revision: 2 },
      },
    ]);
  });

  it('sends only the operations whose fields changed', async () => {
    const owner = open();
    await reach(owner, 'online');
    await expect(
      saveWorkspaceSettingsOverWebCore(
        owner,
        PROJECT,
        { defaultAgentInstructions: 'Be brief.' },
        0,
      ),
    ).resolves.toEqual({ warnings: [] });
    expect(calls.map(({ method }) => method)).toEqual([
      'core.workspace.instructions.update',
    ]);
  });

  it("stops at the first refusal, saying whether an earlier call landed, with the server's text", async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsRefusal = {
      method: 'core.workspace.plugins.update',
      payload: {
        kind: 'conflict',
        code: 'core.workspace.revisionConflict',
        message:
          "This project's default plugins changed. Reload and try again.",
        details: {
          reason: 'cloud_refused',
          cloudCode: 'workspace_defaults_changed',
        },
        retry: { kind: 'after_refresh', resource: 'core.workspace' },
      },
    };
    const failure = await saveWorkspaceSettingsOverWebCore(
      owner,
      PROJECT,
      {
        description: 'Docs',
        defaultPluginSelections: null,
        name: 'Website',
      },
      2,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkspaceSettingsSaveError);
    expect(failure).toMatchObject({
      landed: true,
      details: "This project's default plugins changed. Reload and try again.",
    });
    // Nothing after the refusal is sent.
    expect(calls.map(({ method }) => method)).toEqual([
      'core.workspace.cowork.update',
      'core.workspace.plugins.update',
    ]);

    calls.length = 0;
    settingsRefusal = {
      method: 'core.workspace.cowork.update',
      payload: {
        kind: 'permission_denied',
        message: 'That model is not allowed here.',
        retry: { kind: 'never' },
      },
    };
    await expect(
      saveWorkspaceSettingsOverWebCore(
        owner,
        PROJECT,
        { defaultModelDefinitionId: 'model-1', name: 'Website' },
        2,
      ),
    ).rejects.toMatchObject({ landed: false });
    expect(calls.map(({ method }) => method)).toEqual([
      'core.workspace.cowork.update',
    ]);
  });

  it("answers busy chats with REST's chats-busy text, as the 409 the dialog shows today", async () => {
    const owner = open();
    await reach(owner, 'online');
    // The busy case is the same conflict with no core.workspace code.
    settingsRefusal = {
      method: 'core.workspace.plugins.update',
      payload: {
        kind: 'conflict',
        message:
          "Couldn't change this project's default plugins because some of its chats couldn't be updated first. Try again.",
        details: {
          reason: 'cloud_refused',
          cloudCode: 'workspace_defaults_chats_busy',
        },
        retry: { kind: 'after_refresh', resource: 'core.workspace' },
      },
    };
    await expect(
      saveWorkspaceSettingsOverWebCore(
        owner,
        PROJECT,
        { defaultPluginSelections: selections },
        2,
      ),
    ).rejects.toMatchObject({
      landed: false,
      details:
        "Couldn't change this project's default plugins because some of its chats couldn't be updated first. Try again.",
    });
  });

  it('sends only what did not land when the Save is retried after a partial save', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsRefusal = {
      method: 'core.workspace.update',
      payload: {
        kind: 'unavailable',
        message: 'The cloud core did not answer in time.',
        retry: { kind: 'same_request' },
      },
    };
    const edit = {
      description: 'Docs',
      defaultPluginSelections: selections,
      name: 'Website',
      defaultAgentInstructions: 'Be brief.',
    };
    // The part of the edit that landed, so the dialog's baseline can take
    // it even when its re-read fails.
    await expect(
      saveWorkspaceSettingsOverWebCore(owner, PROJECT, edit, 2),
    ).rejects.toMatchObject({
      landed: true,
      landedEdit: { description: 'Docs', defaultPluginSelections: selections },
    });
    // The dialog re-reads, so its next diff drops what landed: the
    // description and the default plugins (now at revision 3).
    calls.length = 0;
    settingsRefusal = null;
    await saveWorkspaceSettingsOverWebCore(
      owner,
      PROJECT,
      { name: 'Website', defaultAgentInstructions: 'Be brief.' },
      3,
    );
    expect(calls.map(({ method }) => method)).toEqual([
      'core.workspace.update',
      'core.workspace.instructions.update',
    ]);
  });

  it('leaves the whole Save to the REST PATCH without revision 2, a connection or a color it can store', async () => {
    advertiseInstructionsRevision = false;
    const owner = open();
    await reach(owner, 'online');
    expect(savesWorkspaceSettingsOverWebCore(owner, { name: 'Website' })).toBe(
      false,
    );
    expect(savesWorkspaceSettingsOverWebCore(null, { name: 'Website' })).toBe(
      false,
    );
    advertiseInstructionsRevision = true;
    const revised = open();
    await reach(revised, 'online');
    expect(savesWorkspaceSettingsOverWebCore(revised, { color: null })).toBe(
      false,
    );
    expect(calls).toEqual([]);
  });
});

describe("the settings dialog's Save sequence over the web core (CAN-6093)", () => {
  const SYNC = 'The sandbox ports did not sync.';

  /** The dialog's effects, recorded in order. */
  function host(patch: () => Promise<readonly string[]> = async () => []) {
    const events: unknown[] = [];
    return {
      events,
      host: {
        stored: (edit: object) => {
          events.push(['stored', edit]);
        },
        warned: () => {
          events.push('warned');
        },
        saved: () => {
          events.push('saved');
        },
        reread: async () => {
          events.push('reread');
        },
        patch: async (retention: object) => {
          events.push(['patch', retention]);
          return patch();
        },
      },
    };
  }

  it('stores the edit, re-reads and answers the warnings once without a retention change', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsWarnings = {
      'core.workspace.update': [SYNC],
      'core.workspace.instructions.update': [SYNC],
    };
    const edit = { name: 'Website', defaultAgentInstructions: 'Be brief.' };
    const { host: effects, events } = host();
    await expect(
      saveWorkspaceSettingsEdit(owner, PROJECT, edit, undefined, 1, effects),
    ).resolves.toEqual([SYNC]);
    expect(events).toEqual([['stored', edit], 'warned', 'reread']);
  });

  it('sends retention last on the PATCH alone, whose answer is the baseline', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsWarnings = { 'core.workspace.update': [SYNC] };
    const { host: effects, events } = host(async () => [SYNC]);
    await expect(
      saveWorkspaceSettingsEdit(
        owner,
        PROJECT,
        { name: 'Website' },
        14,
        1,
        effects,
      ),
    ).resolves.toEqual([SYNC]);
    expect(events).toEqual([
      ['stored', { name: 'Website' }],
      'warned',
      ['patch', { deletionRetentionDays: 14 }],
    ]);
  });

  it('keeps the sync retry pending when the retention PATCH fails after a warned save', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsWarnings = { 'core.workspace.update': [SYNC] };
    const refused = new Error('retention refused');
    const { host: effects, events } = host(async () => {
      throw refused;
    });
    await expect(
      saveWorkspaceSettingsEdit(
        owner,
        PROJECT,
        { hostPorts: [3000] },
        14,
        1,
        effects,
      ),
    ).rejects.toBe(refused);
    // The project saved, the sync is still pending, and the baseline is re-read.
    expect(events).toEqual([
      ['stored', { hostPorts: [3000] }],
      'warned',
      ['patch', { deletionRetentionDays: 14 }],
      'saved',
      'reread',
    ]);
  });

  it('stores what landed before a refusal, keeps its warning, reports the project saved and re-reads', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsWarnings = { 'core.workspace.cowork.update': [SYNC] };
    settingsRefusal = {
      method: 'core.workspace.update',
      payload: {
        kind: 'unavailable',
        message: 'The cloud core did not answer in time.',
        retry: { kind: 'same_request' },
      },
    };
    const { host: effects, events } = host();
    await expect(
      saveWorkspaceSettingsEdit(
        owner,
        PROJECT,
        { description: 'Docs', name: 'Website' },
        14,
        1,
        effects,
      ),
    ).rejects.toBeInstanceOf(WorkspaceSettingsSaveError);
    // Retention is never sent after a refusal.
    expect(events).toEqual([
      ['stored', { description: 'Docs' }],
      'warned',
      'saved',
      'reread',
    ]);
  });

  it('changes nothing when the first call is refused', async () => {
    const owner = open();
    await reach(owner, 'online');
    settingsRefusal = {
      method: 'core.workspace.cowork.update',
      payload: {
        kind: 'permission_denied',
        message: 'That model is not allowed here.',
        retry: { kind: 'never' },
      },
    };
    const { host: effects, events } = host();
    await expect(
      saveWorkspaceSettingsEdit(
        owner,
        PROJECT,
        { defaultModelDefinitionId: 'model-1' },
        14,
        1,
        effects,
      ),
    ).rejects.toMatchObject({ landed: false });
    expect(events).toEqual([]);
  });
});

describe("a cloud chat's queued messages over the web core (CAN-6092)", () => {
  const HOLD = '99999999-9999-4999-8999-999999999999';
  const binding = {
    chatId: CHAT,
    sessionId: 'session-1',
    protocolVersion: 2 as const,
    adapter: 'conversation-v2' as const,
    bindingGeneration: 1,
  };
  const request = { binding, turnId: TURN };
  const command = (
    owner: WebCoreConnection,
    operation: 'edit' | 'cancel' | 'promote',
    input: Partial<{
      content: unknown;
      holdId: string;
      interruptTurnId: string;
      runOnKeptSettings: boolean;
    }> = {},
    entryRevision: number | null = 2,
  ) =>
    webCoreQueueRoute(() => ({
      connection: owner,
      workspaceId: PROJECT,
      worktreeId: TASK,
      chatId: CHAT,
    })).command({
      ...request,
      operation,
      input: {
        commandId: 'command-1',
        expectedStateVersion: '12',
        ...(entryRevision === null ? {} : { entryRevision }),
        ...input,
      },
    });
  const scope = { workspaceId: PROJECT, worktreeId: TASK };
  const route = (owner: WebCoreConnection) =>
    webCoreQueueRoute(() => ({
      connection: owner,
      workspaceId: PROJECT,
      worktreeId: TASK,
      chatId: CHAT,
    }));
  const hold = (
    owner: WebCoreConnection,
    input:
      | { operation: 'acquire'; clientKey: string }
      | { operation: 'renew'; holdId: string },
  ) => route(owner).editHold({ ...request, stateVersion: '12', input });
  const SERVER_TIME = '2026-11-12T04:00:00.000Z';

  it('cancels, sends now and edits an entry at its revision, keyed by the command', async () => {
    const owner = open();
    await reach(owner, 'online');
    await command(owner, 'cancel');
    await command(owner, 'promote', {}, null);
    await command(owner, 'edit', { content: 'new text', holdId: HOLD });
    const keyed = {
      scope,
      chatId: CHAT,
      commandId: 'command-1',
      entryId: TURN,
      _meta: { idempotencyKey: 'command-1' },
    };
    expect(calls).toEqual([
      {
        method: 'core.chat.queue.entry.cancel',
        params: { ...keyed, entryRevision: 2 },
      },
      // An older Core keeps no revision: none is sent.
      { method: 'core.chat.queue.entry.force', params: keyed },
      {
        method: 'core.chat.queue.entry.update',
        params: {
          ...keyed,
          entryRevision: 2,
          mutation: { kind: 'edit', text: 'new text', acquisitionId: HOLD },
        },
      },
    ]);
  });

  it('sends now at revision 2 when it stops the running turn or keeps settings (CAN-6924)', async () => {
    forceRevision = 2;
    const owner = open();
    await reach(owner, 'online');
    await command(owner, 'promote', { interruptTurnId: 'run-1' });
    await command(owner, 'promote', { runOnKeptSettings: true });
    const keyed = {
      scope,
      chatId: CHAT,
      commandId: 'command-1',
      entryId: TURN,
      _meta: { idempotencyKey: 'command-1' },
      entryRevision: 2,
    };
    expect(calls).toEqual([
      {
        method: 'core.chat.queue.entry.force',
        params: { ...keyed, interruptTurnId: 'run-1', revision: 2 },
      },
      {
        method: 'core.chat.queue.entry.force',
        params: { ...keyed, settings: 'kept', revision: 2 },
      },
    ]);
  });

  it('refuses here a Send now with options below revision 2, a non-text edit, and a chat off the web core, calling no route (CAN-6924)', async () => {
    const owner = open();
    await reach(owner, 'online');
    for (const refused of [
      command(owner, 'promote', { interruptTurnId: 'run-1' }),
      command(owner, 'promote', { runOnKeptSettings: true }),
      command(owner, 'edit', { content: { text: 'x' } }),
    ])
      await expect(refused).rejects.toMatchObject({
        message: GENERIC_FAILURE_MESSAGE,
        retryable: false,
        uncertain: false,
      });
    await expect(
      webCoreQueueRoute(() => null).command({
        ...request,
        operation: 'cancel',
        input: {
          commandId: 'command-1',
          expectedStateVersion: '12',
          entryRevision: 2,
        },
      }),
    ).rejects.toMatchObject({ status: 503, uncertain: false });
    expect(calls).toEqual([]);
    expect(routeSends).toEqual([]);
  });

  it("refuses a shared chat recipient's queue commands and edit holds here: they are the owner's alone (CAN-6924)", async () => {
    const owner = open();
    await reach(owner, 'online');
    const recipient = webCoreQueueRoute(() => ({
      connection: owner,
      workspaceId: PROJECT,
      worktreeId: TASK,
      chatId: CHAT,
      recipient: true,
    }));
    const ownersAlone = {
      message: RECIPIENT_QUEUE_REFUSAL,
      retryable: false,
      uncertain: false,
    };
    for (const operation of ['cancel', 'promote', 'edit'] as const)
      await expect(
        recipient.command({
          ...request,
          operation,
          input: {
            commandId: 'command-1',
            expectedStateVersion: '12',
            entryRevision: 2,
            content: 'new text',
          },
        }),
      ).rejects.toMatchObject(ownersAlone);
    await expect(
      recipient.editHold({
        ...request,
        stateVersion: '12',
        input: { operation: 'acquire', clientKey: 'key-1' },
      }),
    ).rejects.toMatchObject(ownersAlone);
    await expect(
      recipient.releaseHold({ ...request, holdId: HOLD }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    expect(routeSends).toEqual([]);
  });

  it("reads an uncoded queue refusal with REST's generic copy, keeping a coded one's text (CAN-6924)", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'failed_precondition',
      message: 'core: queue store write failed (raw)',
      retry: { kind: 'never' },
    };
    await expect(command(owner, 'cancel')).rejects.toMatchObject({
      name: 'ConversationTransportError',
      message: GENERIC_FAILURE_MESSAGE,
      status: 409,
    });
    refusal = {
      ...refusal,
      message: 'This chat is archived.',
      details: { cloudCode: 'CHAT_ARCHIVED' },
    };
    await expect(command(owner, 'cancel')).rejects.toMatchObject({
      message: 'This chat is archived.',
      code: 'CHAT_ARCHIVED',
    });
  });

  it('reads a moved queue as a recovery, so the binding reads it again', async () => {
    const owner = open();
    await reach(owner, 'online');
    // A stale entry revision answers a conflict receipt.
    queueAnswer = {
      outcome: 'conflict',
      reason: 'The queued message has changed.',
    };
    await expect(command(owner, 'edit', { content: 'x' })).rejects.toEqual(
      new ConversationCommandRecoveredError(
        'CONVERSATION_VERSION_CONFLICT',
        '12',
      ),
    );
    refusal = {
      kind: 'failed_precondition',
      code: 'core.chat.entryNotQueued',
      message: 'The entry is no longer queued.',
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
    };
    await expect(command(owner, 'cancel')).rejects.toMatchObject({
      name: 'ConversationCommandRecoveredError',
      code: 'TURN_NOT_QUEUED',
    });
    refusal = {
      ...refusal,
      kind: 'conflict',
      code: 'core.chat.revisionConflict',
    };
    await expect(command(owner, 'promote')).rejects.toMatchObject({
      code: 'CONVERSATION_VERSION_CONFLICT',
    });
  });

  it('answers an unanswered call as uncertain, so an edit retries under its key', async () => {
    const owner = open({ down: true });
    const error: unknown = await command(owner, 'edit', {
      content: 'x',
    })?.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConversationTransportError);
    expect(error).toMatchObject({
      uncertain: true,
      retryable: true,
      status: 503,
    });
  });

  it('sends an uncertain edit once, and Save again goes under its key and revision (CAN-7196)', async () => {
    const CLIENT_REQUEST = 'request-1';
    let revision = 2;
    const inputs: ConversationCommandInput[] = [];
    const commands: Parameters<
      typeof createConversationV2QueueCommands
    >[0]['commands'] = {
      retry: jest.fn(),
      editDelivery: jest.fn(),
      cancelDelivery: jest.fn(),
      reorderDelivery: jest.fn(),
      setDeliveryEditLock: jest.fn(),
      createEditHold: () => {
        throw new Error('holds are off in this chat');
      },
      command: async (_turnId, _operation, input) => {
        inputs.push(input);
        if (inputs.length > 1) return;
        // The edit applied, its answer was lost, and the stream then shows
        // the entry at its next revision.
        revision = 3;
        throw new ConversationTransportError('The answer was lost.', {
          uncertain: true,
          retryable: true,
        });
      },
    };
    const queue = createConversationV2QueueCommands({
      commands,
      getState: () => ({
        stateVersion: '12',
        queuedEditHoldSupported: false,
        activeExecution: null,
        acceptedTurnIdFor: (clientRequestId) =>
          clientRequestId === CLIENT_REQUEST ? TURN : undefined,
        entryRevisionOf: (turnId) => (turnId === TURN ? revision : undefined),
      }),
      uuid: () => 'command-1',
    });
    const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
    // The answer may still come: nothing sends the edit again on its own.
    await expect(queue.edit(entry, 'new text')).rejects.toMatchObject({
      uncertain: true,
    });
    expect(inputs).toHaveLength(1);
    // The person pressing Save again sends it under the same key, at the
    // revision it was built with.
    await queue.edit(entry, 'new text');
    expect(inputs).toEqual([
      expect.objectContaining({ commandId: 'command-1', entryRevision: 2 }),
      expect.objectContaining({ commandId: 'command-1', entryRevision: 2 }),
    ]);
  });

  // CAN-7196: Save again replays the uncertain edit under its key. When Core
  // refuses that replay for its ended hold, the notice still says it couldn't
  // confirm the edit, but the dead replay is dropped, so the next save goes
  // under a new key and lands instead of replaying it for ever.
  it('drops an uncertain edit whose replay Core refused for its ended hold, so the next save goes under a new key (CAN-7196)', async () => {
    const CLIENT_REQUEST = 'request-1';
    const inputs: ConversationCommandInput[] = [];
    let ids = 0;
    const commands: Parameters<
      typeof createConversationV2QueueCommands
    >[0]['commands'] = {
      retry: jest.fn(),
      editDelivery: jest.fn(),
      cancelDelivery: jest.fn(),
      reorderDelivery: jest.fn(),
      setDeliveryEditLock: jest.fn(),
      createEditHold: () => {
        throw new Error('holds are off in this chat');
      },
      command: async (_turnId, _operation, input) => {
        inputs.push(input);
        if (inputs.length === 1)
          throw new ConversationTransportError('The answer was lost.', {
            uncertain: true,
            retryable: true,
          });
        if (inputs.length === 2)
          // The replay is refused for its ended hold; it still reads
          // unconfirmed to the person.
          throw new ConversationTransportError(
            'The hold expired; lock the entry again.',
            { uncertain: true, unconfirmed: true, holdGone: true },
          );
      },
    };
    const queue = createConversationV2QueueCommands({
      commands,
      getState: () => ({
        stateVersion: '12',
        queuedEditHoldSupported: false,
        activeExecution: null,
        acceptedTurnIdFor: (clientRequestId) =>
          clientRequestId === CLIENT_REQUEST ? TURN : undefined,
        entryRevisionOf: (turnId) => (turnId === TURN ? 2 : undefined),
      }),
      uuid: () => `command-${(ids += 1)}`,
    });
    const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
    await expect(queue.edit(entry, 'new text')).rejects.toMatchObject({
      uncertain: true,
    });
    const replay: unknown = await queue
      .edit(entry, 'new text')
      .catch((caught: unknown) => caught);
    expect(queueCommandFailureNotice(replay, 'edit')).toBe(
      QUEUE_EDIT_UNCONFIRMED_NOTICE,
    );
    await queue.edit(entry, 'new text');
    expect(inputs.map((input) => input.commandId)).toEqual([
      'command-1',
      'command-1',
      'command-2',
    ]);
  });

  it("holds an entry for editing under the hold client key, timed by Core's clock", async () => {
    const owner = open();
    await reach(owner, 'online');
    queueAnswer = {
      acquisitionId: HOLD,
      expiresAt: '2026-11-12T04:01:00.000Z',
      serverTime: SERVER_TIME,
    };
    // The lease reads Core's clock, never the tab's, so skew cannot break it.
    await expect(
      hold(owner, { operation: 'acquire', clientKey: 'client-key-1' }),
    ).resolves.toEqual({
      protocolVersion: 2,
      sessionId: 'session-1',
      turnId: TURN,
      holdId: HOLD,
      expiresAt: '2026-11-12T04:01:00.000Z',
      serverTime: SERVER_TIME,
    });
    await hold(owner, { operation: 'renew', holdId: HOLD });
    await route(owner).releaseHold({ ...request, holdId: HOLD });
    expect(calls.map(({ params }) => params)).toEqual([
      {
        scope,
        chatId: CHAT,
        commandId: 'client-key-1',
        entryId: TURN,
        _meta: { idempotencyKey: 'client-key-1' },
        mutation: { kind: 'lock', locked: true },
      },
      expect.objectContaining({
        mutation: { kind: 'lock', locked: true, acquisitionId: HOLD },
      }),
      expect.objectContaining({
        mutation: { kind: 'lock', locked: false, acquisitionId: HOLD },
      }),
    ]);
  });

  it('releases a hold as the page hides with a keepalive request, which outlives the page (CAN-6924)', async () => {
    const owner = open();
    await reach(owner, 'online');
    await route(owner).releaseHold({ ...request, holdId: HOLD });
    await route(owner).releaseHold({
      ...request,
      holdId: HOLD,
      keepalive: true,
    });
    const releases = posts.filter(
      ({ method, event }) =>
        method === 'core.chat.queue.entry.update' && event === 'sent',
    );
    expect(releases.map(({ init }) => init?.keepalive)).toEqual([
      undefined,
      true,
    ]);
    // Outside the connection's signal, so neither the page nor a close cancels it.
    expect(releases[1]?.init?.signal).toBeUndefined();
  });

  it("lets a hold released as the binding tears down land before the close ends the connection's lease (CAN-6924)", async () => {
    const owner = open();
    await reach(owner, 'online');
    answerAfterMs = 200;
    const released = route(owner).releaseHold({ ...request, holdId: HOLD });
    await owner.close();
    await released?.catch(() => undefined);
    const order = posts.map(
      ({ method, event }) => `${String(method)} ${event}`,
    );
    expect(order.indexOf('core.chat.queue.entry.update answered')).toBeLessThan(
      order.indexOf('core.client.lease.release sent'),
    );
    expect(order.indexOf('core.chat.queue.entry.update answered')).not.toBe(-1);
  });

  it("drops a release while the connection is offline, sending nothing: Core's hold expiry ends it (CAN-6924)", async () => {
    const owner = open({ down: true });
    await reach(owner, 'offline');
    await expect(
      route(owner).releaseHold({ ...request, holdId: HOLD, keepalive: true }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    expect(routeSends).toEqual([]);
  });

  it('waits at most a second for a release before the close ends the lease (CAN-6924)', async () => {
    const owner = open();
    await reach(owner, 'online');
    answerAfterMs = 1_500;
    const released = route(owner).releaseHold({ ...request, holdId: HOLD });
    const started = Date.now();
    await owner.close();
    expect(Date.now() - started).toBeLessThan(1_450);
    const order = posts.map(
      ({ method, event }) => `${String(method)} ${event}`,
    );
    expect(order).toContain('core.client.lease.release sent');
    expect(order).not.toContain('core.chat.queue.entry.update answered');
    await released?.catch(() => undefined);
  });

  it('refuses a hold whose receipt has no server time, rather than guess the lease', async () => {
    const owner = open();
    await reach(owner, 'online');
    queueAnswer = {
      acquisitionId: HOLD,
      expiresAt: '2026-11-12T04:01:00.000Z',
    };
    await expect(
      hold(owner, { operation: 'acquire', clientKey: 'client-key-1' }),
    ).rejects.toThrow('Unreadable queued edit hold');
  });

  it("reads a refused hold as Core's code, so the editor shows why", async () => {
    const owner = open();
    await reach(owner, 'online');
    queueAnswer = {
      outcome: 'rejected',
      reason: QUEUED_EDIT_HOLD_REJECTIONS.TURN_EDIT_HELD,
    };
    await expect(
      hold(owner, { operation: 'acquire', clientKey: 'client-key-1' }),
    ).rejects.toMatchObject({
      status: 409,
      coreError: {
        code: 'TURN_EDIT_HELD',
        metadata: { sessionId: 'session-1', turnId: TURN, stateVersion: '12' },
      },
    });
    queueAnswer = {};
    // As the web core sends it: read the snapshot again, never resend. The
    // hold is then lost at once, as REST's refusal loses it.
    refusal = {
      kind: 'capability_unavailable',
      message: 'Queued edit holds are unsupported.',
      retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      details: { reason: 'queued_edit_holds_unsupported' },
    };
    await expect(
      hold(owner, { operation: 'renew', holdId: HOLD }),
    ).rejects.toMatchObject({
      retryable: false,
      coreError: { code: 'QUEUED_EDIT_HOLDS_UNSUPPORTED' },
    });
  });
});

describe("a cloud chat's sends over the web core (CAN-6092)", () => {
  const binding = {
    chatId: CHAT,
    sessionId: 'session-1',
    protocolVersion: 2 as const,
    adapter: 'conversation-v2' as const,
    bindingGeneration: 1,
  };
  const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const FILE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const ATTACHMENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const input = {
    clientRequestId: KEY,
    content: 'Plan the release',
    modelDefinitionId: 'model-auto',
    thinkingEffort: 'high',
    fastMode: true,
    cloudAttachments: [
      { attachmentId: ATTACHMENT, source: { kind: 'upload' } },
    ],
    fileReferences: [{ kind: 'workspace-file', workspaceFileId: FILE }],
  };
  const capabilities = {
    capabilityBundles: { activeBundle: { version: 3, digest: 'digest-3' } },
    capabilityBundleStateVersion: 7,
    capabilitySelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    capabilityPruned: [{ kind: 'plugin', id: 'gone' }],
    warnings: ['A plugin was removed.'],
  };
  const accepted = {
    sessionId: 'session-1',
    modelDefinitionId: 'model-fast',
    modelSelectionMode: 'auto',
    autoRouting: {
      autoRoutedModel: 'model-fast',
      autoRoutedModelLabel: 'Fast',
    },
    modelRoutingNotice: 'Auto picked a faster model.',
    capabilities,
  };
  const route = (owner: WebCoreConnection) =>
    webCoreQueueRoute(() => ({
      connection: owner,
      workspaceId: PROJECT,
      worktreeId: TASK,
      chatId: CHAT,
    }));
  const send = (owner: WebCoreConnection, overrides: object = {}) =>
    route(owner).send({ binding, input: { ...input, ...overrides } });
  /** The binding's state with this send posting, as the store drives it. */
  const posting = () =>
    reduceConversationV2(
      reduceConversationV2(initialConversationV2State(binding), {
        type: 'delivery.enqueue',
        clientRequestId: KEY,
        input,
        nowMs: 0,
      }),
      { type: 'delivery.start', clientRequestId: KEY },
    );

  it("sends at revision 2 and answers REST's accepted turn: the Auto chip, routing notice, model and capability state", async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const result = await send(owner);
    expect(calls).toEqual([
      {
        method: 'core.chat.message.send',
        params: {
          scope: { workspaceId: PROJECT, worktreeId: TASK },
          chatId: CHAT,
          commandId: KEY,
          messageId: KEY,
          _meta: { idempotencyKey: KEY },
          text: 'Plan the release',
          attachments: [{ attachmentId: ATTACHMENT }],
          model: 'model-auto',
          modelConfig: { thinkingLevel: 'high', fastMode: true },
          fileReferences: [{ kind: 'workspace-file', workspaceFileId: FILE }],
          revision: 2,
        },
      },
    ]);
    expect(result).toEqual({
      binding,
      value: expect.objectContaining({
        protocolVersion: 2,
        sessionId: 'session-1',
        acceptedStateVersion: '9',
        replayed: false,
        turn: { turnId: TURN, clientRequestId: KEY, userMessageId: MESSAGE },
        message: { id: MESSAGE, clientRequestId: KEY, role: 'USER' },
        modelDefinitionId: 'model-fast',
        modelSelectionMode: 'auto',
        modelRoutingNotice: 'Auto picked a faster model.',
        ...capabilities,
      }),
    });
    // The binding settles the delivery and keeps the turn's Auto chip.
    const state = reduceConversationV2(posting(), {
      type: 'delivery.accepted',
      binding,
      clientRequestId: KEY,
      receipt: result!.value,
    });
    expect(state.autoRoutingByTurnId).toEqual({
      [TURN]: { autoRoutedModel: 'model-fast', autoRoutedModelLabel: 'Fast' },
    });
    expect(state.outbox).toEqual([
      expect.objectContaining({
        status: 'accepted',
        acceptedTurnId: TURN,
        acceptedStateVersion: '9',
      }),
    ]);
  });

  it("retires an accepted send once Core's message shows in the thread's transcript, with no REST snapshot (CAN-6509)", async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const result = await send(owner);
    const state = reduceConversationV2(posting(), {
      type: 'delivery.accepted',
      binding,
      clientRequestId: KEY,
      receipt: result!.value,
    });
    expect(state.outbox).toEqual([
      expect.objectContaining({
        status: 'accepted',
        acceptedMessageId: MESSAGE,
      }),
    ]);
    const observed = (from: typeof state, ids: string[]) =>
      reduceConversationV2(from, {
        type: 'delivery.observed',
        messageIds: new Set(ids),
      }).outbox;
    // A handover leaves it uncertain with no accepted facts, so the cached
    // record still reads back.
    const handedOver = reduceConversationV2(state, {
      type: 'binding.replace',
      binding: { ...binding, sessionId: 'session-2', bindingGeneration: 2 },
    });
    expect(handedOver.outbox[0]).toMatchObject({ status: 'uncertain' });
    expect(handedOver.outbox[0]?.acceptedMessageId).toBeUndefined();
    // Another message, or a send still posting, keeps its entry.
    expect(observed(state, ['another-message'])).toHaveLength(1);
    expect(observed(posting(), [MESSAGE])).toHaveLength(1);
    expect(observed(state, [MESSAGE])).toEqual([]);
    // Seen while still posting: the acceptance retires it at once.
    expect(
      reduceConversationV2(posting(), {
        type: 'delivery.accepted',
        binding,
        clientRequestId: KEY,
        receipt: result!.value,
        observedMessageIds: new Set([MESSAGE]),
      }).outbox,
    ).toEqual([]);
  });

  it('follows the chat to the session that took the send, as REST answers a rebuilt worktree', async () => {
    sendAnswer = { ...accepted, sessionId: 'session-2' };
    const owner = open();
    await reach(owner, 'online');
    expect(await send(owner)).toEqual({
      binding,
      value: expect.objectContaining({ sessionId: 'session-2' }),
      rebound: true,
    });
  });

  it('marks the refused send as retry while untouched credit-held siblings stay initial', async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const invoke = jest.spyOn(owner.invoker, 'request');
    let queued = posting();
    for (const [clientRequestId, deliveryRetry] of [
      [FILE, false],
      [ATTACHMENT, true],
    ] as const) {
      queued = reduceConversationV2(queued, {
        type: 'delivery.enqueue',
        clientRequestId,
        input: {
          ...input,
          clientRequestId,
          ...(deliveryRetry ? { deliveryRetry: true } : {}),
        },
        nowMs: 0,
      });
    }
    const failed = reduceConversationV2(queued, {
      type: 'delivery.failed',
      binding,
      clientRequestId: KEY,
      uncertain: false,
      message: 'Insufficient credits',
      retryable: false,
      code: 'INSUFFICIENT_CREDITS',
      nowMs: 0,
    });
    expect(
      failed.outbox.map((entry) => [entry.status, entry.attempts]),
    ).toEqual([
      ['failed', 1],
      ['failed', 0],
      ['failed', 0],
    ]);
    const retried = reduceConversationV2(failed, {
      type: 'delivery.retry',
      clientRequestId: KEY,
    });
    expect(retried.outbox.map((entry) => entry.input.deliveryRetry)).toEqual([
      true,
      undefined,
      true,
    ]);
    const entry = retried.outbox[0]!;
    expect(entry.input.retryUncertain).toBeUndefined();
    await route(owner).send({ binding, input: entry.input });
    expect(invoke).toHaveBeenCalledWith(
      'core.chat.message.send',
      expect.anything(),
      {
        headers: expect.objectContaining({
          'X-Cloud-Turn-Delivery-Attempt': 'retry',
        }),
      },
    );
    for (const [index, expected] of [
      [1, 'initial'],
      [2, 'retry'],
    ] as const) {
      const sibling = retried.outbox[index]!;
      await route(owner).send({ binding, input: sibling.input });
      expect(invoke).toHaveBeenLastCalledWith(
        'core.chat.message.send',
        expect.anything(),
        {
          headers: expect.objectContaining({
            'X-Cloud-Turn-Delivery-Attempt': expected,
          }),
        },
      );
    }
  });

  /** One IndexedDB that every tab's cache opens, enough for its reads and writes. */
  const sharedIndexedDB = (): IDBFactory => {
    type Store = { keyPath: string | string[]; rows: Map<string, unknown> };
    const stores = new Map<string, Store>();
    const keyOf = (store: Store, value: Record<string, unknown>) =>
      JSON.stringify(
        Array.isArray(store.keyPath)
          ? store.keyPath.map((path) => value[path])
          : value[store.keyPath],
      );
    const request = (
      run: () => unknown,
      settled?: () => void,
      upgrade = false,
    ) => {
      const pending = {
        result: undefined as unknown,
        error: null,
        transaction: null,
        onsuccess: null as null | (() => void),
        onerror: null,
        onupgradeneeded: null as null | (() => void),
        onblocked: null,
      };
      setTimeout(() => {
        pending.result = run();
        if (upgrade) pending.onupgradeneeded?.();
        pending.onsuccess?.();
        settled?.();
      }, 0);
      return pending;
    };
    const database = {
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      createObjectStore: (name: string, { keyPath }: Store) => {
        stores.set(name, { keyPath, rows: new Map() });
        return { indexNames: { contains: () => true } };
      },
      onversionchange: null,
      close: () => undefined,
      transaction: () => {
        let open = 0;
        const transaction = {
          error: null,
          oncomplete: null as null | (() => void),
          onerror: null,
          onabort: null,
          abort: () => undefined,
          objectStore: (name: string) => {
            const store = stores.get(name)!;
            const settled = () => {
              open -= 1;
              setTimeout(() => open === 0 && transaction.oncomplete?.(), 0);
            };
            const track = (run: () => unknown) => {
              open += 1;
              return request(run, settled);
            };
            return {
              get: (key: unknown) =>
                track(() =>
                  structuredClone(store.rows.get(JSON.stringify(key))),
                ),
              put: (value: Record<string, unknown>) =>
                track(() =>
                  store.rows.set(keyOf(store, value), structuredClone(value)),
                ),
            };
          },
        };
        setTimeout(() => open === 0 && transaction.oncomplete?.(), 0);
        return transaction;
      },
    };
    const factory = {
      open: () => request(() => database, undefined, stores.size === 0),
    };
    return factory as unknown as IDBFactory;
  };

  it.each([true, false])(
    "keeps a sibling tab's explicit Retry of a credit-held tail through the shared cache, tail first: %s",
    async (tailFirst) => {
      sendAnswer = accepted;
      const owner = open();
      await reach(owner, 'online');
      const invoke = jest.spyOn(owner.invoker, 'request');
      let queued = posting();
      for (const clientRequestId of [FILE, ATTACHMENT]) {
        queued = reduceConversationV2(queued, {
          type: 'delivery.enqueue',
          clientRequestId,
          input: { ...input, clientRequestId },
          nowMs: 0,
        });
      }
      // Both tabs hold the refused head and its two credit-held siblings.
      const held = reduceConversationV2(queued, {
        type: 'delivery.failed',
        binding,
        clientRequestId: KEY,
        uncertain: false,
        message: 'Insufficient credits',
        retryable: false,
        code: 'INSUFFICIENT_CREDITS',
        nowMs: 0,
      });
      // One tab retries the tail; the other, still stale, retries the head.
      const tab = (clientRequestId: string, updatedAtMs: number) => ({
        accountKey: 'account-1',
        authGeneration: 'generation-1',
        chatId: CHAT,
        draftText: '',
        updatedAtMs,
        state: reduceConversationV2(held, {
          type: 'delivery.retry',
          clientRequestId,
        }),
      });
      const tail = tab(FILE, 2);
      const head = tab(KEY, 3);
      const order = tailFirst ? [tail, head] : [head, tail];
      const indexedDB = sharedIndexedDB();
      for (const record of order) {
        await createConversationV2Persistence({ indexedDB }).put(record);
      }
      const restored = await createConversationV2Persistence({
        indexedDB,
      }).get('account-1', 'generation-1', CHAT);
      if (typeof restored !== 'object' || restored === null) {
        throw new Error('The shared cache restored nothing');
      }
      expect(
        restored.state.outbox.map((entry) => [
          entry.clientRequestId,
          entry.status,
          entry.attempts,
          entry.input.deliveryRetry,
        ]),
      ).toEqual([
        [KEY, 'queued', 1, true],
        [FILE, 'queued', 0, true],
        [ATTACHMENT, 'queued', 0, undefined],
      ]);
      for (const [entry, expected] of [
        [restored.state.outbox[0]!, 'retry'],
        [restored.state.outbox[1]!, 'retry'],
        [restored.state.outbox[2]!, 'initial'],
      ] as const) {
        await route(owner).send({ binding, input: entry.input });
        expect(invoke).toHaveBeenLastCalledWith(
          'core.chat.message.send',
          expect.anything(),
          {
            headers: expect.objectContaining({
              'X-Cloud-Turn-Delivery-Attempt': expected,
            }),
          },
        );
      }
    },
  );

  it('refuses here the Retry of a send whose answer was lost when the connection lacks revision 4 (CAN-6924)', async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    // Core took the send, but its answer never came.
    refusal = {
      kind: 'unavailable',
      message: 'The cloud core connection dropped.',
      retry: { kind: 'same_idempotency_key' },
    };
    const lost = await send(owner)?.catch((error: unknown) => error);
    expect(lost).toBeInstanceOf(ConversationTransportError);
    expect(lost).toMatchObject({ uncertain: true });
    const uncertain = reduceConversationV2(posting(), {
      type: 'delivery.failed',
      binding,
      clientRequestId: KEY,
      uncertain: true,
      message: 'The cloud core connection dropped.',
      retryable: false,
      nowMs: 0,
    });
    // Retry marks the delivery uncertain; REST's route asks Core for the
    // accepted turn before it reconciles capabilities again.
    const retried = reduceConversationV2(uncertain, {
      type: 'delivery.retry',
      clientRequestId: KEY,
    });
    const entry = retried.outbox[0]!;
    expect(entry.input).toMatchObject({ retryUncertain: true });
    await expect(
      route(owner).send({ binding, input: entry.input }),
    ).rejects.toMatchObject({ retryable: false, uncertain: false });
    expect(calls).toHaveLength(1);
    expect(routeSends).toEqual([]);
  });

  it("reads a cut-off answer as uncertain, as REST's send read a 5xx, so its Retry checks first", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'internal',
      message: 'The answer could not be read.',
      retry: { kind: 'never' },
    };
    await expect(send(owner)).rejects.toMatchObject({
      status: 500,
      uncertain: true,
    });
  });

  it('reads a send the connection closed under as uncertain, so its Retry checks first', async () => {
    answerAfterMs = 200;
    const owner = open();
    await reach(owner, 'online');
    const pending = send(owner)?.catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await owner.close();
    expect(await pending).toMatchObject({ status: 499, uncertain: true });
  });

  /** A cached chat's store, its sends over the web core route of `owner`. */
  const storeOn = (
    owner: WebCoreConnection,
    commandDeadlineMs?: () => number,
    /** Holds each queue read until it resolves, as a slow read would. */
    readGate?: () => Promise<void>,
    persisted?: ConversationV2Persistence,
  ) => {
    const puts: ConversationV2CacheRecord[] = [];
    const cache: { record: ConversationV2CacheRecord | null } = {
      record: null,
    };
    const reads = { count: 0 };
    const persistence: ConversationV2Persistence = {
      get: async () => cache.record,
      put: async (record) => {
        puts.push(record);
        cache.record = record;
        return record;
      },
      activateAccountGeneration: async () => undefined,
      uncached: () => false,
      revokeAccount: async () => {
        cache.record = null;
      },
      close: () => undefined,
    };
    // The thread's snapshot read, as the binding reads it (CAN-6863).
    const readSnapshot = async (bound: ConversationBinding) => {
      reads.count += 1;
      await readGate?.();
      return {
        binding: bound,
        value: {
          protocolVersion: 2 as const,
          sessionId: 'session-1',
          stateVersion: '5',
          sessionStatus: 'OPEN' as const,
          messages: [],
          turns: [],
          pendingTurnCount: 0,
          hasMoreHistory: false,
          historyCursor: null,
          eventAfter: '0',
          streamResume: 'resume-1',
        },
      };
    };
    const store = createConversationV2Store({
      binding,
      readSnapshot,
      readOlder: () => Promise.reject(new Error('No older page here')),
      persistence: persisted ?? persistence,
      accountKey: 'account-1',
      authGeneration: 'generation-1',
      queueRoute: route(owner),
      ...(commandDeadlineMs === undefined ? {} : { commandDeadlineMs }),
    });
    return { store, puts, cache, reads };
  };
  const settled = async (done: () => boolean): Promise<void> => {
    for (let waited = 0; waited < 2_000 && !done(); waited += 10)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const webCoreSends = () =>
    calls.filter(({ method }) => method === 'core.chat.message.send');

  it('sends a posting row as retry when a sibling retries during its durable write', async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const invoke = jest.spyOn(owner.invoker, 'request');
    const indexedDB = sharedIndexedDB();
    const persisted = createConversationV2Persistence({ indexedDB });
    const sibling = createConversationV2Persistence({ indexedDB });
    let raced = false;
    const persistence: ConversationV2Persistence = {
      get: (...args) => persisted.get(...args),
      activateAccountGeneration: (...args) =>
        persisted.activateAccountGeneration(...args),
      uncached: (...args) => persisted.uncached(...args),
      revokeAccount: (...args) => persisted.revokeAccount(...args),
      close: () => persisted.close(),
      put: async (record) => {
        const posting = record.state.outbox.find(
          (entry) => entry.status === 'posting',
        );
        if (posting !== undefined && !raced) {
          raced = true;
          await sibling.put({
            ...record,
            updatedAtMs: record.updatedAtMs + 1,
            state: reduceConversationV2(
              {
                ...record.state,
                outbox: [{ ...posting, status: 'failed', attempts: 0 }],
              },
              {
                type: 'delivery.retry',
                clientRequestId: posting.clientRequestId,
              },
            ),
          });
        }
        return persisted.put(record);
      },
    };
    const { store } = storeOn(owner, undefined, undefined, persistence);
    try {
      await store.start();
      const key = store.send({ content: 'Plan the release' });
      await settled(() =>
        ['accepted', 'failed'].includes(
          store.getSnapshot().outbox[0]?.status ?? '',
        ),
      );
      expect(raced).toBe(true);
      expect(store.getSnapshot().outbox[0]?.status).toBe('accepted');
      expect(webCoreSends()).toHaveLength(1);
      expect(webCoreSends()[0]?.params).toMatchObject({ commandId: key });
      expect(invoke).toHaveBeenLastCalledWith(
        'core.chat.message.send',
        expect.anything(),
        {
          headers: expect.objectContaining({
            'X-Cloud-Turn-Delivery-Attempt': 'retry',
          }),
        },
      );
      expect(routeSends).toEqual([]);
    } finally {
      store.dispose();
      persisted.close();
      sibling.close();
    }
  });

  // SWAN Q1 (CAN-7196): a send whose answer never came may have been posted.
  // The composer says so, nothing sends it again on its own, and its Try again
  // replays it under the same request id, looked up first (CAN-6924).
  it.each([
    [
      'its connection dropped',
      {
        kind: 'unavailable',
        message: 'The cloud core connection dropped.',
        retry: { kind: 'same_idempotency_key' },
      },
    ],
    [
      'it was cut off',
      {
        kind: 'internal',
        message: 'The answer could not be read.',
        retry: { kind: 'never' },
      },
    ],
  ] as const)(
    'says a send may have sent when %s, and its Try again replays it once (CAN-7196)',
    async (_case, lost) => {
      sendRevision = 4;
      sendAnswer = accepted;
      const owner = open();
      await reach(owner, 'online');
      refusal = lost;
      const { store } = storeOn(owner);
      await store.start();
      const key = store.send({ content: 'Plan the release' });
      await settled(
        () => store.getSnapshot().outbox[0]?.status === 'uncertain',
      );
      const [entry] = createConversationV2FailureTracker().collect(
        store.getSnapshot().outbox,
      );
      expect(entry?.entry.status).toBe('uncertain');
      const notice = deliveryFailureNotice(entry!.entry);
      expect(notice).toBe(SEND_MAY_HAVE_SENT_NOTICE);
      expect(notice).not.toMatch(/fail|wasn't sent|idempotency/i);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(webCoreSends()).toHaveLength(1);
      refusal = null;
      store.retry(key);
      await settled(() =>
        ['accepted', undefined].includes(store.getSnapshot().outbox[0]?.status),
      );
      const sends = webCoreSends().map(({ params }) => params);
      expect(sends).toHaveLength(2);
      expect(sends[1]).toMatchObject({
        commandId: key,
        retryUncertain: true,
        revision: 4,
      });
      expect(routeSends).toEqual([]);
      store.dispose();
    },
  );

  // SWAN Q1 (CAN-7196): a queued message's command whose answer never came
  // may have applied. It goes once, the queue is read again so its row shows
  // what happened, and the composer says it couldn't confirm it.
  it.each([
    [
      'cancel',
      'core.chat.queue.entry.cancel',
      QUEUE_COMMAND_UNCONFIRMED_NOTICE,
    ],
    [
      'promote',
      'core.chat.queue.entry.force',
      QUEUE_COMMAND_UNCONFIRMED_NOTICE,
    ],
    ['edit', 'core.chat.queue.entry.update', QUEUE_EDIT_UNCONFIRMED_NOTICE],
  ] as const)(
    're-reads the queue after a %s whose answer never came, and says so (CAN-7196)',
    async (operation, method, copy) => {
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner);
      await store.start();
      const before = reads.count;
      refusal = {
        kind: 'unavailable',
        message: 'The cloud core connection dropped.',
        retry: { kind: 'same_idempotency_key' },
      };
      const error: unknown = await store
        .command(TURN, operation, {
          commandId: 'command-1',
          expectedStateVersion: '5',
          ...(operation === 'edit' ? { content: 'Updated' } : {}),
        })
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ uncertain: true });
      expect(
        queueCommandFailureNotice(
          error,
          operation === 'promote' ? 'force' : operation,
        ),
      ).toBe(copy);
      await settled(() => reads.count > before);
      expect(reads.count).toBe(before + 1);
      expect(calls.filter((call) => call.method === method)).toHaveLength(1);
      store.dispose();
    },
  );

  // SWAN guardrail (CAN-7196, 12:16 GMT 18 Nov, 04:46 GMT 19 Nov): only an
  // answer that never came reads as unconfirmed, by app-state's one check:
  // lost and never retried, or a same-key retry of kind unavailable or
  // deadline_exceeded (the client's own deadline after dispatch), less a
  // running rebuild's refusal by its exact code. Every error the core
  // answered keeps its own words. None is ever sent again on its own. The
  // shapes are app-state's shared table, which every such caller runs.
  // Every row of the table, through app-state's one check.
  it.each(KEYED_WRITE_OUTCOME_SHAPES.map((row) => [row.name, row] as const))(
    'the shared check reads %s as its table says (CAN-7196)',
    (_name, row) => {
      expect(isUnknownKeyedWriteOutcome(row.payload)).toBe(row.unknown);
    },
  );

  // A queue command declares no code a row would carry, so the rows with a
  // code are the check's own: here, each code-free shape through the route.
  it.each(
    KEYED_WRITE_OUTCOME_SHAPES.filter(
      (row) => row.payload.code === undefined,
    ).map((row) => [row.name, row] as const),
  )(
    'a Cancel, Run now or edit answered as %s says it couldn’t confirm it only when its answer never came, and goes once (CAN-7196)',
    async (name, row) => {
      const operations = [
        ['cancel', 'cancel', 'core.chat.queue.entry.cancel'],
        ['promote', 'force', 'core.chat.queue.entry.force'],
        ['edit', 'edit', 'core.chat.queue.entry.update'],
      ] as const;
      for (const [operation, notice, method] of operations) {
        const owner = open();
        await reach(owner, 'online');
        const { store, reads } = storeOn(owner);
        await store.start();
        const sent = (): number =>
          calls.filter((call) => call.method === method).length;
        const before = sent();
        const readsBefore = reads.count;
        refusal = row.payload;
        const error: unknown = await store
          .command(TURN, operation, {
            commandId: `command-${operation}-${name}`,
            expectedStateVersion: '5',
            ...(operation === 'edit' ? { content: 'Updated' } : {}),
          })
          .catch((caught: unknown) => caught);
        refusal = null;
        // CAN-7470: a shape the command's error schema doesn't declare, such
        // as a same-request retry on a keyed command, reaches the route as
        // the client's own undeclared error: an internal failure with no
        // code, which may have landed.
        const unknown =
          row.unknown ||
          !CORE_INSTRUCTION_DEFINITIONS[method].error.safeParse(row.payload)
            .success;
        const copy = queueCommandFailureNotice(error, notice);
        if (unknown)
          expect(copy).toBe(
            operation === 'edit'
              ? QUEUE_EDIT_UNCONFIRMED_NOTICE
              : QUEUE_COMMAND_UNCONFIRMED_NOTICE,
          );
        else expect(copy).not.toMatch(/confirm|may have/i);
        // Nothing sends it again on its own, whatever the shape.
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setTimeout(resolve, 0));
        expect(sent()).toBe(before + 1);
        // A notice that says the queue shows where things stand comes with
        // that read.
        if (unknown) expect(reads.count).toBeGreaterThan(readsBefore);
        store.dispose();
      }
    },
  );

  // SWAN (CAN-7196, 04:46 GMT 19 Nov): attempt history wins. Once a
  // command's answer never came, a retry under its key that is refused
  // before any write still says it couldn't confirm it, and the queue is
  // read again; a fresh command that refusal answers keeps its own words.
  it.each([
    ['cancel', 'cancel', 'core.chat.queue.entry.cancel'],
    ['promote', 'force', 'core.chat.queue.entry.force'],
    ['edit', 'edit', 'core.chat.queue.entry.update'],
  ] as const)(
    'keeps a %s retried after a timeout unconfirmed when the retry is refused before any write, and re-reads the queue (CAN-7196)',
    async (operation, notice, method) => {
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner);
      await store.start();
      const sent = (): number =>
        calls.filter((call) => call.method === method).length;
      // An answered refusal that asks for nothing again.
      const refusedBeforeWrite: CanopyErrorPayload = {
        kind: 'failed_precondition',
        message: 'The core said no.',
        retry: { kind: 'never' },
      };
      const rateLimited: CanopyErrorPayload = {
        kind: 'resource_exhausted',
        message: 'Too many changes. Try again in a moment.',
        retry: { kind: 'same_idempotency_key', delayMs: 2000 },
      };
      const run = (commandId: string): Promise<unknown> =>
        store
          .command(TURN, operation, {
            commandId,
            expectedStateVersion: '5',
            ...(operation === 'edit' ? { content: 'Updated' } : {}),
          })
          .catch((caught: unknown) => caught);
      const unconfirmedCopy =
        operation === 'edit'
          ? QUEUE_EDIT_UNCONFIRMED_NOTICE
          : QUEUE_COMMAND_UNCONFIRMED_NOTICE;

      // Fresh: the refusal is the core's own words.
      refusal = refusedBeforeWrite;
      const fresh = await run(`fresh-${operation}`);
      expect(queueCommandFailureNotice(fresh, notice)).not.toMatch(
        /confirm|may have/i,
      );

      // The client's own deadline after dispatch, then the same key again.
      refusal = {
        kind: 'deadline_exceeded',
        message: 'The request deadline passed.',
        retry: { kind: 'same_idempotency_key' },
      };
      const timedOut = await run(`retried-${operation}`);
      expect(queueCommandFailureNotice(timedOut, notice)).toBe(unconfirmedCopy);
      refusal = refusedBeforeWrite;
      const before = sent();
      const readsBefore = reads.count;
      const retried = await run(`retried-${operation}`);
      refusal = null;
      expect(queueCommandFailureNotice(retried, notice)).toBe(unconfirmedCopy);
      // Core refused this replay, but not for an ended hold: it proves
      // nothing about the first attempt, so nothing drops it.
      expect(retried).toMatchObject({ unconfirmed: true, holdGone: false });
      for (let tick = 0; tick < 20; tick += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reads.count).toBeGreaterThan(readsBefore);
      expect(sent()).toBe(before + 1);

      // SWAN's case: a timeout, then the same key answered with a rate limit.
      refusal = {
        kind: 'deadline_exceeded',
        message: 'The request deadline passed.',
        retry: { kind: 'same_idempotency_key' },
      };
      await run(`limited-${operation}`);
      refusal = rateLimited;
      const readsBeforeLimit = reads.count;
      const limited = await run(`limited-${operation}`);
      refusal = null;
      expect(queueCommandFailureNotice(limited, notice)).toBe(unconfirmedCopy);
      for (let tick = 0; tick < 20; tick += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reads.count).toBeGreaterThan(readsBeforeLimit);
      store.dispose();
    },
  );

  // CAN-7196 (SWAN 07:08 GMT 19 Nov): an edit whose answer never came is
  // kept, and Save again replays it under its key and hold. Only when Core
  // refuses that replay for its ended hold, by the exact reason the web core
  // carries, is the dead replay dropped: the notice still says it couldn't
  // confirm the edit and the queue is read again, nothing is sent until the
  // person saves again, and that Save takes a fresh hold and a fresh key. A
  // replay lost again, refused for any other reason, or naming an ended hold
  // only in its words keeps the attempt, its key and its hold.
  it.each([
    [
      'refused for its ended hold',
      {
        kind: 'failed_precondition',
        message: 'Queued turn edit protection is unavailable.',
        retry: { kind: 'never' },
        details: { reason: 'turn_edit_hold_expired' },
      },
      true,
    ],
    [
      'answered with the ended-hold reason but asking for the same key again',
      {
        kind: 'failed_precondition',
        message: 'Queued turn edit protection is unavailable.',
        retry: { kind: 'same_idempotency_key' },
        details: { reason: 'turn_edit_hold_expired' },
      },
      false,
    ],
    [
      'answered unavailable again',
      {
        kind: 'unavailable',
        message: 'The answer was lost again.',
        retry: { kind: 'never' },
      },
      false,
    ],
    [
      'refused for another reason',
      {
        kind: 'permission_denied',
        message: 'This chat can no longer be edited.',
        retry: { kind: 'never' },
      },
      false,
    ],
    [
      'refused naming an ended hold only in its words',
      {
        kind: 'failed_precondition',
        message: QUEUED_EDIT_HOLD_REJECTIONS.TURN_EDIT_HOLD_EXPIRED,
        retry: { kind: 'never' },
      },
      false,
    ],
  ] as const)(
    'reads a queued edit whose replay was %s as unconfirmed, and drops it for a fresh hold and key only for an ended hold (CAN-7196)',
    async (_case, replayAnswer: CanopyErrorPayload, dropped) => {
      const CLIENT_REQUEST = 'request-1';
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner);
      await store.start();
      const edits = (): Record<string, unknown>[] =>
        calls
          .filter((call) => call.method === 'core.chat.queue.entry.update')
          .map((call) => call.params);
      const inputs: ConversationCommandInput[] = [];
      let acquired = 0;
      const released: string[] = [];
      const commands: Parameters<
        typeof createConversationV2QueueCommands
      >[0]['commands'] = {
        retry: jest.fn(),
        editDelivery: jest.fn(),
        cancelDelivery: jest.fn(),
        reorderDelivery: jest.fn(),
        setDeliveryEditLock: jest.fn(),
        // A hold that Core grants each time it is asked, with its own id.
        createEditHold: () => {
          let holdId = '';
          return {
            acquire: async () => {
              acquired += 1;
              holdId = `hold-${acquired}`;
            },
            beginSave: () => holdId,
            saved: () => undefined,
            release: async () => {
              released.push(holdId);
            },
            dispose: () => undefined,
            checkExpiry: () => undefined,
            lose: () => undefined,
          };
        },
        command: async (turnId, operation, input) => {
          inputs.push(input);
          await store.command(turnId, operation, input);
        },
      };
      let ids = 0;
      const queue = createConversationV2QueueCommands({
        commands,
        getState: () => ({
          stateVersion: '5',
          queuedEditHoldSupported: true,
          activeExecution: null,
          acceptedTurnIdFor: (clientRequestId) =>
            clientRequestId === CLIENT_REQUEST ? TURN : undefined,
          entryRevisionOf: (turnId) => (turnId === TURN ? 2 : undefined),
        }),
        uuid: () => `command-${(ids += 1)}`,
      });
      const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
      const save = (): Promise<unknown> =>
        queue.edit(entry, 'Updated').catch((caught: unknown) => caught);
      const ticks = async (): Promise<void> => {
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setTimeout(resolve, 0));
      };

      // Save: its answer never came, so it may have landed.
      refusal = {
        kind: 'unavailable',
        message: 'The answer was lost.',
        retry: { kind: 'never' },
      };
      const lost = await save();
      expect(queueCommandFailureNotice(lost, 'edit')).toBe(
        QUEUE_EDIT_UNCONFIRMED_NOTICE,
      );
      expect(acquired).toBe(1);

      // Save again replays it under its key and hold.
      refusal = replayAnswer;
      const readsBefore = reads.count;
      const replay = await save();
      refusal = null;
      expect(queueCommandFailureNotice(replay, 'edit')).toBe(
        QUEUE_EDIT_UNCONFIRMED_NOTICE,
      );
      expect(replay).toMatchObject({ unconfirmed: true });
      expect((replay as ConversationTransportError).holdGone).toBe(dropped);
      await ticks();
      expect(reads.count).toBeGreaterThan(readsBefore);
      // Nothing is sent, and no hold is taken, until the person saves again.
      expect(edits()).toHaveLength(2);
      expect(acquired).toBe(1);

      // The third Save.
      await save();
      await ticks();
      expect(inputs.map((input) => [input.commandId, input.holdId])).toEqual(
        dropped
          ? [
              ['command-1', 'hold-1'],
              ['command-1', 'hold-1'],
              // A fresh hold and a fresh key, at the current revision.
              ['command-2', 'hold-2'],
            ]
          : [
              ['command-1', 'hold-1'],
              ['command-1', 'hold-1'],
              // Still unconfirmed: the same key and hold once more.
              ['command-1', 'hold-1'],
            ],
      );
      expect(edits().map((params) => params.mutation)).toEqual([
        { kind: 'edit', text: 'Updated', acquisitionId: 'hold-1' },
        { kind: 'edit', text: 'Updated', acquisitionId: 'hold-1' },
        {
          kind: 'edit',
          text: 'Updated',
          acquisitionId: dropped ? 'hold-2' : 'hold-1',
        },
      ]);
      expect(inputs.every((input) => input.entryRevision === 2)).toBe(true);
      expect(acquired).toBe(dropped ? 2 : 1);
      store.dispose();
    },
  );

  // CAN-7196 (review round 8): the host gives up on a command at its own
  // bound while the request is still out, so Save again can reach the route
  // under the same key before the first attempt answers. That first attempt
  // may still land, so a refusal of the retry says it couldn't confirm it and
  // reads the queue again; it is never sent again on its own.
  it.each([
    ['cancel', 'cancel', 'core.chat.queue.entry.cancel'],
    ['promote', 'force', 'core.chat.queue.entry.force'],
    ['edit', 'edit', 'core.chat.queue.entry.update'],
  ] as const)(
    'keeps a %s retried while its first attempt is still out unconfirmed when the retry is refused (CAN-7196)',
    async (operation, notice, method) => {
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner);
      await store.start();
      const run = (): Promise<unknown> =>
        store
          .command(TURN, operation, {
            commandId: `out-${operation}`,
            expectedStateVersion: '5',
            ...(operation === 'edit' ? { content: 'Updated' } : {}),
          })
          .catch((caught: unknown) => caught);
      // The first attempt is still out: the host gave up on it at its bound.
      answerAfterMs = 1_000;
      const first = run();
      await settled(
        () => calls.filter((call) => call.method === method).length === 1,
      );
      // Save again, under the same key, is refused before the first answers.
      answerAfterMs = 0;
      refusal = {
        kind: 'failed_precondition',
        message: 'The core said no.',
        retry: { kind: 'never' },
      };
      const readsBefore = reads.count;
      const retried = await run();
      refusal = null;
      expect(retried).toMatchObject({ uncertain: true, unconfirmed: true });
      expect(queueCommandFailureNotice(retried, notice)).toBe(
        operation === 'edit'
          ? QUEUE_EDIT_UNCONFIRMED_NOTICE
          : QUEUE_COMMAND_UNCONFIRMED_NOTICE,
      );
      await settled(() => reads.count > readsBefore);
      expect(reads.count).toBeGreaterThan(readsBefore);
      await first;
      expect(calls.filter((call) => call.method === method)).toHaveLength(2);
      store.dispose();
    },
  );

  // CAN-7196 (SWAN 07:08 GMT 19 Nov): the person must see whether an edit
  // landed before they can save it again, so a command that may have landed
  // is answered only once the queue it re-read is in the chat's state.
  it.each([
    ['cancel', 'cancel'],
    ['promote', 'force'],
    ['edit', 'edit'],
  ] as const)(
    'answers a %s that may have landed only once its queue re-read is in (CAN-7196)',
    async (operation, notice) => {
      const owner = open();
      await reach(owner, 'online');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gated = false;
      const { store, reads } = storeOn(owner, undefined, () =>
        gated ? held : Promise.resolve(),
      );
      await store.start();
      refusal = {
        kind: 'unavailable',
        message: 'The answer was lost.',
        retry: { kind: 'never' },
      };
      gated = true;
      const readsBefore = reads.count;
      let answered = false;
      const answer = store
        .command(TURN, operation, {
          commandId: `read-${operation}`,
          expectedStateVersion: '5',
          ...(operation === 'edit' ? { content: 'Updated' } : {}),
        })
        .catch((caught: unknown) => caught)
        .finally(() => {
          answered = true;
        });
      await settled(() => reads.count > readsBefore);
      for (let tick = 0; tick < 20; tick += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
      // The queue read is still out: nothing is answered yet.
      expect(answered).toBe(false);
      refusal = null;
      release();
      const error = await answer;
      expect(queueCommandFailureNotice(error, notice)).toBe(
        operation === 'edit'
          ? QUEUE_EDIT_UNCONFIRMED_NOTICE
          : QUEUE_COMMAND_UNCONFIRMED_NOTICE,
      );
      store.dispose();
    },
  );

  // CAN-7196 (SWAN 07:52 GMT 19 Nov, (B)): when the queue re-read fails, the
  // person still can't see whether the edit landed. The answer says the
  // queue is still being checked, the store reads again on its capped
  // backoff, and Save sends nothing until a read is in. Once one is, Save
  // goes through.
  const queueReadHarness = async () => {
    const CLIENT_REQUEST = 'request-1';
    const owner = open();
    await reach(owner, 'online');
    const reading = { fail: false };
    const { store, reads } = storeOn(owner, undefined, () =>
      reading.fail
        ? Promise.reject(
            new ConversationTransportError('The read failed.', {
              retryable: true,
            }),
          )
        : Promise.resolve(),
    );
    await store.start();
    const edits = (): number =>
      calls.filter((call) => call.method === 'core.chat.queue.entry.update')
        .length;
    const commands: Parameters<
      typeof createConversationV2QueueCommands
    >[0]['commands'] = {
      retry: jest.fn(),
      editDelivery: jest.fn(),
      cancelDelivery: jest.fn(),
      reorderDelivery: jest.fn(),
      setDeliveryEditLock: jest.fn(),
      createEditHold: () => {
        throw new Error('holds are off in this chat');
      },
      command: (turnId, operation, input) =>
        store.command(turnId, operation, input),
    };
    const queue = createConversationV2QueueCommands({
      commands,
      getState: () => ({
        stateVersion: '5',
        queuedEditHoldSupported: false,
        activeExecution: null,
        acceptedTurnIdFor: (clientRequestId) =>
          clientRequestId === CLIENT_REQUEST ? TURN : undefined,
        entryRevisionOf: (turnId) => (turnId === TURN ? 2 : undefined),
      }),
      uuid: () => 'command-1',
    });
    const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
    const save = (): Promise<unknown> =>
      queue.edit(entry, 'Updated').catch((caught: unknown) => caught);
    // Save: the answer is lost and the queue read fails.
    refusal = {
      kind: 'unavailable',
      message: 'The answer was lost.',
      retry: { kind: 'never' },
    };
    reading.fail = true;
    const first = await save();
    refusal = null;
    return { store, reads, reading, edits, save, first, queue, entry };
  };

  it('blocks Save on an edit whose queue re-read failed until a read on the backoff is in, then lets it through (CAN-7196)', async () => {
    const { store, reads, reading, edits, save, first, queue, entry } =
      await queueReadHarness();
    expect(queueCommandFailureNotice(first, 'edit')).toBe(
      QUEUE_EDIT_UNREAD_NOTICE,
    );
    expect(QUEUE_EDIT_UNREAD_NOTICE).not.toMatch(/try again|button|[–—]/i);
    const { queueRead } = first as ConversationTransportError;
    expect(queueRead).toBeDefined();
    if (queueRead === undefined) return;
    // Save is blocked, and says the same.
    const blocked = await save();
    expect(queueCommandFailureNotice(blocked, 'edit')).toBe(
      QUEUE_EDIT_UNREAD_NOTICE,
    );
    expect(edits()).toBe(1);
    // The store reads again on its backoff, and those reads fail too.
    const readsAtFailure = reads.count;
    await settled(() => reads.count >= readsAtFailure + 2);
    expect(reads.count).toBeGreaterThanOrEqual(readsAtFailure + 2);
    expect(queueCommandFailureNotice(await save(), 'edit')).toBe(
      QUEUE_EDIT_UNREAD_NOTICE,
    );
    expect(edits()).toBe(1);
    // A read on the backoff is in: the queue shows, and Save goes through.
    reading.fail = false;
    await queueRead.shown;
    await queue.edit(entry, 'Updated');
    expect(edits()).toBe(2);
    store.dispose();
  });

  it('stops reading the queue again once the store is torn down mid-retry (CAN-7196)', async () => {
    const { store, reads, first } = await queueReadHarness();
    expect(queueCommandFailureNotice(first, 'edit')).toBe(
      QUEUE_EDIT_UNREAD_NOTICE,
    );
    const readsAtFailure = reads.count;
    await settled(() => reads.count > readsAtFailure);
    store.dispose();
    const readsAtTeardown = reads.count;
    // Past the next three backoff waits (250, 500 and 1000 ms).
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(reads.count).toBe(readsAtTeardown);
  });

  // CAN-7196 (SWAN 07:08 GMT 19 Nov): the host gives up on an edit at its own
  // bound while the request may still be out. Until that request settles, its
  // queue re-read with it, Save on the entry sends nothing; a Save after it
  // goes through.
  it('sends no Save on an edit until its earlier request settles, though the host gave up on it at its bound (CAN-7196)', async () => {
    jest.useFakeTimers();
    try {
      const CLIENT_REQUEST = 'request-1';
      const inputs: ConversationCommandInput[] = [];
      let finish: (error: unknown) => void = () => undefined;
      const commands: Parameters<
        typeof createConversationV2QueueCommands
      >[0]['commands'] = {
        retry: jest.fn(),
        editDelivery: jest.fn(),
        cancelDelivery: jest.fn(),
        reorderDelivery: jest.fn(),
        setDeliveryEditLock: jest.fn(),
        createEditHold: () => {
          throw new Error('holds are off in this chat');
        },
        command: (_turnId, _operation, input) => {
          inputs.push(input);
          if (inputs.length > 1) return Promise.resolve();
          return new Promise<void>((_resolve, reject) => {
            finish = reject;
          });
        },
      };
      const queue = createConversationV2QueueCommands({
        commands,
        getState: () => ({
          stateVersion: '12',
          queuedEditHoldSupported: false,
          activeExecution: null,
          acceptedTurnIdFor: (clientRequestId) =>
            clientRequestId === CLIENT_REQUEST ? TURN : undefined,
          entryRevisionOf: (turnId) => (turnId === TURN ? 2 : undefined),
        }),
        uuid: () => 'command-1',
      });
      const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
      const first = queue
        .edit(entry, 'new text')
        .catch((caught: unknown) => caught);
      await jest.advanceTimersByTimeAsync(
        conversationRequestBound('edit').timeoutMs,
      );
      expect(await first).toMatchObject({ uncertain: true });
      // The request is still out: Save again sends nothing.
      const blocked: unknown = await queue
        .edit(entry, 'new text')
        .catch((caught: unknown) => caught);
      expect(queueCommandFailureNotice(blocked, 'edit')).toBe(
        QUEUE_EDIT_UNCONFIRMED_NOTICE,
      );
      expect(inputs).toHaveLength(1);
      // It settles, its queue re-read with it; the next Save goes through.
      finish(
        new ConversationTransportError('The answer was lost.', {
          uncertain: true,
          retryable: true,
        }),
      );
      await jest.advanceTimersByTimeAsync(0);
      await queue.edit(entry, 'new text');
      expect(inputs.map((input) => input.commandId)).toEqual([
        'command-1',
        'command-1',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  // CAN-7196 (review round 9): a gate on the queue read holds every Save on
  // the entry, whether or not an attempt is still kept, and however late the
  // answer that carries it arrives.
  const queueReadGateQueue = (
    answer: (input: ConversationCommandInput, count: number) => Promise<void>,
  ) => {
    const CLIENT_REQUEST = 'request-1';
    const inputs: ConversationCommandInput[] = [];
    let ids = 0;
    const commands: Parameters<
      typeof createConversationV2QueueCommands
    >[0]['commands'] = {
      retry: jest.fn(),
      editDelivery: jest.fn(),
      cancelDelivery: jest.fn(),
      reorderDelivery: jest.fn(),
      setDeliveryEditLock: jest.fn(),
      createEditHold: () => {
        throw new Error('holds are off in this chat');
      },
      command: (_turnId, _operation, input) => {
        inputs.push(input);
        return answer(input, inputs.length);
      },
    };
    const queue = createConversationV2QueueCommands({
      commands,
      getState: () => ({
        stateVersion: '12',
        queuedEditHoldSupported: false,
        activeExecution: null,
        acceptedTurnIdFor: (clientRequestId) =>
          clientRequestId === CLIENT_REQUEST ? TURN : undefined,
        entryRevisionOf: (turnId) => (turnId === TURN ? 2 : undefined),
      }),
      uuid: () => `command-${(ids += 1)}`,
    });
    const entry = `conversation-v2-request:${CLIENT_REQUEST}`;
    return {
      inputs,
      save: (): Promise<unknown> =>
        queue.edit(entry, 'new text').catch((caught: unknown) => caught),
    };
  };
  const unshownQueueRead = () => {
    let show: () => void = () => undefined;
    const shown = new Promise<boolean>((resolve) => {
      show = () => resolve(true);
    });
    return { queueRead: { shown }, show };
  };

  it('sends no Save after a replay dropped for its ended hold until its queue read is in (CAN-7196)', async () => {
    const { queueRead, show } = unshownQueueRead();
    const { inputs, save } = queueReadGateQueue(async (_input, count) => {
      if (count === 1)
        throw new ConversationTransportError('The answer was lost.', {
          uncertain: true,
          retryable: true,
        });
      if (count === 2)
        // Refused for its ended hold, and the queue couldn't be read again.
        throw new ConversationTransportError(
          'Queued turn edit protection is unavailable.',
          { uncertain: true, unconfirmed: true, holdGone: true, queueRead },
        );
    });
    await save();
    await save();
    expect(inputs).toHaveLength(2);
    // The attempt is gone, but the queue read isn't in: nothing is sent.
    const blocked = await save();
    expect(queueCommandFailureNotice(blocked, 'edit')).toBe(
      QUEUE_EDIT_UNREAD_NOTICE,
    );
    expect(inputs).toHaveLength(2);
    show();
    await queueRead.shown;
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    await save();
    expect(inputs.map((input) => input.commandId)).toEqual([
      'command-1',
      'command-1',
      'command-2',
    ]);
  });

  it('sends no Save on an edit whose late answer waits on its queue read, after the host gave up on it at its bound (CAN-7196)', async () => {
    jest.useFakeTimers();
    try {
      const { queueRead, show } = unshownQueueRead();
      let late: (error: unknown) => void = () => undefined;
      const { inputs, save } = queueReadGateQueue((_input, count) =>
        count === 1
          ? new Promise<void>((_resolve, reject) => {
              late = reject;
            })
          : Promise.resolve(),
      );
      const first = save();
      await jest.advanceTimersByTimeAsync(
        conversationRequestBound('edit').timeoutMs,
      );
      expect(await first).toMatchObject({ uncertain: true });
      // The answer comes after the host gave up: its queue read isn't in.
      late(
        new ConversationTransportError('The answer was lost.', {
          uncertain: true,
          retryable: true,
          queueRead,
        }),
      );
      await jest.advanceTimersByTimeAsync(0);
      const blocked = await save();
      expect(queueCommandFailureNotice(blocked, 'edit')).toBe(
        QUEUE_EDIT_UNREAD_NOTICE,
      );
      expect(inputs).toHaveLength(1);
      show();
      await jest.advanceTimersByTimeAsync(0);
      await save();
      expect(inputs.map((input) => input.commandId)).toEqual([
        'command-1',
        'command-1',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  // SWAN (CAN-7196, 05:45 GMT 19 Nov): no keyed operation may yet carry the
  // cloud refusal's mark (a create resume re-runs its gates after a write), so
  // a queued command's 402 reads couldn't confirm, with the credits code or
  // without it, and the composer sees the code only as it came.
  it('reads a queued command refused for credits as unconfirmed, with or without the cloud code, and passes the code through as it came (CAN-7196)', async () => {
    const owner = open();
    await reach(owner, 'online');
    const { store } = storeOn(owner);
    await store.start();
    const run = (commandId: string): Promise<unknown> =>
      store
        .command(TURN, 'cancel', { commandId, expectedStateVersion: '5' })
        .catch((caught: unknown) => caught);
    refusal = {
      kind: 'resource_exhausted',
      message: 'Not enough AI credits to continue.',
      retry: { kind: 'same_idempotency_key' },
      details: { reason: 'cloud_refused', cloudCode: 'INSUFFICIENT_CREDITS' },
    };
    const coded = await run('coded-cancel');
    expect(coded).toBeInstanceOf(ConversationTransportError);
    expect(coded).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      unconfirmed: true,
    });
    expect(queueCommandFailureNotice(coded, 'cancel')).toBe(
      QUEUE_COMMAND_UNCONFIRMED_NOTICE,
    );
    refusal = {
      kind: 'resource_exhausted',
      message: 'Not enough AI credits to continue: INSUFFICIENT_CREDITS.',
      retry: { kind: 'same_idempotency_key' },
    };
    const uncoded = await run('uncoded-cancel');
    refusal = null;
    expect(uncoded).toBeInstanceOf(ConversationTransportError);
    expect(uncoded).toMatchObject({ unconfirmed: true });
    expect((uncoded as ConversationTransportError).code).toBeUndefined();
    expect(queueCommandFailureNotice(uncoded, 'cancel')).toBe(
      QUEUE_COMMAND_UNCONFIRMED_NOTICE,
    );
    store.dispose();
  });

  // CAN-7196: the host gives up on a queued message's command at its
  // request bound while the web core may still apply it. The queue is read
  // again then, while the command is still pending, and nothing is resent.
  it.each([
    ['cancel', 'core.chat.queue.entry.cancel'],
    ['promote', 'core.chat.queue.entry.force'],
    ['edit', 'core.chat.queue.entry.update'],
  ] as const)(
    're-reads the queue when a %s is still pending at its deadline, and sends it once (CAN-7196)',
    async (operation, method) => {
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner, () => 50);
      await store.start();
      const before = reads.count;
      answerAfterMs = 1_000;
      let done = false;
      const pending = store
        .command(TURN, operation, {
          commandId: `command-${operation}`,
          expectedStateVersion: '5',
          ...(operation === 'edit' ? { content: 'Updated' } : {}),
        })
        .catch(() => undefined)
        .finally(() => {
          done = true;
        });
      await settled(() => reads.count > before);
      expect(done).toBe(false);
      expect(reads.count).toBeGreaterThan(before);
      expect(calls.filter((call) => call.method === method)).toHaveLength(1);
      answerAfterMs = 0;
      await pending;
      expect(calls.filter((call) => call.method === method)).toHaveLength(1);
      store.dispose();
    },
  );

  // SWAN (CAN-7196): a command retried after Core forgot its first attempt
  // is answered as the declared revision conflict with reason retry_expired.
  // The binding reads the queue again and says the message changed, never
  // that it failed.
  it.each(['cancel', 'promote', 'edit'] as const)(
    'reads an expired %s retry as a reload that says the message changed (CAN-7196)',
    async (operation) => {
      const owner = open();
      await reach(owner, 'online');
      const { store, reads } = storeOn(owner);
      await store.start();
      const before = reads.count;
      refusal = {
        kind: 'conflict',
        message: 'The queue changed since that attempt.',
        code: 'core.chat.revisionConflict',
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
        details: { reason: 'retry_expired' },
      };
      const error: unknown = await store
        .command(TURN, operation, {
          commandId: 'command-1',
          expectedStateVersion: '5',
          ...(operation === 'edit' ? { content: 'Updated' } : {}),
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConversationCommandRecoveredError);
      expect(error).toMatchObject({ reason: 'retry_expired' });
      const notice = queueCommandFailureNotice(
        error,
        operation === 'promote' ? 'force' : operation,
      );
      expect(notice).toBe(
        'This message changed while you were away, so the queue was reloaded.',
      );
      expect(notice).not.toMatch(/fail/i);
      await settled(() => reads.count > before);
      expect(reads.count).toBe(before + 1);
      store.dispose();
    },
  );

  it.each([
    ['an expired retry stops at the reload', 'retry_expired', 1],
    ['an ordinary conflict tries once more', undefined, 2],
  ] as const)(
    'Run now: %s (CAN-7196)',
    async (_case, reason, expectedCalls) => {
      const CLIENT_REQUEST = 'request-1';
      const inputs: ConversationCommandInput[] = [];
      const commands: Parameters<
        typeof createConversationV2QueueCommands
      >[0]['commands'] = {
        retry: jest.fn(),
        editDelivery: jest.fn(),
        cancelDelivery: jest.fn(),
        reorderDelivery: jest.fn(),
        setDeliveryEditLock: jest.fn(),
        createEditHold: () => {
          throw new Error('holds are off in this chat');
        },
        command: async (_turnId, _operation, input) => {
          inputs.push(input);
          if (inputs.length > 1) return;
          throw new ConversationCommandRecoveredError(
            'CONVERSATION_VERSION_CONFLICT',
            '13',
            reason,
          );
        },
      };
      let ids = 0;
      const queue = createConversationV2QueueCommands({
        commands,
        getState: () => ({
          stateVersion: '12',
          queuedEditHoldSupported: false,
          activeExecution: null,
          acceptedTurnIdFor: (clientRequestId) =>
            clientRequestId === CLIENT_REQUEST ? TURN : undefined,
        }),
        uuid: () => `command-${++ids}`,
      });
      const forced = queue.force(`conversation-v2-request:${CLIENT_REQUEST}`);
      if (reason === 'retry_expired')
        await expect(forced).rejects.toMatchObject({ reason });
      else await expect(forced).resolves.toEqual({ kind: 'submitted' });
      expect(inputs).toHaveLength(expectedCalls);
    },
  );

  // SWAN Q2 (CAN-7196): a closing connection answers every call `cancelled`,
  // and the stores it served have already been disposed (an account change)
  // or revoked (a sign-out). Nothing the fenced answer says reaches the cache
  // a later session reads, or the page.
  it.each(['an account change', 'a sign-out'] as const)(
    'keeps a send the connection closed under out of the next session after %s (CAN-7196)',
    async (ending) => {
      answerAfterMs = 200;
      const owner = open();
      await reach(owner, 'online');
      const { store, puts, cache } = storeOn(owner);
      await store.start();
      store.send({ content: 'Plan the release' });
      await settled(() => webCoreSends().length > 0);
      expect(webCoreSends()).toHaveLength(1);
      let notified = 0;
      store.subscribe(() => {
        notified += 1;
      });
      if (ending === 'a sign-out') await store.revokeAccount();
      else store.dispose();
      const written = puts.length;
      const shown = notified;
      await owner.close(ending === 'a sign-out' ? 'sign_out' : undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(puts).toHaveLength(written);
      expect(notified).toBe(shown);
      // The next session reads no failed row and no error from it.
      expect(
        (cache.record?.state.outbox ?? []).filter(
          (entry) => entry.status === 'failed' || entry.lastError !== undefined,
        ),
      ).toEqual([]);
    },
  );

  it('answers a keyed replay with the same facts as the first send', async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const first = await send(owner);
    const replay = await send(owner);
    expect(first?.value).toMatchObject({ replayed: false });
    expect(replay?.value).toEqual({ ...first?.value, replayed: true });
  });

  it("keeps the REST route's code and retry delay on a refusal, so the composer reads it as before", async () => {
    const owner = open();
    await reach(owner, 'online');
    refusal = {
      kind: 'failed_precondition',
      message: 'Model routing is still in progress. Try again in a moment.',
      retry: { kind: 'same_idempotency_key', delayMs: 1000 },
      details: {
        reason: 'cloud_refused',
        cloudCode: 'model_routing_in_progress',
      },
    };
    await expect(send(owner)).rejects.toMatchObject({
      status: 409,
      code: 'model_routing_in_progress',
      retryable: true,
      retryAfterMs: 1000,
      uncertain: false,
    });
  });

  it("sends a shared chat recipient's message over the web core in their owner's task scope, as REST's turn would (CAN-6924)", async () => {
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    const sent = await webCoreQueueRoute(() => ({
      connection: owner,
      workspaceId: PROJECT,
      worktreeId: TASK,
      chatId: CHAT,
      recipient: true,
    })).send({ binding, input });
    expect(sent?.value).toMatchObject({ replayed: false });
    expect(webCoreSends().map(({ params }) => params)).toEqual([
      expect.objectContaining({
        scope: { workspaceId: PROJECT, worktreeId: TASK },
        chatId: CHAT,
      }),
    ]);
  });

  it("refuses a shared chat recipient's send made offline after a revision 6 decision, posting it neither to the core nor over REST (CAN-6924)", async () => {
    const owner = open();
    await reach(owner, 'online');
    let state: 'online' | 'offline' = 'online';
    // The real connection behind one that drops; offline it has no manifest.
    const flaky: WebCoreConnection = {
      getSnapshot: () => ({ ...owner.getSnapshot(), state }),
      subscribe: owner.subscribe,
      signal: owner.signal,
      close: () => Promise.resolve(),
      schemaRevision: (method) =>
        state !== 'online'
          ? 1
          : method === 'core.chat.events'
            ? 6
            : (owner.schemaRevision?.(method) ?? 1),
      invoker: owner.invoker,
    };
    const shell = {
      chatSummaries: [],
      workspaces: [],
      worktrees: [],
    } as unknown as RemoteControlSessionShellState;
    const shared = {
      'cloud:chat-1': { workspaceId: PROJECT, worktreeId: TASK },
    };
    const route = webCoreQueueRoute(() => {
      const scope = webCoreCommandScope(shell, shared, flaky, 'cloud:chat-1');
      return scope === null
        ? null
        : { connection: flaky, ...scope, chatId: CHAT };
    });
    // Decided online at revision 6, as the page's reads decide it.
    expect(webCoreCommandScope(shell, shared, flaky, 'cloud:chat-1')).not.toBe(
      null,
    );
    state = 'offline';
    await expect(route.send({ binding, input })).rejects.toMatchObject({
      message: "Cloud chats are offline. Your message wasn't sent.",
      status: 503,
    });
    expect(calls).toEqual([]);
  });

  it.each([
    [
      'moved',
      {
        workspaceId: PROJECT,
        worktreeId: '88888888-8888-4888-8888-888888888888',
      },
      2,
    ],
    ['no longer shared', null, 1],
    [
      'still listed under the same task',
      { workspaceId: PROJECT, worktreeId: TASK },
      1,
    ],
  ] as const)(
    "rechecks a shared chat recipient's send its stale scope refused, and resends it once under the same key only when the chat %s (CAN-6924)",
    async (_case, refreshed, attempts) => {
      sendAnswer = accepted;
      // The chat moved: the core takes the refreshed scope, or the old one
      // when the refresh found nothing new to take.
      currentScope =
        attempts === 2 && refreshed !== null
          ? refreshed
          : { workspaceId: PROJECT, worktreeId: 'unlisted' };
      const owner = open();
      await reach(owner, 'online');
      const recheckShare = jest.fn(async () => refreshed);
      const sending = webCoreQueueRoute(
        () => ({
          connection: owner,
          workspaceId: PROJECT,
          worktreeId: TASK,
          chatId: CHAT,
          recipient: true,
        }),
        recheckShare,
      ).send({ binding, input });
      if (attempts === 2)
        await expect(sending).resolves.toMatchObject({
          value: { replayed: false },
        });
      else await expect(sending).rejects.toMatchObject({ status: 404 });
      expect(recheckShare).toHaveBeenCalledTimes(1);
      const sends = webCoreSends().map(({ params }) => params);
      expect(sends).toHaveLength(attempts);
      expect(sends.map((params) => params.scope)).toEqual(
        [{ workspaceId: PROJECT, worktreeId: TASK }, refreshed].slice(
          0,
          attempts,
        ),
      );
      // The resend is the same command under the same key.
      expect(new Set(sends.map((params) => params.commandId)).size).toBe(1);
      expect(
        new Set(sends.map((params) => JSON.stringify(params._meta))).size,
      ).toBe(1);
    },
  );

  it("never rechecks an owner's send its scope refused", async () => {
    currentScope = { workspaceId: PROJECT, worktreeId: 'unlisted' };
    const owner = open();
    await reach(owner, 'online');
    const recheckShare = jest.fn(async () => null);
    await expect(
      webCoreQueueRoute(
        () => ({
          connection: owner,
          workspaceId: PROJECT,
          worktreeId: TASK,
          chatId: CHAT,
        }),
        recheckShare,
      ).send({ binding, input }),
    ).rejects.toMatchObject({ status: 404 });
    expect(recheckShare).not.toHaveBeenCalled();
    expect(webCoreSends()).toHaveLength(1);
  });

  it('refuses here a send the web core cannot carry, and one with no web core target, posting nothing (CAN-6924)', async () => {
    const owner = open();
    await reach(owner, 'online');
    for (const refused of [
      send(owner, { content: [{ type: 'text', text: 'x' }] }),
      // A thinking reset needs revision 4; this connection advertises 2.
      send(owner, { thinkingEffort: null }),
      send(owner, { cloudAttachments: [{ path: 'no id' }] }),
      route(owner).send({ binding: { ...binding, protocolVersion: 1 }, input }),
    ])
      await expect(refused).rejects.toMatchObject({
        message: GENERIC_FAILURE_MESSAGE,
        retryable: false,
        uncertain: false,
      });
    // No connection: refused as offline.
    await expect(
      webCoreQueueRoute(() => null).send({ binding, input }),
    ).rejects.toMatchObject({ status: 503, uncertain: false });
    expect(calls).toEqual([]);
    expect(routeSends).toEqual([]);
  });

  it('refuses a send while offline, posting it neither to the core nor over REST (CAN-7248)', async () => {
    const owner = open({ down: true });
    await reach(owner, 'offline');
    await expect(send(owner)).rejects.toMatchObject({
      message: "Cloud chats are offline. Your message wasn't sent.",
      status: 503,
      retryable: false,
      uncertain: false,
    });
    expect(calls).toEqual([]);
  });

  it('holds a send made during the first connect and sends it over the web core once online (CAN-7248)', async () => {
    sendAnswer = accepted;
    const owner = open();
    expect(owner.getSnapshot().state).toBe('connecting');
    const sent = send(owner);
    expect(sent).not.toBeNull();
    await expect(sent).resolves.toMatchObject({
      value: { sessionId: 'session-1' },
    });
    expect(calls.map(({ method }) => method)).toEqual([
      'core.chat.message.send',
    ]);
  });

  it('sends a thinking reset and an uncertain retry at revision 4 (CAN-6924)', async () => {
    sendRevision = 4;
    sendAnswer = accepted;
    const owner = open();
    await reach(owner, 'online');
    await send(owner, { thinkingEffort: null });
    await send(owner, { retryUncertain: true });
    await send(owner);
    expect(calls.map(({ params }) => params)).toEqual([
      expect.objectContaining({
        modelConfig: { thinkingLevel: null, fastMode: true },
        revision: 4,
      }),
      expect.objectContaining({ retryUncertain: true, revision: 4 }),
      // Nothing revision 4 adds: the send stays at 2.
      expect.objectContaining({ revision: 2 }),
    ]);
    expect(calls[0]!.params).not.toHaveProperty('retryUncertain');
    expect(calls[2]!.params).not.toHaveProperty('retryUncertain');
  });

  it('refuses here every send while the connection does not advertise revision 2 (CAN-6924)', async () => {
    advertiseSendRevision = false;
    const owner = open();
    await reach(owner, 'online');
    await expect(send(owner)).rejects.toMatchObject({ retryable: false });
    expect(calls).toEqual([]);
    expect(routeSends).toEqual([]);
  });

  it("holds a shared chat recipient's send until the connection first says it serves their chat, then sends it over the web core (CAN-6924)", async () => {
    eventsRevision = 6;
    sendAnswer = accepted;
    const owner = open();
    expect(owner.getSnapshot().state).toBe('connecting');
    const shell = {
      chatSummaries: [],
      workspaces: [],
      worktrees: [],
    } as unknown as RemoteControlSessionShellState;
    const shared = {
      'cloud:chat-1': { workspaceId: PROJECT, worktreeId: TASK },
    };
    // As the page's target: none until the connection names recipients' chats.
    const sent = webCoreQueueRoute(
      () => {
        const scope = webCoreCommandScope(shell, shared, owner, 'cloud:chat-1');
        return scope === null
          ? null
          : { connection: owner, ...scope, chatId: CHAT };
      },
      undefined,
      () => owner,
    ).send({ binding, input });
    await expect(sent).resolves.toMatchObject({ value: { replayed: false } });
    expect(webCoreSends().map(({ params }) => params.scope)).toEqual([
      { workspaceId: PROJECT, worktreeId: TASK },
    ]);
    expect(routeSends).toEqual([]);
  });
});

describe("a cloud chat's queue from the web core snapshot (CAN-6509)", () => {
  const REQUEST = 'request-1';
  /** The REST store's queued turn: an older read of the same entry. */
  const storeView = (stateVersion: string) => ({
    stateVersion,
    queuedEditHoldSupported: false,
    activeExecution: null,
    localDeliveries: [],
    transcript: [],
    acceptedQueuedTurns: [
      {
        turnId: TURN,
        queueOrder: '1',
        clientRequestId: REQUEST,
        userMessageId: 'message-1',
        inferenceRunId: null,
        assistantMessageId: null,
        status: 'QUEUED' as const,
        revision: 1,
      },
    ],
    queuedMessages: [
      {
        id: 'message-1',
        seq: 1,
        role: 'USER' as const,
        content: 'Old text',
        createdAt: '2026-11-12T10:00:00.000Z',
        updatedAt: '2026-11-12T10:00:00.000Z',
        turnId: TURN,
      },
    ],
  });
  const webCoreQueue = (
    stateVersion: string,
    entries: Partial<WebCoreQueue['entries'][number]>[] = [{}],
    sessionId = 'session-1',
  ): WebCoreQueue => ({
    sessionId,
    stateVersion,
    entries: entries.map((entry, index) => ({
      turnId: index === 0 ? TURN : `turn-${index}`,
      clientRequestId: index === 0 ? REQUEST : `request-${index + 1}`,
      messageId: `message-${index + 1}`,
      queueOrder: String(index + 1),
      revision: 2,
      enqueuedAtMs: 7,
      text: 'New text',
      promptSource: 'human',
      hasAttachments: false,
      ...entry,
    })),
  });
  const rows = (
    view: Parameters<typeof projectConversationV2QueuedMessages>[0],
  ) =>
    projectConversationV2QueuedMessages(view).map(
      ({ id, text, delivering }) => ({ id, text, delivering }),
    );
  const inputsOf = async (
    view: Parameters<typeof queueCommandStateOf>[0],
  ): Promise<{ turnId: string; input: ConversationCommandInput }[]> => {
    const sent: { turnId: string; input: ConversationCommandInput }[] = [];
    const queue = createConversationV2QueueCommands({
      commands: {
        retry: jest.fn(),
        editDelivery: jest.fn(),
        cancelDelivery: jest.fn(),
        reorderDelivery: jest.fn(),
        setDeliveryEditLock: jest.fn(),
        createEditHold: () => {
          throw new Error('holds are off in this chat');
        },
        command: async (turnId, _operation, input) => {
          sent.push({ turnId, input });
        },
      },
      getState: () => queueCommandStateOf(view),
      uuid: () => 'command-1',
    });
    await queue.cancel(`conversation-v2-request:${REQUEST}`);
    return sent;
  };

  it("falls back to the store's queue when the web core read is older, comparing Core's decimal versions exactly", async () => {
    // Past 2^53 the two read the same as numbers.
    const view = {
      ...storeView('9007199254740993'),
      webCoreQueue: webCoreQueue('9007199254740992'),
    };
    expect(rows(view)).toEqual([
      {
        id: `conversation-v2-request:${REQUEST}`,
        text: 'Old text',
        delivering: true,
      },
    ]);
    expect(await inputsOf(view)).toEqual([
      {
        turnId: TURN,
        input: expect.objectContaining({
          expectedStateVersion: '9007199254740993',
          entryRevision: 1,
        }),
      },
    ]);
  });

  it.each(['12', '13'])(
    'takes the rows and the Cancel inputs from a web core read at version %s, the store at 12',
    async (version) => {
      const view = { ...storeView('12'), webCoreQueue: webCoreQueue(version) };
      expect(rows(view)).toEqual([
        {
          id: `conversation-v2-request:${REQUEST}`,
          text: 'New text',
          delivering: true,
        },
      ]);
      expect(await inputsOf(view)).toEqual([
        {
          turnId: TURN,
          input: expect.objectContaining({
            expectedStateVersion: version,
            entryRevision: 2,
          }),
        },
      ]);
    },
  );

  it('takes the web core queue while the store has read nothing yet', () => {
    const view = {
      ...storeView('1'),
      stateVersion: null,
      acceptedQueuedTurns: [],
      queuedMessages: [],
      webCoreQueue: webCoreQueue('3'),
    };
    expect(rows(view)).toEqual([
      {
        id: `conversation-v2-request:${REQUEST}`,
        text: 'New text',
        delivering: true,
      },
    ]);
  });

  it("keeps the store's queue while the web core read is another Core session's, whose versions count apart", async () => {
    const binding = {
      coreSessionId: 'session-2',
    } as const;
    const view = {
      ...storeView('12'),
      binding,
      webCoreQueue: webCoreQueue('13', [{}], 'session-1'),
    };
    expect(rows(view).map(({ text }) => text)).toEqual(['Old text']);
    expect(await inputsOf(view)).toEqual([
      {
        turnId: TURN,
        input: expect.objectContaining({
          expectedStateVersion: '12',
          entryRevision: 1,
        }),
      },
    ]);
    // The same session: the web core read drives them.
    const same = {
      ...view,
      webCoreQueue: webCoreQueue('13', [{}], 'session-2'),
    };
    expect(rows(same).map(({ text }) => text)).toEqual(['New text']);
  });

  it('never shows a queued wake turn as delivering, so the next prompt waits too', () => {
    const view = {
      ...storeView('12'),
      webCoreQueue: webCoreQueue('12', [{ wake: true }, {}]),
    };
    expect(rows(view).map(({ delivering }) => delivering)).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("a cloud chat's turn-end reactions from its web core thread (CAN-6509)", () => {
  it('runs each turn once, whichever of the thread and the REST stream reports it first', () => {
    const gate = createTurnEndGate();
    // The thread first: REST's later settle of the same turn is skipped.
    expect(gate.webCore(CHAT, 'turn-1', false)).toBe(true);
    expect(gate.rest(CHAT, 'turn-1')).toBe(false);
    expect(gate.webCore(CHAT, 'turn-1', false)).toBe(false);
    // REST first: the thread's report of that turn is skipped.
    expect(gate.rest(CHAT, 'turn-2')).toBe(true);
    expect(gate.webCore(CHAT, 'turn-2', false)).toBe(false);
    // Another chat's turn is its own.
    expect(gate.webCore('other-chat', 'turn-2', false)).toBe(true);
  });

  it('still skips a turn once the other path has moved on to later turns', () => {
    const gate = createTurnEndGate();
    expect(gate.webCore(CHAT, 'turn-1', false)).toBe(true);
    expect(gate.webCore(CHAT, 'turn-2', false)).toBe(true);
    expect(gate.rest(CHAT, 'turn-1')).toBe(false);
    expect(gate.rest(CHAT, 'turn-3')).toBe(true);
    expect(gate.rest(CHAT, 'turn-4')).toBe(true);
    // A stale snapshot re-read reporting turn-3 after REST ran turn-4.
    expect(gate.webCore(CHAT, 'turn-3', false)).toBe(false);
  });

  it('leaves a turn the REST stream still holds open to its settle', () => {
    const gate = createTurnEndGate();
    expect(gate.webCore(CHAT, 'turn-1', true)).toBe(false);
    expect(gate.rest(CHAT, 'turn-1')).toBe(true);
  });

  it('never skips a REST settle while no thread reports turns, as with the flag off', () => {
    const gate = createTurnEndGate();
    expect(gate.rest(CHAT, 'turn-1')).toBe(true);
    expect(gate.rest(CHAT, 'turn-1')).toBe(true);
    expect(gate.rest(CHAT, undefined)).toBe(true);
  });
});

describe("a cloud chat's meters and compactions from its web core thread (CAN-6509)", () => {
  function recorder(): {
    readonly answers: ReturnType<typeof createAnswerRecorder>;
    readonly models: string[];
    readonly usages: unknown[];
    readonly compacted: number[];
    readonly answered: string[];
  } {
    const answered: string[] = [];
    const models: string[] = [];
    const usages: unknown[] = [];
    const compacted: number[] = [];
    return {
      answers: createAnswerRecorder({
        model: (_chatId, modelId) => models.push(modelId),
        usage: (_chatId, turn) => usages.push(turn),
        compacted: (_chatId, tokens) => compacted.push(tokens),
        answered: (chatId) => answered.push(chatId),
      }),
      models,
      usages,
      compacted,
      answered,
    };
  }
  const meter = {
    messageId: 'answer-1',
    meter: {
      model: { id: 'claude-x', name: 'Claude X', contextWindow: 200_000 },
      usage: { inputTokens: 10, outputTokens: 5, contextTokens: 1_500 },
      costUsd: '0.25',
      sourceKey: 'turn-1',
    },
  };
  const rest = {
    id: 'answer-1',
    model: { id: 'claude-x', label: 'Claude X', contextWindow: 200_000 },
    usage: { inputTokens: 10, outputTokens: 5, contextTokens: 1_500 },
    cost: { kind: 'billable' as const, costUsd: '0.25' },
    sourceKey: 'turn-1',
  };

  it("reads a web core meter as REST's finish reads the same answer", () => {
    expect(answerOfMeter(meter)).toEqual(rest);
  });

  it.each([
    ['REST first', [rest, answerOfMeter(meter)]],
    ['the web core first', [answerOfMeter(meter), rest]],
  ])('records an answer both deliver once, %s', (_order, [first, second]) => {
    const { answers, models, usages, answered } = recorder();
    expect(answers.answer(CHAT, first)).toBe(true);
    expect(answers.answer(CHAT, second)).toBe(false);
    // The answer's reactions (the Files source refresh) run once, too.
    expect(answered).toEqual([CHAT]);
    expect(models).toEqual(['claude-x']);
    expect(usages).toEqual([
      {
        sourceKey: 'turn-1',
        usage: rest.usage,
        costUsd: 0.25,
        model: rest.model,
      },
    ]);
  });

  it("restores the context REST's deduped finish carries after REST's late compaction", () => {
    let context: number | undefined;
    const answers = createAnswerRecorder({
      model: () => undefined,
      usage: (_chatId, turn) => {
        context = turn.usage?.contextTokens ?? context;
      },
      compacted: (_chatId, tokens) => {
        context = tokens;
      },
      answered: () => undefined,
    });
    answers.answer(CHAT, answerOfMeter(meter));
    expect(context).toBe(1_500);
    // REST's compaction frame for that turn lands late, straight on the meter.
    context = 1_000;
    expect(answers.restFinish(CHAT, rest)).toBe(false);
    expect(context).toBe(1_500);
  });

  it("never applies a thread's first compaction read, which may be long past", () => {
    const { answers, compacted } = recorder();
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 100 },
      first: true,
    });
    // Nor a later read with nothing to compare it to.
    answers.compactionRead('other-chat', {
      latestCompaction: { tokensAfter: 100 },
      first: false,
    });
    expect(compacted).toEqual([]);
  });

  it("lets the answer's usage win over a compaction during its turn", () => {
    const { answers, compacted } = recorder();
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 100 },
      first: true,
    });
    answers.answer(CHAT, rest);
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 40 },
      first: false,
    });
    expect(compacted).toEqual([]);
  });

  it('applies a newer compaction no answer followed, on the next read', () => {
    const { answers, compacted } = recorder();
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 100 },
      first: true,
    });
    answers.answer(CHAT, rest);
    // A read with the same compaction after the answer.
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 100 },
      first: false,
    });
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 40 },
      first: false,
    });
    // Unchanged after that: applied once.
    answers.compactionRead(CHAT, {
      latestCompaction: { tokensAfter: 40 },
      first: false,
    });
    expect(compacted).toEqual([40]);
  });
});

// CAN-7470: through the browser's real client, a keyed cloud run write whose
// result it can't read arrives as the client's own internal error with no
// code. It may have been recorded, so it reads as couldn't confirm and keeps
// its key; the model preflight, a read after a start that recorded nothing,
// stays a refusal.
describe('cloud run writes whose result the browser could not read (CAN-7470)', () => {
  const sentOf = (method: string): number =>
    calls.filter((call) => call.method === method).length;

  it('reads a start whose result could not be read as could not confirm, sent once', async () => {
    const owner = open();
    await reach(owner, 'online');
    expect(
      await launchCloudPipelineRun(owner.invoker, {
        definitionId: 'curated:golden-review',
        owner: 'personal',
        idempotencyKey: 'golden-garbled-start',
      }),
    ).toEqual({
      kind: 'refused',
      message: CLOUD_RUN_START_UNCERTAIN,
      uncertain: true,
    });
    expect(sentOf('core.pipeline.execution.start')).toBe(1);
  });

  it('keeps a control whose result could not be read unknown, with its key, sent once', async () => {
    const owner = open();
    await reach(owner, 'online');
    const keys: CloudRunControlKeys = new Map();
    let id = 0;
    const run = createCloudPipelineRunSession({
      invoker: owner.invoker,
      executionId: 'run-golden',
      controlKeys: keys,
      randomId: () => `id-${++id}`,
      setTimer: () => {
        const timer = setTimeout(() => undefined, 0);
        clearTimeout(timer);
        return timer;
      },
      clearTimer: () => undefined,
    });
    await expect(run.retry()).rejects.toBeDefined();
    expect(run.getState().controlUnknown).toBe(true);
    expect(keys.size).toBe(1);
    expect(sentOf('worker.pipeline.execution.retry')).toBe(1);
  });

  it('reads a model preflight whose result could not be read as a refusal, never uncertain', async () => {
    startNeedsModels = true;
    const owner = open();
    await reach(owner, 'online');
    const outcome = await launchCloudPipelineRun(owner.invoker, {
      definitionId: 'curated:golden-review',
      owner: 'personal',
      idempotencyKey: 'golden-garbled-preflight',
    });
    expect(outcome).toMatchObject({ kind: 'refused', uncertain: false });
    expect(outcome).not.toMatchObject({ message: CLOUD_RUN_START_UNCERTAIN });
    expect(sentOf('core.pipeline.execution.start')).toBe(1);
    expect(sentOf('core.pipeline.cloudModels.preflight')).toBe(1);
  });
});
