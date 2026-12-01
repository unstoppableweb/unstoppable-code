jest.mock(
  '@/lib/prisma',
  () =>
    jest.requireActual<typeof import('./helpers/agent-action-db-fake')>(
      './helpers/agent-action-db-fake',
    ).prismaModule,
);
// The port is given its web core below; the served handlers stay unloaded.
jest.mock('@/lib/web-core/in-process', () => ({
  callWebCoreOperation: (): Promise<never> =>
    Promise.reject(new Error('Not called: the test supplies the web core.')),
  servedWebCoreOperation: (): Promise<never> =>
    Promise.reject(new Error('Not called: the test supplies the web core.')),
}));
jest.mock('@/lib/web-core/chat', () => ({
  sendWebCoreChatMessage: (): Promise<never> =>
    Promise.reject(new Error('Not called: the test supplies the web core.')),
}));

import {
  PROJECT_WRITE_CONFORMANCE_WORLD,
  projectWriteConformanceCaller,
  runProjectWriteConformance,
  type ProjectWriteConformanceWorld,
} from '@canopy/agent-actions/conformance';
import { createHash, randomUUID } from 'node:crypto';
import { agentSentFromCoreSender } from '@/lib/cloud/cloud-agent-sender';
import { refuse } from '@/lib/web-core/operations';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  dispatchWebPipelineProjectAction,
  type WebProjectCore,
} from '../web-project-port';
import { createWebAgentActionReceipts } from '../web-receipt-store';
import { agentActionDb } from './helpers/agent-action-db-fake';

interface Chat {
  projectId: string;
  taskId: string;
  chatId: string;
  archived: boolean;
  /** A running turn: a message sent now is queued behind it. */
  running?: boolean;
}

/** A message Core accepted, by its command ID, with the sender it stored. */
interface SentMessage {
  commandId: string;
  chatId: string;
  text: string;
  sender: unknown;
  messageId: string;
  turnId: string;
  queued: boolean;
}

/**
 * The web core operations the port composes, as the served handlers answer
 * them for the run owner: `core.workspace.get` lists the owner's projects
 * whatever their saved owner, `core.chat.list` a task's chats, and
 * `core.chat.create` is idempotent by its tab ID, `core.chat.message.send`
 * by its command ID (a chat outside the scoped task is missing), and
 * `core.chat.snapshot.get` lists the turns still queued.
 */
function webCore(world: ProjectWriteConformanceWorld): {
  core: WebProjectCore;
  chats: Chat[];
  failNextCreateAfterEffect: () => void;
  messages: SentMessage[];
  loseNextSendResponse: () => void;
  refuseNextSend: () => void;
} {
  let refuseSend = false;
  let failCreate = false;
  const messages: SentMessage[] = [];
  let loseResponse = false;
  const owned = new Map<string, { kind: 'git' | 'cowork'; org: string | null }>(
    [
      [
        world.projects.cowork,
        {
          kind: 'cowork',
          org:
            world.owner.kind === 'organization'
              ? world.owner.organizationId
              : null,
        },
      ],
      [
        world.projects.code,
        {
          kind: 'git',
          org:
            world.owner.kind === 'organization'
              ? world.owner.organizationId
              : null,
        },
      ],
      [world.projects.otherOwner, { kind: 'cowork', org: null }],
    ],
  );
  const chats: Chat[] = [
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.live,
      chatId: world.tasks.live,
      archived: false,
    },
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.archived,
      chatId: world.tasks.archived,
      archived: true,
    },
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.live,
      chatId: world.originChat,
      archived: false,
    },
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.promoted,
      chatId: world.promotedFormerRoot,
      archived: true,
    },
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.promoted,
      chatId: world.tasks.promoted,
      archived: false,
    },
    {
      projectId: world.projects.cowork,
      taskId: world.tasks.live,
      chatId: world.busyChat,
      archived: false,
      running: true,
    },
    {
      projectId: world.projects.otherOwner,
      taskId: world.otherOwnerTask,
      chatId: world.otherOwnerTask,
      archived: false,
    },
  ];
  const core: WebProjectCore = {
    getProject: (_session, projectId) => {
      const project = owned.get(projectId);
      if (project === undefined)
        return Promise.reject(
          refuse('not_found', 'Workspace not found.', {
            code: 'core.workspace.notFound',
          }),
        );
      return Promise.resolve({
        projectId,
        kind: project.kind,
        ownerOrganizationId: project.org,
      });
    },
    // One chat a page, so the port must follow the cursor.
    taskChats: (_session, scope, cursor) => {
      const inTask = chats.filter(
        (chat) =>
          chat.projectId === scope.workspaceId &&
          chat.taskId === scope.worktreeId,
      );
      const index = cursor === undefined ? 0 : Number(cursor);
      const chat = inTask[index];
      return Promise.resolve({
        items:
          chat === undefined
            ? []
            : [
                {
                  chatId: chat.chatId,
                  state: chat.archived ? 'archived' : 'idle',
                },
              ],
        nextCursor: index + 1 < inTask.length ? String(index + 1) : null,
      });
    },
    createChat: (_session, params) => {
      const { tabId } = params.action;
      const receipt = { commandId: params.commandId, revision: 0 };
      const held = chats.find((chat) => chat.chatId === tabId);
      if (held !== undefined)
        return Promise.resolve({
          ...receipt,
          outcome:
            held.projectId === params.projectId &&
            held.taskId === params.worktreeId
              ? ('already_applied' as const)
              : ('conflict' as const),
          entityId: tabId,
        });
      if (
        params.worktreeId !== tabId &&
        !chats.some(
          (chat) =>
            chat.projectId === params.projectId &&
            chat.chatId === params.worktreeId,
        )
      )
        return Promise.reject(refuse('not_found', 'The task was not found.'));
      chats.push({
        projectId: params.projectId,
        taskId: params.worktreeId,
        chatId: tabId,
        archived: false,
      });
      if (failCreate) {
        // The chat exists, but settling it failed: the cloud service throws
        // its own error (a CloudProvisioningError), not a refusal.
        failCreate = false;
        return Promise.reject(
          new Error('Provisioning failed after the session'),
        );
      }
      return Promise.resolve({
        ...receipt,
        outcome: 'applied' as const,
        entityId: tabId,
      });
    },
    chatInTask: (_session, scope, chatId) =>
      Promise.resolve(
        chats.some(
          (chat) =>
            chat.projectId === scope.workspaceId &&
            chat.taskId === scope.worktreeId &&
            chat.chatId === chatId,
        ),
      ),
    sendMessage: (_session, params, sender) => {
      const target = chats.find(
        (chat) =>
          chat.projectId === params.scope.workspaceId &&
          chat.taskId === params.scope.worktreeId &&
          chat.chatId === params.chatId,
      );
      if (target === undefined)
        return Promise.reject(refuse('not_found', 'The chat was not found.'));
      if (refuseSend) {
        refuseSend = false;
        return Promise.reject(
          refuse('failed_precondition', 'The chat cannot take messages now.'),
        );
      }
      const accepted = messages.find(
        (message) => message.commandId === params.commandId,
      );
      const message = accepted ?? {
        commandId: params.commandId,
        chatId: params.chatId,
        text: params.text,
        // Core stores the sender it was given and returns it on reads.
        sender: JSON.parse(JSON.stringify(sender)),
        messageId: randomUUID(),
        turnId: randomUUID(),
        queued: target.running === true,
      };
      if (accepted === undefined) messages.push(message);
      if (loseResponse) {
        // Core accepted the turn, but the socket reset before its answer:
        // the facade rethrows fetch's raw TypeError, not a refusal.
        loseResponse = false;
        return Promise.reject(new TypeError('fetch failed'));
      }
      return Promise.resolve({
        receipt: {
          commandId: params.commandId,
          revision: 1,
          outcome:
            accepted === undefined
              ? ('applied' as const)
              : ('already_applied' as const),
          entityId: message.turnId,
          messageId: message.messageId,
        },
        queued: message.queued,
      });
    },
    // A pipeline's attachments (CAN-6857) are covered by the cloud host
    // steps golden; these writes attach none.
    uploadAttachment: () =>
      Promise.reject(new Error('This golden attaches no files.')),
    sendReceipt: (_session, params) => {
      const found = messages.find(
        (message) => message.commandId === params.commandId,
      );
      return Promise.resolve(
        found === undefined
          ? { outcome: 'missing' as const }
          : {
              outcome: 'matched' as const,
              receipt: {
                commandId: params.commandId,
                revision: 1,
                outcome: 'applied' as const,
                entityId: found.turnId,
                messageId: found.messageId,
              },
            },
      );
    },
    queuedTurnIds: (_session, _scope, chatId) =>
      Promise.resolve(
        messages
          .filter((message) => message.queued && message.chatId === chatId)
          .map((message) => message.turnId),
      ),
  };
  return {
    core,
    chats,
    failNextCreateAfterEffect: (): void => {
      failCreate = true;
    },
    messages,
    loseNextSendResponse: (): void => {
      loseResponse = true;
    },
    refuseNextSend: (): void => {
      refuseSend = true;
    },
  };
}

describe('web pipeline project port', () => {
  runProjectWriteConformance({ describe, it }, (world) => {
    agentActionDb.reset();
    const session = webCoreTestSession(11);
    const {
      core,
      chats,
      messages,
      failNextCreateAfterEffect,
      loseNextSendResponse,
      refuseNextSend,
    } = webCore(world);
    const receipts = createWebAgentActionReceipts<typeof session>();
    return {
      supports: [
        'projects.create_task',
        'projects.create_task_chat',
        'projects.send_message',
        'projects.steer_queued_message',
      ],
      dispatch: (action, step) =>
        dispatchWebPipelineProjectAction(
          {
            action,
            caller: projectWriteConformanceCaller(world, step),
            session,
            idempotencyKey: step.idempotencyKey,
            ...(step.plannedTaskId === undefined
              ? {}
              : { plannedTaskId: step.plannedTaskId }),
            pipelineName: 'Nightly triage',
          },
          // Steering reads the run's own sends from these receipts.
          { core, receipts },
        ),
      failNextCreateAfterEffect,
      chats: () =>
        Promise.resolve(
          chats.map(({ projectId, taskId, chatId }) => ({
            projectId,
            taskId,
            chatId,
          })),
        ),
      // Promoting a queued cloud turn interrupts the running one: no steering.
      steersQueuedInput: false,
      loseNextSendResponse,
      refuseNextSend,
      // What a transcript shows: the stored sender read back as the marker.
      messages: () =>
        Promise.resolve(
          messages.map(({ chatId, text, sender }) => {
            const sent = agentSentFromCoreSender(sender);
            return {
              chatId,
              text,
              sender:
                sent !== undefined && 'sender' in sent ? sent.sender : null,
            };
          }),
        ),
    };
  });
});

// CAN-6857: a cloud run's message carries its files to a new chat's first
// message as to an existing chat's, and a step withdrawn while they upload
// sends nothing.
describe('web pipeline project port: a message’s files (CAN-6857)', () => {
  const world = PROJECT_WRITE_CONFORMANCE_WORLD;
  const text = '# Notes\n';
  const notes = {
    filename: 'notes.md',
    mediaType: 'text/markdown' as const,
    size: Buffer.byteLength(text),
    contentSha256: createHash('sha256').update(text).digest('hex'),
    data: Buffer.from(text).toString('base64'),
  };

  function host(onUpload: () => void = () => undefined): {
    readonly core: WebProjectCore;
    readonly uploads: string[];
    readonly sent: { chatId: string; attachments: number }[];
    readonly signals: (AbortSignal | undefined)[];
    readonly session: ReturnType<typeof webCoreTestSession>;
  } {
    agentActionDb.reset();
    const web = webCore(world);
    const uploads: string[] = [];
    const sent: { chatId: string; attachments: number }[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const core: WebProjectCore = {
      ...web.core,
      uploadAttachment: (_session, params) => {
        uploads.push(params.filename);
        onUpload();
        return Promise.resolve({ attachmentId: randomUUID() });
      },
      sendMessage: (session, params, sender, signal) => {
        signals.push(signal);
        sent.push({
          chatId: params.chatId,
          attachments: params.attachments?.length ?? 0,
        });
        return web.core.sendMessage(session, params, sender);
      },
    };
    return { core, uploads, sent, signals, session: webCoreTestSession(11) };
  }

  it('attaches the files to a new chat’s first message', async () => {
    const { core, uploads, sent, session } = host();
    const answer = await dispatchWebPipelineProjectAction(
      {
        action: {
          type: 'projects.create_task_chat',
          projectId: world.projects.cowork,
          taskId: world.tasks.live,
          initialMessage: 'Read the notes.',
        },
        caller: projectWriteConformanceCaller(world, {
          idempotencyKey: 'files-new-chat',
        }),
        session,
        idempotencyKey: 'files-new-chat',
        message: { attachments: [notes] },
      },
      { core, receipts: createWebAgentActionReceipts<typeof session>() },
    );
    expect(JSON.parse(answer.text)).toMatchObject({
      ok: true,
      result: { chatCreated: true, input: { disposition: 'started' } },
    });
    expect(uploads).toEqual(['notes.md']);
    expect(sent).toEqual([{ chatId: expect.any(String), attachments: 1 }]);
  });

  it('creates no task for a step withdrawn while its project was read', async () => {
    const { core, session } = host();
    const created: string[] = [];
    const withdrawn = new AbortController();
    withdrawn.abort();
    await dispatchWebPipelineProjectAction(
      {
        action: {
          type: 'projects.create_task',
          projectId: world.projects.cowork,
          title: 'Late',
        },
        caller: projectWriteConformanceCaller(world, {
          idempotencyKey: 'files-withdrawn-task',
        }),
        session,
        idempotencyKey: 'files-withdrawn-task',
        plannedTaskId: '72d3c18f-9ea0-4f12-8d8e-9fa0b1c2d3e4',
        signal: withdrawn.signal,
      },
      {
        core: {
          ...core,
          createChat: (coreSession, params) => {
            created.push(params.worktreeId);
            return core.createChat(coreSession, params);
          },
        },
        receipts: createWebAgentActionReceipts<typeof session>(),
      },
    ).catch(() => undefined);
    expect(created).toEqual([]);
  });

  it('hands the step’s withdrawal to the chat send, so a send withdrawn while prepared posts no turn', async () => {
    const { core, signals, session } = host();
    const step = new AbortController();
    await dispatchWebPipelineProjectAction(
      {
        action: {
          type: 'projects.send_message',
          projectId: world.projects.cowork,
          taskId: world.tasks.live,
          chatId: world.tasks.live,
          text: 'Go.',
        },
        caller: projectWriteConformanceCaller(world, {
          idempotencyKey: 'send-signal',
        }),
        session,
        idempotencyKey: 'send-signal',
        signal: step.signal,
      },
      { core, receipts: createWebAgentActionReceipts<typeof session>() },
    );
    expect(signals).toEqual([step.signal]);
  });

  it('sends no message for a step withdrawn while its files upload', async () => {
    const withdrawn = new AbortController();
    const { core, uploads, sent, session } = host(() => withdrawn.abort());
    await dispatchWebPipelineProjectAction(
      {
        action: {
          type: 'projects.send_message',
          projectId: world.projects.cowork,
          taskId: world.tasks.live,
          chatId: world.tasks.live,
          text: 'Read the notes.',
        },
        caller: projectWriteConformanceCaller(world, {
          idempotencyKey: 'files-withdrawn',
        }),
        session,
        idempotencyKey: 'files-withdrawn',
        message: { attachments: [notes] },
        signal: withdrawn.signal,
      },
      { core, receipts: createWebAgentActionReceipts<typeof session>() },
    ).catch(() => undefined);
    expect(uploads).toEqual(['notes.md']);
    expect(sent).toEqual([]);
  });
});
