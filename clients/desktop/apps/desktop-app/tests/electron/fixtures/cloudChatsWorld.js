import { randomUUID } from 'node:crypto';

let isUuid, webCoreRequestSchema;

async function loadWebCoreWire() {
  if (webCoreRequestSchema) return;
  const webCoreWire =
    await import('../../../src/main/canopy-runtime/renderer-relay/__tests__/web-core-wire.ts');
  ({ isUuid, webCoreRequestSchema } = webCoreWire.default ?? webCoreWire);
}

export const SEEDED_CLOUD_CHATS = Object.freeze({
  workspaceId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a10',
  workspaceName: 'Launch plan',
  taskId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a20',
  taskTitle: 'Plan the launch',
  rootChatId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a20',
  secondChatId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a30',
  secondChatTitle: 'Draft the announcement',
  questionId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a40',
  questionToolUseId: 'e2e-cloud-ask',
  messageIds: Object.freeze({
    firstUser: 'e2e-cloud-msg-1',
    firstReply: 'e2e-cloud-msg-2',
    secondUser: 'e2e-cloud-msg-3',
    secondReply: 'e2e-cloud-msg-4',
    otherChatUser: 'e2e-cloud-msg-5',
    otherChatReply: 'e2e-cloud-msg-6',
  }),
  attachments: Object.freeze([
    Object.freeze({
      attachmentId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a50',
      filename: 'launch-brief.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 48_213,
    }),
    Object.freeze({
      attachmentId: '7e2c1f4a-3b5d-4c8e-9a1f-0d2e4b6c8a51',
      filename: 'stage-photo.png',
      mediaType: 'image/png',
      sizeBytes: 182_044,
    }),
  ]),
  files: Object.freeze({
    'README.md': '# Launch plan\n\nShip the cloud chats beta on Friday.\n',
    'notes/checklist.md': '- [x] Write the announcement\n- [ ] Book the demo\n',
  }),
});

const EPOCH = 'web-core-e2e';
const AT = '2026-11-11T09:00:00.000Z';
const TRASH_EXPIRES_AT = '2026-11-18T09:00:00.000Z';
const AT_MS = Date.parse(AT);
const FILE_ROOT_ID = 'e2e-cloud-root';
const SANDBOX_WORKSPACE = '/vercel/sandbox/workspace/';

const ROOM_QUESTION = Object.freeze({
  id: 'room',
  question: 'Which room should I book for the demo?',
  header: 'Room',
  options: ['Main hall', 'Studio B'],
  multiSelect: false,
});

const text = (id, role, body, offset) => ({
  id,
  role,
  blocks: [{ type: 'text', text: body }],
  timestamp: AT_MS + offset * 1000,
});

const replyMeter = (sourceKey, contextTokens) => ({
  model: { id: 'e2e-cloud-model', name: 'Cloud model', contextWindow: 200_000 },
  usage: {
    inputTokens: contextTokens - 400,
    outputTokens: 250,
    cacheReadTokens: 400,
    contextTokens,
    contextWindow: 200_000,
  },
  costUsd: '0.04',
  sourceKey,
});

function seedMeters() {
  const ids = SEEDED_CLOUD_CHATS.messageIds;
  return new Map([
    [ids.firstReply, replyMeter('e2e-cloud-turn-1', 12_000)],
    [ids.otherChatReply, replyMeter('e2e-cloud-turn-5', 8_000)],
  ]);
}

function seedTranscripts() {
  const ids = SEEDED_CLOUD_CHATS.messageIds;
  return {
    [SEEDED_CLOUD_CHATS.rootChatId]: [
      text(
        ids.firstUser,
        'user',
        'What do we still need before the launch?',
        0,
      ),
      text(
        ids.firstReply,
        'assistant',
        'Two things are open: the announcement draft and the demo booking. The checklist in notes/checklist.md tracks both.',
        5,
      ),
      text(ids.secondUser, 'user', 'Book the demo for Thursday afternoon.', 60),
      {
        ...text(
          ids.secondReply,
          'assistant',
          'Before I book it, which room should I use?',
          65,
        ),
        blocks: [
          { type: 'text', text: 'Before I book it, which room should I use?' },
          {
            type: 'tool_use',
            toolUseId: SEEDED_CLOUD_CHATS.questionToolUseId,
            toolName: 'AskUserQuestion',
            input: JSON.stringify({ questions: [ROOM_QUESTION] }),
          },
        ],
      },
    ],
    [SEEDED_CLOUD_CHATS.secondChatId]: [
      text(ids.otherChatUser, 'user', 'Draft a short announcement.', 120),
      text(
        ids.otherChatReply,
        'assistant',
        'Cloud chats are in beta: start a task here and pick it up anywhere.',
        125,
      ),
    ],
  };
}

export function agentTaskRow(fields) {
  return {
    stateVersion: '1',
    kind: 'subagent',
    harness: 'CLAUDE_CODE',
    status: 'running',
    stopReason: null,
    native: {},
    parentTaskId: null,
    spawnTurnId: null,
    spawnToolCallId: null,
    title: null,
    description: null,
    prompt: null,
    subagentType: null,
    thinkingEffort: null,
    costUsd: null,
    summary: null,
    outputTail: null,
    model: null,
    usage: null,
    error: null,
    createdAtMs: Date.parse(AT),
    startedAtMs: Date.parse(AT),
    updatedAtMs: Date.parse(AT),
    completedAtMs: null,
    approvalPending: false,
    background: false,
    ...fields,
  };
}

export const BACKGROUND_AGENT = {
  spawnToolCallId: 'toolu_e2e_survey',
  description: 'Survey the repo',
  shellDescription: 'Watch the build',
};

export const SEEDED_CATALOG = Object.freeze({
  curatedName: 'Release notes',
  marketplaceId: 'marketplace:5f0c6c1e-6a2a-4d4f-9c55-3a8a2b7f0e11',
  marketplaceLabel: 'Acme',
  marketplacePluginName: 'Lint rules',
});

const catalogPlugin = (marketplaceId, pluginName, name, sourceLabel) => ({
  entryId: `plugin:${marketplaceId}/${pluginName}`,
  kind: 'plugin',
  name,
  description: '',
  sourceLabel,
  source: 'remote',
  content: {
    kind: 'plugin',
    manifest: {
      name: pluginName,
      version: '',
      capabilities: [],
      dependencies: [],
      providerSupport: { claude: true, codex: true },
    },
    selectionRef: { marketplaceId, pluginName },
  },
  availability: 'available',
  revision: 0,
  createdAt: AT,
  updatedAt: AT,
});

const CATALOG_ENTRIES = Object.freeze([
  {
    entryId: 'skill:cloud-curated/release-notes',
    kind: 'skill',
    name: SEEDED_CATALOG.curatedName,
    description: '',
    sourceLabel: 'Curated',
    source: 'remote',
    content: {
      kind: 'skill',
      entrypoint: null,
      selectionRef: { sourceId: 'cloud-curated', skillName: 'release-notes' },
    },
    availability: 'available',
    revision: 0,
    createdAt: AT,
    updatedAt: AT,
  },
  catalogPlugin(
    'cloud-curated',
    'release-notes',
    SEEDED_CATALOG.curatedName,
    'Curated',
  ),
  catalogPlugin(
    SEEDED_CATALOG.marketplaceId,
    'lint-rules',
    SEEDED_CATALOG.marketplacePluginName,
    SEEDED_CATALOG.marketplaceLabel,
  ),
]);

const ok = (result) => ({ result });
const refuse = (kind, message, code) => ({
  error: {
    kind,
    message,
    ...(code ? { code } : {}),
    retry: { kind: 'never' },
  },
});
const refuseWith = (kind, message, extra) => ({
  error: { kind, message, retry: { kind: 'never' }, ...extra },
});

const CREATE_FIELDS = ['type', 'tabId', 'title'];
const MAX_TITLE_LENGTH = 256;
const DEFAULT_CHAT_TITLE = 'New chat';

export const WEB_CORE_AUTHORITY_ID = 'web-core-e2e';

const SCOPES = {
  'core.workspace.list': { served: ['organizationId', 'workspaceId'] },
  'core.chat.snapshot.get': {
    served: ['workspaceId', 'worktreeId'],
    needs: ['workspaceId', 'worktreeId'],
  },
  'core.chat.transcript.page': {
    served: ['workspaceId', 'worktreeId', 'chatId'],
    needs: ['workspaceId', 'worktreeId', 'chatId'],
  },
  'core.chat.message.send': {
    served: ['workspaceId', 'worktreeId'],
    needs: ['workspaceId', 'worktreeId'],
  },
  'core.chat.send.receipt': {
    served: ['workspaceId', 'worktreeId', 'chatId'],
    needs: ['workspaceId', 'worktreeId', 'chatId'],
  },
  'worker.filesystem.roots.list': { served: ['chatId'], needs: ['chatId'] },
  'worker.filesystem.directory.list': { served: ['chatId'], needs: ['chatId'] },
  'worker.filesystem.search': { served: ['chatId'], needs: ['chatId'] },
  'worker.filesystem.file.read': { served: ['chatId'], needs: ['chatId'] },
  'worker.artifact.delete': { served: ['chatId', 'workspaceId'] },
  'worker.artifact.upload.open': {
    served: ['workspaceId'],
    needs: ['workspaceId'],
  },
  'worker.artifact.upload.write': {
    served: ['workspaceId'],
    needs: ['workspaceId'],
  },
  'worker.artifact.upload.commit': {
    served: ['workspaceId'],
    needs: ['workspaceId'],
  },
  'worker.filesystem.link.resolve': { served: ['chatId'], needs: ['chatId'] },
  'worker.filesystem.entry.move': { served: ['chatId'], needs: ['chatId'] },
  'worker.filesystem.entry.delete': { served: ['chatId'], needs: ['chatId'] },
};

const SANDBOX_NAMESPACES = {
  'worker.filesystem.directory.list': 'worker.filesystem.directory',
  'worker.filesystem.search': 'worker.filesystem.search',
  'worker.filesystem.file.read': 'worker.filesystem.file',
  'worker.filesystem.link.resolve': 'worker.filesystem.link',
  'worker.filesystem.entry.delete': 'worker.filesystem.entry',
};

const sandboxSleeping = (
  method,
  asleepAs = { cloudCode: 'SANDBOX_NOT_READY', wakeAllowed: true },
) => {
  const namespace = SANDBOX_NAMESPACES[method];
  return refuseWith('failed_precondition', 'The sandbox is asleep.', {
    code: `${namespace}.invalidState`,
    details: {
      reason: 'sandbox_sleeping',
      wakeAllowed: asleepAs.wakeAllowed,
      cloudCode: asleepAs.cloudCode,
    },
    retry: { kind: 'after_refresh', resource: namespace },
  });
};

const CAPABILITY_KINDS = ['skill', 'plugin', 'mcp_server', 'collection'];

const unservedScope = (method, scope) => {
  const rule = SCOPES[method];
  if (rule === undefined || scope === undefined || scope === null) return null;
  const fields = Object.keys(scope).filter((field) => field !== 'authorityId');
  if (
    (scope.authorityId !== undefined &&
      scope.authorityId !== WEB_CORE_AUTHORITY_ID) ||
    fields.some((field) => !rule.served.includes(field))
  )
    return refuse(
      'capability_unavailable',
      'The selected scope is not served by this core.',
    );
  const missing = (rule.needs ?? []).filter((field) => !fields.includes(field));
  return missing.length === 0
    ? null
    : refuse('invalid_argument', `The scope needs ${missing.join(', ')}.`);
};

function webCoreRefusal(method, params) {
  const scoped = unservedScope(method, params.scope);
  if (scoped !== null) return scoped;
  switch (method) {
    case 'core.catalog.snapshot.get': {
      const { workspaceId, organizationId, ...rest } = params.scope ?? {};
      if (Object.keys(rest).length > 0)
        return refuse(
          'invalid_argument',
          'Scope a catalog read by a workspace or an organization.',
        );
      const kinds = params.kinds ?? [];
      const wantsCapabilities =
        kinds.length === 0 ||
        kinds.some((kind) => CAPABILITY_KINDS.includes(kind));
      if (
        wantsCapabilities &&
        organizationId !== undefined &&
        workspaceId === undefined
      )
        return refuse(
          'invalid_argument',
          'Capabilities are scoped by a workspace.',
        );
      return null;
    }
    case 'core.catalog.selection.get': {
      if (params.targetId !== undefined && params.targetId !== null)
        return refuse('invalid_argument', 'Selections have no target here.');
      const { chatId, workspaceId, ...rest } = params.scope;
      return Object.keys(rest).length > 0 ||
        (chatId === undefined) === (workspaceId === undefined)
        ? refuse(
            'invalid_argument',
            'Scope a selection by a chat or a workspace.',
          )
        : null;
    }
    case 'core.chat.message.send':
      return isUuid(params.commandId)
        ? null
        : refuse('invalid_argument', 'A cloud chat commandId must be a UUID.');
    case 'core.chat.create': {
      const { action } = params;
      const unserved = (fields, details = {}) =>
        refuseWith(
          'capability_unavailable',
          'Cloud chats do not serve these fields.',
          {
            details: { unsupported: fields, ...details },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          },
        );
      if (action.type !== 'chat.create_tab')
        return unserved(['action.type'], { reason: 'file_tabs_unsupported' });
      const unsupported = [
        ...Object.keys(action).filter(
          (field) => !CREATE_FIELDS.includes(field),
        ),
        ...(params.expectedRevision === undefined ? [] : ['expectedRevision']),
        ...(params.expectedTabRevision === undefined
          ? []
          : ['expectedTabRevision']),
      ];
      if (unsupported.length > 0) return unserved(unsupported);
      if (!isUuid(action.tabId))
        return refuseWith(
          'invalid_argument',
          'A cloud chat tabId must be a UUID.',
          { details: { field: 'action.tabId', format: 'uuid' } },
        );
      if (action.title !== undefined && action.title.length > MAX_TITLE_LENGTH)
        return refuseWith('invalid_argument', 'The chat title is too long.', {
          details: { field: 'action.title', maxLength: MAX_TITLE_LENGTH },
        });
      return null;
    }
    case 'core.chat.events':
      return params.scope === 'all'
        ? refuse(
            'capability_unavailable',
            'This core streams one task at a time.',
          )
        : null;
    default:
      return null;
  }
}

export function extraCloudTaskIds(count) {
  return Array.from(
    { length: count },
    (_, index) =>
      `7e2c1f4a-3b5d-4c8e-9a1f-1${index.toString(16).padStart(11, '0')}`,
  );
}

export async function createCloudChatsWorld({ accountId, extraTasks = 0 }) {
  await loadWebCoreWire();
  const seeded = SEEDED_CLOUD_CHATS;
  const state = {
    revision: 4,
    transcripts: seedTranscripts(),
    meters: seedMeters(),
    runtime: { [seeded.rootChatId]: 'idle', [seeded.secondChatId]: 'idle' },
    questions: [
      {
        requestId: seeded.questionId,
        chatId: seeded.rootChatId,
        toolUseId: seeded.questionToolUseId,
        questions: [ROOM_QUESTION],
      },
    ],
    sends: [],
    secretSubmits: [],
    secrets: [],
    refuseNextSecretSubmit: false,
    archived: new Set(),
    trashed: new Set(),
    taskDeletes: [],
    archiveRevisions: new Map(),
    restores: [],
    deliverables: [],
    artifactReads: [],
    workspaceFiles: [],
    workspaceFileUploads: [],
    openUploads: new Map(),
    approvals: [],
    approvalAnswers: [],
    answers: [],
    chats: new Map([
      [
        seeded.rootChatId,
        {
          worktreeId: seeded.taskId,
          title: seeded.taskTitle,
          createdAt: AT,
          executionHarness: 'claude',
        },
      ],
      [
        seeded.secondChatId,
        {
          worktreeId: seeded.taskId,
          title: seeded.secondChatTitle,
          createdAt: AT,
        },
      ],
      ...extraCloudTaskIds(extraTasks).map((chatId, index) => [
        chatId,
        {
          worktreeId: chatId,
          title: `Perf task ${index + 1}`,
          createdAt: new Date(AT_MS - (index + 1) * 60_000).toISOString(),
        },
      ]),
    ]),
    attachments: new Map([[seeded.secondChatId, [...seeded.attachments]]]),
    creates: [],
    createDelayMs: 0,
    createRefusals: [],
    extraAnswers: new Map(),
    tasks: {},
    activeTurns: {},
    replyDelayMs: 100,
    sendDelayMs: 0,
    startDelayMs: 0,
    cancels: [],
    snapshotReads: 0,
    liveTurns: {},
    files: { ...seeded.files },
    sandboxAsleep: false,
    sandboxAsleepAs: undefined,
    deletes: [],
  };
  for (const chatId of extraCloudTaskIds(extraTasks))
    state.transcripts[chatId] = [];
  const finishers = new Map();
  const startingTurns = new Map();
  const cancelledStarting = new Set();
  const subscriptions = new Map();
  const listeners = new Set();
  let sequence = 0;

  const cursor = () => ({ daemonEpoch: EPOCH, sequence });

  const emit = (stream, item, matches = () => true) => {
    sequence += 1;
    for (const [subscriptionId, subscription] of subscriptions) {
      if (subscription.method !== stream || !matches(subscription.params))
        continue;
      const value =
        typeof item === 'function' ? item(subscription.params) : item;
      const notification = {
        jsonrpc: '2.0',
        method: `${stream}.item`,
        params: {
          subscriptionId,
          cursor: cursor(),
          itemId: randomUUID(),
          occurredAt: new Date().toISOString(),
          item: value,
        },
      };
      for (const listener of listeners) listener(notification);
    }
  };

  const chatsOf = (worktreeId) =>
    [...state.chats.entries()]
      .filter(([, chat]) => chat.worktreeId === worktreeId)
      .map(([chatId, chat]) => ({ chatId, ...chat }))
      .sort(
        (a, b) =>
          Number(b.chatId === worktreeId) - Number(a.chatId === worktreeId),
      );
  const tasks = () =>
    [...state.chats.entries()]
      .filter(
        ([chatId, chat]) =>
          chat.worktreeId === chatId && !state.archived.has(chatId),
      )
      .map(([chatId, chat]) => ({ worktreeId: chatId, ...chat }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const isTask = (worktreeId) =>
    typeof worktreeId === 'string' &&
    state.chats.get(worktreeId.toLowerCase())?.worktreeId ===
      worktreeId.toLowerCase();
  const filesOf = (chatId) =>
    chatId === seeded.rootChatId || chatId === seeded.secondChatId
      ? state.files
      : {};

  const committedRuntime = (chatId) =>
    activeTurnOf(chatId) === undefined
      ? { status: 'streaming', queuedMessageIds: [] }
      : runtimeOf(chatId);

  const QUESTION_TURN = 'e2e-question-turn';
  const activeTurnOf = (chatId) =>
    state.activeTurns[chatId] ??
    (state.questions.some((question) => question.chatId === chatId)
      ? QUESTION_TURN
      : undefined);

  const tab = (chat) => ({
    chatId: chat.chatId,
    title: chat.title,
    kind: 'chat',
    createdAt: chat.createdAt,
    transcriptRevision: state.transcripts[chat.chatId].length,
    ...(chat.executionHarness === undefined
      ? {}
      : {
          settings: {
            model: null,
            providerId: null,
            executionHarness: chat.executionHarness,
            modelSelectionMode: 'manual',
            thinkingLevel: null,
            speed: null,
            planMode: false,
            approvalMode: null,
            interfaceMode: null,
            customTitle: null,
          },
        }),
  });

  const runtimeOf = (chatId) => {
    const turnId = activeTurnOf(chatId);
    const queuedMessageIds = [...startingTurns.values()]
      .filter((starting) => starting.chatId === chatId)
      .map((starting) => starting.messageId);
    return {
      status:
        turnId === undefined
          ? queuedMessageIds.length > 0
            ? 'awaiting_input'
            : (state.runtime[chatId] ?? 'idle')
          : state.questions.some((question) => question.chatId === chatId)
            ? 'awaiting_input'
            : 'streaming',
      queuedMessageIds,
      ...(turnId === undefined ? {} : { activeTurnId: turnId }),
    };
  };

  const liveIdle = (chatId) =>
    emit(
      'core.chat.live.events',
      { kind: 'idle', chatId },
      (each) => each.scope?.chatId?.toLowerCase() === chatId,
    );

  const EVENTS_REVISION = 2;
  const TRANSCRIPT_PAGE_REVISION = 2;
  const metered = (message, revision) => {
    const meter = state.meters.get(message.id);
    return revision === EVENTS_REVISION && meter !== undefined
      ? { ...message, meter }
      : message;
  };

  const chatBatch = (worktreeId, changes) => {
    const baseRevision = state.revision;
    state.revision += 1;
    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    emit(
      'core.chat.events',
      (params) => ({
        schemaVersion: 1,
        eventId,
        occurredAt,
        projectId: seeded.workspaceId,
        worktreeId,
        baseRevision,
        revision: state.revision,
        changes: changes.map((change) =>
          change.type === 'message.upserted'
            ? { ...change, message: metered(change.message, params.revision) }
            : change,
        ),
      }),
      (params) => params.scope?.worktreeId?.toLowerCase() === worktreeId,
    );
    emit(
      'core.chat.task.events',
      {
        kind: 'task',
        workspaceId: seeded.workspaceId,
        worktreeId,
        batchId: String(state.revision),
      },
      (each) =>
        each.scope === 'all' || each.scope?.workspaceId === seeded.workspaceId,
    );
  };

  const finishAnsweredTurn = (question) => {
    const messages = state.transcripts[question.chatId];
    const asking = messages.find((message) =>
      message.blocks.some(
        (block) =>
          block.type === 'tool_use' && block.toolUseId === question.toolUseId,
      ),
    );
    const reply = text(
      `${question.requestId}-reply`,
      'assistant',
      'Studio B it is.',
      0,
    );
    reply.timestamp = Date.now();
    messages.push(reply);
    chatBatch(state.chats.get(question.chatId).worktreeId, [
      ...(asking === undefined
        ? []
        : [
            {
              type: 'message.upserted',
              chatId: question.chatId,
              message: asking,
            },
          ]),
      { type: 'message.upserted', chatId: question.chatId, message: reply },
      {
        type: 'runtime.patched',
        chatId: question.chatId,
        runtime: committedRuntime(question.chatId),
      },
    ]);
    liveIdle(question.chatId);
  };

  const runTurn = (chatId, user, turnId, replyText) => {
    const worktreeId = state.chats.get(chatId).worktreeId;
    const messages = state.transcripts[chatId];
    startingTurns.set(turnId, { chatId, messageId: user.id });
    setTimeout(() => {
      chatBatch(worktreeId, [
        {
          type: 'runtime.patched',
          chatId,
          runtime: { status: 'awaiting_input', queuedMessageIds: [user.id] },
        },
      ]);
      setTimeout(
        () => {
          startingTurns.delete(turnId);
          messages.push(user);
          state.activeTurns[chatId] = turnId;
          state.sandboxAsleep = false;
          chatBatch(worktreeId, [
            { type: 'message.upserted', chatId, message: user },
            { type: 'runtime.patched', chatId, runtime: runtimeOf(chatId) },
          ]);
          const finish = (body) => {
            clearTimeout(timer);
            finishers.delete(turnId);
            const reply = text(`${user.id}-reply`, 'assistant', body, 0);
            reply.timestamp = Date.now();
            messages.push(reply);
            state.meters.set(
              reply.id,
              replyMeter(turnId, 10_000 + messages.length * 1_000),
            );
            delete state.activeTurns[chatId];
            chatBatch(worktreeId, [
              { type: 'message.upserted', chatId, message: user },
              { type: 'message.upserted', chatId, message: reply },
              {
                type: 'runtime.patched',
                chatId,
                runtime: committedRuntime(chatId),
              },
            ]);
            liveIdle(chatId);
          };
          const stoppedFirst = cancelledStarting.delete(turnId);
          const timer = setTimeout(
            () => finish(stoppedFirst ? 'Stopped.' : replyText),
            stoppedFirst ? 20 : state.replyDelayMs,
          );
          finishers.set(turnId, finish);
        },
        Math.max(20, state.startDelayMs),
      );
    }, 0);
  };

  const filesUnder = (files, directory) => {
    const prefix = directory === '' ? '' : `${directory}/`;
    const entries = new Map();
    for (const path of Object.keys(files)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...more] = path.slice(prefix.length).split('/');
      const kind = more.length > 0 ? 'directory' : 'file';
      entries.set(name, {
        name,
        relativePath: `${prefix}${name}`,
        kind,
        isIgnored: false,
        isIndexExcluded: false,
        isSymlink: false,
        hasChildren: kind === 'directory',
      });
    }
    return [...entries.values()];
  };

  const answer = (method, params) => {
    const extra = state.extraAnswers.get(method);
    if (extra) return extra(params);
    if (state.sandboxAsleep && SANDBOX_NAMESPACES[method] !== undefined)
      return sandboxSleeping(method, state.sandboxAsleepAs);
    switch (method) {
      case 'core.workspace.list':
        return ok({
          items: [
            {
              workspaceId: seeded.workspaceId,
              name: seeded.workspaceName,
              kind: 'cowork',
              ownerOrganizationId: null,
              revision: 1,
              repositorySources: [],
              settings: {},
              deletionRetentionDays: 7,
            },
          ],
          nextCursor: null,
        });
      case 'core.archive.container.list': {
        if (
          params.workspaceId !== undefined &&
          !same(params.workspaceId, seeded.workspaceId)
        )
          return ok({ workspaceId: params.workspaceId, containers: [] });
        return ok({
          workspaceId: params.workspaceId ?? null,
          containers: [...state.archived].map((chatId) => ({
            archiveId: `work-entry:${chatId}`,
            kind: 'work-entry',
            workspaceId: seeded.workspaceId,
            workspaceName: seeded.workspaceName,
            revision: state.archiveRevisions.get(chatId) ?? 1,
            name: state.chats.get(chatId)?.title ?? 'Untitled',
            branchName: null,
            archivedAt: AT,
            expiresAt: state.trashed.has(chatId) ? TRASH_EXPIRES_AT : null,
            locked: !state.trashed.has(chatId),
            lockedAt: state.trashed.has(chatId) ? null : AT,
            chatCount: 0,
            archivedChatCount: 0,
            executionCount: 0,
            partiallyRestored: false,
            scope: { workspaceId: seeded.workspaceId, chatId },
          })),
        });
      }
      case 'core.archive.container.restore': {
        state.restores.push(params);
        const [kind, chatId] = params.archiveId.split(':');
        if (kind !== 'work-entry' || !state.archived.has(chatId))
          return refuse('not_found', 'The archived item was not found.');
        if (!same(params.destinationScope.workspaceId, seeded.workspaceId))
          return refuse(
            'invalid_argument',
            'The web core restores an archived item only in place.',
          );
        if (
          params.expectedRevision !== (state.archiveRevisions.get(chatId) ?? 1)
        )
          return refuse(
            'failed_precondition',
            'The archived item changed.',
            'core.archive.revisionConflict',
          );
        state.archived.delete(chatId);
        state.trashed.delete(chatId);
        state.revision += 1;
        return ok({
          operation: {
            operationId: randomUUID(),
            kind: 'core.archive.container.restore',
            status: 'completed',
          },
          restoredScope: { workspaceId: seeded.workspaceId, chatId },
        });
      }
      case 'core.chat.archive': {
        const { action } = params;
        const chatId = String(action.tabId).toLowerCase();
        if (
          action.type !== 'chat.archive_tab' ||
          !same(params.projectId, seeded.workspaceId) ||
          !isTask(chatId) ||
          !same(params.worktreeId, chatId)
        )
          return refuse('not_found', 'The chat was not found.');
        const already = state.archived.has(chatId);
        state.archived.add(chatId);
        if (!already) state.revision += 1;
        return ok({
          commandId: params.commandId,
          revision: 0,
          outcome: already ? 'already_applied' : 'applied',
          entityId: chatId,
        });
      }
      case 'core.chat.delete': {
        state.taskDeletes.push(params);
        const { action } = params;
        const chatId = String(action.tabId).toLowerCase();
        if (
          action.type !== 'chat.close_tab' ||
          action.mode !== 'discard' ||
          !same(params.projectId, seeded.workspaceId) ||
          !isTask(chatId) ||
          !same(params.worktreeId, chatId)
        )
          return refuse('not_found', 'The chat was not found.');
        const already = state.trashed.has(chatId);
        state.archived.add(chatId);
        state.trashed.add(chatId);
        if (!already) state.revision += 1;
        return ok({
          commandId: params.commandId,
          revision: 0,
          outcome: already ? 'already_applied' : 'applied',
          entityId: chatId,
        });
      }
      case 'core.artifact.list': {
        const owner = params.owner;
        if (owner?.kind === 'workspace' && !same(owner.id, seeded.workspaceId))
          return refuse('not_found', 'The artifact was not found.');
        const chatId = owner?.kind === 'chat' ? owner.id.toLowerCase() : null;
        if (chatId !== null && !heldChat(chatId)) return chatNotFound();
        const wants = (kind) =>
          params.kinds.length === 0 || params.kinds.includes(kind);
        const shared =
          owner?.kind === 'workspace'
            ? state.workspaceFiles.map((file) => ({
                artifactId: `wsf:${seeded.workspaceId}:${file.id}`,
                owner: { kind: 'workspace', id: seeded.workspaceId },
                kind: 'file',
                name: file.name,
                mediaType: file.mediaType,
                sizeBytes: file.sizeBytes,
                sha256: 'a'.repeat(64),
                createdAt: AT,
                availability: 'available',
                transfer: null,
                ...(params.revision === 2 ? { versionId: file.versionId } : {}),
              }))
            : [];
        const attached =
          chatId !== null && wants('attachment')
            ? (state.attachments.get(chatId) ?? []).map((row) => ({
                artifactId: `att:${chatId}:${row.attachmentId}`,
                owner: { kind: 'chat', id: chatId },
                kind: 'attachment',
                name: row.filename,
                mediaType: row.mediaType,
                sizeBytes: row.sizeBytes,
                sha256: 'a'.repeat(64),
                createdAt: AT,
                availability: 'available',
                transfer: null,
              }))
            : [];
        const saved = (wants('file') ? state.deliverables : [])
          .filter((deliverable) => deliverable.chatId === chatId)
          .map((deliverable) => ({
            artifactId: `dlv:${deliverable.chatId}:${deliverable.id}`,
            owner: { kind: 'chat', id: deliverable.chatId },
            kind: 'file',
            name: deliverable.name,
            mediaType: 'text/csv',
            sizeBytes: Buffer.byteLength(deliverable.content),
            sha256: 'd'.repeat(64),
            createdAt: AT,
            availability: 'available',
            transfer: null,
          }));
        return ok({
          artifacts: [...shared, ...attached, ...saved],
          nextCursor: null,
        });
      }
      case 'core.approval.request.list': {
        const chatId = String(params.scope?.chatId ?? '').toLowerCase();
        if (!heldChat(chatId))
          return refuse('not_found', 'The chat was not found.');
        const revised = params.revision === APPROVAL_LIST_REVISION;
        return ok({
          requests: state.approvals
            .filter(
              (approval) =>
                approval.chatId === chatId &&
                params.states.includes(approval.state),
            )
            .map(({ presentation, ...request }) =>
              revised ? { ...request, presentation } : request,
            ),
          nextCursor: null,
          ...(revised
            ? { viewer: { canAnswerQuestions: true, canApprove: true } }
            : {}),
        });
      }
      case 'core.approval.request.respond': {
        const approval = state.approvals.find(
          (each) => each.requestId === params.requestId,
        );
        if (approval === undefined)
          return refuse('not_found', 'The approval was not found.');
        if (approval.state !== 'pending')
          return refuse('failed_precondition', 'The approval was settled.');
        state.approvalAnswers.push(params);
        approval.state = params.decision === 'allow' ? 'allowed' : 'denied';
        emit(
          'core.approval.request.events',
          {
            kind: 'resolved',
            requestId: approval.requestId,
            state: approval.state,
            occurredAt: new Date().toISOString(),
          },
          (each) => same(each.scope?.chatId, approval.chatId),
        );
        const { presentation: _card, ...request } = approval;
        return ok(request);
      }
      case 'core.chat.task.list':
        if (params.scope?.workspaceId !== seeded.workspaceId)
          return ok({ items: [], nextCursor: null });
        return ok({
          items: tasks()
            .filter(
              (task) =>
                params.scope.worktreeIds?.includes(task.worktreeId) ?? true,
            )
            .map((task) => ({
              workspaceId: seeded.workspaceId,
              worktreeId: task.worktreeId,
              title: task.title,
              state: state.questions.some(
                (question) =>
                  state.chats.get(question.chatId)?.worktreeId ===
                  task.worktreeId,
              )
                ? 'awaiting_user'
                : 'idle',
              updatedAt: task.createdAt,
              revision: state.revision,
            })),
          nextCursor: null,
          recheckWorktreeIds: [],
          ...(params.scope.worktreeIds === undefined
            ? {}
            : { visibleWorktreeIds: tasks().map((task) => task.worktreeId) }),
        });
      case 'core.chat.snapshot.get': {
        state.snapshotReads += 1;
        const worktreeId = params.scope.worktreeId.toLowerCase();
        const chats = chatsOf(worktreeId);
        const opened = (params.chatId ?? worktreeId).toLowerCase();
        return ok({
          workspaceId: seeded.workspaceId,
          worktreeId,
          revision: state.revision,
          eventsCursor: cursor(),
          tabs: { activeTabId: opened, items: chats.map(tab) },
          ...(state.tasks[opened] === undefined
            ? {}
            : { tasks: state.tasks[opened] }),
          archives: [],
          runtimeByChatId: Object.fromEntries(
            chats.map((chat) => [chat.chatId, runtimeOf(chat.chatId)]),
          ),
          queue: [],
          pendingQuestions: state.questions.filter(
            (question) =>
              state.chats.get(question.chatId)?.worktreeId === worktreeId,
          ),
        });
      }
      case 'core.chat.list':
        if (
          params.scope?.workspaceId !== seeded.workspaceId ||
          !isTask(params.scope?.worktreeId)
        )
          return ok({ items: [], nextCursor: null });
        return ok({
          items: chatsOf(params.scope.worktreeId.toLowerCase()).map(
            ({ chatId, worktreeId, title, createdAt }) => ({
              chatId,
              workspaceId: seeded.workspaceId,
              worktreeId,
              title,
              state:
                state.activeTurns[chatId] !== undefined
                  ? 'running'
                  : state.questions.some(
                        (question) => question.chatId === chatId,
                      )
                    ? 'awaiting_user'
                    : 'idle',
              revision: state.revision,
              createdAt,
            }),
          ),
          nextCursor: null,
        });
      case 'core.chat.transcript.page': {
        const chatId = params.scope?.chatId ?? seeded.rootChatId;
        const messages = state.transcripts[chatId];
        if (messages === undefined)
          return refuse('not_found', 'No such chat.', 'core.chat.notFound');
        return ok({
          messages: messages.map((message) =>
            params.revision === TRANSCRIPT_PAGE_REVISION
              ? metered(message, EVENTS_REVISION)
              : message,
          ),
          totalMessages: messages.length,
          transcriptRevision: messages.length,
        });
      }
      case 'core.chat.message.send': {
        const chatId = params.chatId;
        const messages = state.transcripts[chatId];
        if (messages === undefined)
          return refuse('not_found', 'No such chat.', 'core.chat.notFound');
        state.sends.push(params);
        const take = () => {
          const user = text(params.messageId, 'user', params.text, 0);
          user.timestamp = Date.now();
          const turnId = `turn-${params.commandId}`;
          runTurn(chatId, user, turnId, `Seeded reply: ${params.text}`);
          return ok({
            commandId: params.commandId,
            revision: state.revision,
            outcome: 'applied',
            entityId: turnId,
            messageId: params.messageId,
          });
        };
        if (state.sendDelayMs <= 0) return take();
        return new Promise((resolve) =>
          setTimeout(() => resolve(take()), state.sendDelayMs),
        );
      }
      case 'core.chat.turn.cancel': {
        state.cancels.push(params);
        const chatId = params.chatId.toLowerCase();
        const chat = state.chats.get(chatId);
        if (chat === undefined) return chatNotFound();
        const starting = startingTurns.has(params.turnId);
        const running = starting || activeTurnOf(chatId) === params.turnId;
        if (starting) cancelledStarting.add(params.turnId);
        else if (running)
          setTimeout(() => finishers.get(params.turnId)?.('Stopped.'), 20);
        return ok({
          chatId,
          workspaceId: seeded.workspaceId,
          worktreeId: chat.worktreeId,
          title: chat.title,
          state: running ? 'running' : 'idle',
          revision: 0,
          createdAt: chat.createdAt,
          updatedAt: new Date().toISOString(),
        });
      }
      case 'core.chat.send.receipt': {
        const sent = state.sends.find(
          (each) => each.commandId === params.commandId,
        );
        if (sent === undefined) return ok({ outcome: 'missing' });
        return ok({
          outcome: 'matched',
          receipt: {
            commandId: sent.commandId,
            revision: state.revision,
            outcome: 'applied',
          },
        });
      }
      case 'core.chat.secretRequest.submit': {
        const question = state.questions.find(
          (each) =>
            each.requestId === params.interactionId &&
            each.questions[0]?.secretRequest !== undefined,
        );
        if (question === undefined)
          return refuse(
            'not_found',
            'The secret request was not found.',
            'core.chat.secretRequest.notFound',
          );
        const requested = question.questions[0].secretRequest.secrets;
        if (state.refuseNextSecretSubmit) {
          state.refuseNextSecretSubmit = false;
          return {
            error: {
              kind: 'invalid_argument',
              message: 'Agentic Core refused a value.',
              code: 'core.chat.secretRequest.invalid',
              details: {
                field: `values.${requested[0].name}`,
                reason: 'too_long',
              },
              retry: { kind: 'never' },
            },
          };
        }
        const missing = requested.find(
          (secret) =>
            params.action === 'provide' &&
            secret.required !== false &&
            params.values?.[secret.name] === undefined,
        );
        if (missing !== undefined)
          return {
            error: {
              kind: 'invalid_argument',
              message: 'Agentic Core refused a value.',
              code: 'core.chat.secretRequest.invalid',
              details: {
                field: `values.${missing.name}`,
                reason: 'required_missing',
              },
              retry: { kind: 'never' },
            },
          };
        state.secretSubmits.push(params);
        state.questions = state.questions.filter((each) => each !== question);
        const secrets = requested.map((secret) => ({
          name: secret.name,
          state:
            params.action === 'provide' &&
            params.values?.[secret.name] !== undefined
              ? 'provided'
              : 'skipped',
        }));
        for (const secret of secrets)
          if (
            secret.state === 'provided' &&
            !state.secrets.some((held) => held.name === secret.name)
          )
            state.secrets.push({
              name: secret.name,
              createdAt: AT,
              lastUsedAt: null,
              expiresAt: '2026-11-18T09:00:00.000Z',
            });
        chatBatch(state.chats.get(question.chatId).worktreeId, [
          {
            type: 'pending_question.removed',
            chatId: question.chatId,
            requestId: question.requestId,
          },
        ]);
        setTimeout(() => finishAnsweredTurn(question), 50);
        return ok({
          chatId: question.chatId,
          interactionId: question.requestId,
          status: params.action === 'provide' ? 'submitted' : 'rejected',
          secrets,
        });
      }
      case 'core.chat.secret.list':
        return ok({ chatId: params.chatId, secrets: [...state.secrets] });
      case 'core.chat.secret.revoke': {
        const held = state.secrets.some(
          (secret) => secret.name === params.name,
        );
        if (!held)
          return refuse(
            'not_found',
            'The chat holds no such secret.',
            'core.chat.secret.notFound',
          );
        state.secrets = state.secrets.filter(
          (secret) => secret.name !== params.name,
        );
        return ok({ chatId: params.chatId, name: params.name, revoked: true });
      }
      case 'core.chat.question.respond': {
        const question = state.questions.find(
          (each) => each.requestId === params.questionId,
        );
        if (question === undefined)
          return refuse(
            'not_found',
            'No such question.',
            'core.chat.question.notFound',
          );
        state.answers.push(params);
        state.questions = state.questions.filter((each) => each !== question);
        chatBatch(state.chats.get(question.chatId).worktreeId, [
          {
            type: 'pending_question.removed',
            chatId: question.chatId,
            requestId: question.requestId,
          },
        ]);
        setTimeout(() => finishAnsweredTurn(question), 50);
        return ok({
          chatId: question.chatId,
          workspaceId: seeded.workspaceId,
          worktreeId: seeded.taskId,
          title: seeded.taskTitle,
          state: 'idle',
          revision: state.revision,
          createdAt: AT,
          updatedAt: new Date().toISOString(),
        });
      }
      case 'core.catalog.snapshot.get': {
        const wants = (kind) =>
          (params.kinds ?? []).length === 0 || params.kinds.includes(kind);
        return ok({
          revision: 1,
          entries: CATALOG_ENTRIES.filter((entry) => wants(entry.kind)),
          generatedAt: AT,
          ...(params.revision !== undefined && wants('model')
            ? {
                cloudModels: {
                  models: [],
                  modelHarnesses: {},
                  defaultModelId: null,
                  defaultModelBlocked: false,
                },
              }
            : {}),
        });
      }
      case 'core.catalog.selection.get':
        return ok({ revision: 1, selectedItemIds: [], unavailableItemIds: [] });
      case 'worker.filesystem.roots.list':
        return ok({
          roots: [
            {
              fileRootId: FILE_ROOT_ID,
              name: seeded.taskTitle,
              kind: 'workspace-root',
            },
          ],
        });
      case 'worker.filesystem.directory.list':
        return ok({
          entries: filesUnder(
            filesOf(params.scope.chatId.toLowerCase()),
            params.relativePath,
          ),
        });
      case 'worker.filesystem.search':
        return ok({
          matches: Object.keys(filesOf(params.scope.chatId.toLowerCase())).map(
            (path) => ({
              fileRootId: FILE_ROOT_ID,
              path,
              kind: 'file',
              name: path.split('/').pop(),
              isIgnored: false,
            }),
          ),
          nextCursor: null,
          truncated: false,
        });
      case 'worker.filesystem.link.resolve': {
        const href = String(params.href);
        const relativePath = href.startsWith(SANDBOX_WORKSPACE)
          ? href.slice(SANDBOX_WORKSPACE.length)
          : href.startsWith('/')
            ? null
            : href.replace(/^\.\//, '');
        if (relativePath === null)
          return refuse(
            'failed_precondition',
            'The link points outside the task folder.',
            'worker.filesystem.link.outsideRoots',
          );
        if (
          filesOf(params.scope.chatId.toLowerCase())[relativePath] === undefined
        )
          return refuse(
            'not_found',
            'No such file.',
            'worker.filesystem.link.notFound',
          );
        return ok({
          fileRootId: FILE_ROOT_ID,
          relativePath,
          name: relativePath.split('/').pop(),
          kind: 'file',
        });
      }
      case 'worker.filesystem.entry.move': {
        const files = filesOf(params.scope.chatId.toLowerCase());
        const content = files[params.fromRelativePath];
        if (content === undefined)
          return refuse(
            'not_found',
            'No such file.',
            'worker.filesystem.entry.notFound',
          );
        if (files[params.toRelativePath] !== undefined)
          return refuse(
            'already_exists',
            'A file already exists there.',
            'worker.filesystem.entry.exists',
          );
        delete files[params.fromRelativePath];
        files[params.toRelativePath] = content;
        return ok({
          fromRelativePath: params.fromRelativePath,
          toRelativePath: params.toRelativePath,
          version: `v-${Buffer.byteLength(content)}`,
          sourceFileRootId: FILE_ROOT_ID,
          destinationFileRootId: FILE_ROOT_ID,
          requestedToRelativePath: params.toRelativePath,
          conflictPolicy: params.conflictPolicy,
        });
      }
      case 'worker.artifact.download.read': {
        state.artifactReads.push(params);
        const [kind, id] = params.artifactId.split(':');
        const chatId = String(params.scope?.chatId ?? '').toLowerCase();
        const found =
          kind === 'deliverable'
            ? state.deliverables.find(
                (deliverable) =>
                  deliverable.id === id && deliverable.chatId === chatId,
              )
            : undefined;
        if (found === undefined)
          return refuse(
            'not_found',
            'The artifact was not found.',
            'worker.artifact.notFound',
          );
        const bytes = Buffer.from(found.content);
        const end = Math.min(bytes.byteLength, params.offset + params.length);
        return ok({
          sizeBytes: bytes.byteLength,
          offset: params.offset,
          data: bytes.subarray(params.offset, end).toString('base64'),
          nextOffset: end < bytes.byteLength ? end : null,
        });
      }
      case 'worker.filesystem.file.read': {
        const content = filesOf(params.scope.chatId.toLowerCase())[
          params.relativePath
        ];
        if (content === undefined)
          return refuse(
            'not_found',
            'No such file.',
            'worker.filesystem.file.notFound',
          );
        const sizeBytes = Buffer.byteLength(content);
        return ok({
          fileRootId: FILE_ROOT_ID,
          relativePath: params.relativePath,
          name: params.relativePath.split('/').pop(),
          contentKind: 'markdown',
          encoding: 'utf8',
          content,
          sizeBytes,
          returnedBytes: sizeBytes,
          truncated: false,
          modifiedAt: AT,
          version: `v-${sizeBytes}`,
        });
      }
      case 'worker.filesystem.entry.delete': {
        const files = filesOf(params.scope.chatId.toLowerCase());
        const below = `${params.relativePath}/`;
        const removed = Object.keys(files).filter(
          (path) =>
            path === params.relativePath ||
            (params.recursive && path.startsWith(below)),
        );
        if (removed.length === 0)
          return refuse(
            'not_found',
            'No such file or folder.',
            'worker.filesystem.entry.notFound',
          );
        state.deletes.push(params);
        for (const path of removed) delete files[path];
        return ok({
          deleted: true,
          deletedEntryCount: removed.length,
          disposition: params.disposition,
        });
      }
      case 'core.client.lease.acquire':
      case 'core.client.lease.renew':
        return ok({
          leaseId: 'e2e-lease',
          clientInstanceId: params.clientInstanceId ?? 'e2e-client',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          renewAfterMs: 30_000,
          revision: (params.expectedRevision ?? 0) + 1,
        });
      case 'core.client.lease.release':
        return ok({
          released: true,
          releasedRegistrationCount: 0,
          failedRequestIds: [],
        });
      case 'core.events.ack':
        return ok({ acknowledgedCursor: params.cursor });
      case 'core.events.unsubscribe':
        return ok({
          unsubscribed: subscriptions.delete(params.subscriptionId),
        });
      case 'core.chat.create':
        return createChat(params);
      case 'worker.artifact.upload.open': {
        state.workspaceFileUploads.push({ method, params });
        const fileId = params.artifactId.slice('workspace-file:'.length);
        const uploadId = `upload-${params._meta.idempotencyKey}`;
        if (!state.openUploads.has(uploadId))
          state.openUploads.set(uploadId, { ...params, fileId, bytes: [] });
        return ok({
          artifact: {
            artifactId: params.artifactId,
            name: params.name,
            mediaType: params.mediaType,
            sizeBytes: params.sizeBytes,
            sha256: params.sha256,
            storageState: 'pending',
            createdAt: AT,
          },
          uploadId,
          chunkSizeBytes: 4 * 1024 * 1024,
          nextOffset: 0,
        });
      }
      case 'worker.artifact.upload.write': {
        state.workspaceFileUploads.push({ method, params });
        const upload = state.openUploads.get(params.uploadId);
        if (upload === undefined)
          return refuse('not_found', 'The upload was not found.');
        const bytes = Buffer.from(params.data, 'base64');
        upload.bytes.push(bytes);
        return ok({ nextOffset: params.offset + bytes.byteLength });
      }
      case 'worker.artifact.upload.commit': {
        state.workspaceFileUploads.push({ method, params });
        const upload = state.openUploads.get(params.uploadId);
        if (upload === undefined)
          return refuse('not_found', 'The upload was not found.');
        if (
          upload.fileId !== '' &&
          state.workspaceFiles.find((row) => row.id === upload.fileId)
            ?.versionId !== upload.expectedVersionId
        )
          return refuse(
            'conflict',
            'This file has a newer version.',
            'worker.artifact.upload.revisionConflict',
          );
        state.openUploads.delete(params.uploadId);
        const id = upload.fileId === '' ? randomUUID() : upload.fileId;
        state.workspaceFiles = [
          ...state.workspaceFiles.filter((row) => row.id !== id),
          {
            id,
            versionId: randomUUID(),
            name: upload.name,
            mediaType: upload.mediaType,
            sizeBytes: upload.sizeBytes,
          },
        ];
        return ok({
          artifactId: `workspace-file:${id}`,
          name: upload.name,
          mediaType: upload.mediaType,
          sizeBytes: upload.sizeBytes,
          sha256: upload.sha256,
          storageState: 'available',
          createdAt: AT,
        });
      }
      case 'worker.artifact.delete': {
        if (params.artifactId.startsWith('workspace-file:')) {
          const fileId = params.artifactId.slice('workspace-file:'.length);
          const kept = state.workspaceFiles.filter((row) => row.id !== fileId);
          if (kept.length === state.workspaceFiles.length)
            return refuse(
              'not_found',
              'The artifact was not found.',
              'worker.artifact.notFound',
            );
          state.workspaceFiles = kept;
          return ok({ artifactId: params.artifactId, storageState: 'deleted' });
        }
        const chatId = params.scope.chatId.toLowerCase();
        const [kind, attachmentId] = params.artifactId.split(':');
        const rows = state.attachments.get(chatId) ?? [];
        const kept = rows.filter((row) => row.attachmentId !== attachmentId);
        if (kind !== 'attachment' || kept.length === rows.length)
          return refuse(
            'not_found',
            'The artifact was not found.',
            'worker.artifact.notFound',
          );
        state.attachments.set(chatId, kept);
        return ok({ artifactId: params.artifactId, storageState: 'deleted' });
      }
      default:
        return undefined;
    }
  };

  const creating = new Set();

  const createChat = async (params) => {
    state.creates.push(params);
    const tabId = params.action.tabId.toLowerCase();
    const projectId = params.projectId.toLowerCase();
    const worktreeId = params.worktreeId.toLowerCase();
    const receipt = {
      commandId: params.commandId,
      revision: 0,
      entityId: tabId,
    };
    const held = state.chats.get(tabId);
    if (
      held !== undefined &&
      (projectId !== seeded.workspaceId || held.worktreeId !== worktreeId)
    )
      return ok({
        ...receipt,
        outcome: 'conflict',
        reason: 'Another chat already uses this tab id.',
      });
    if (held === undefined && creating.has(tabId))
      return refuseWith(
        'unavailable',
        'Another create of this tab is in progress.',
        { retry: { kind: 'same_idempotency_key' } },
      );
    creating.add(tabId);
    try {
      if (state.createDelayMs > 0)
        await new Promise((resolve) =>
          setTimeout(resolve, state.createDelayMs),
        );
      const refusal = state.createRefusals.shift();
      if (refusal !== undefined) return { error: refusal };
      if (projectId !== seeded.workspaceId)
        return refuse('not_found', 'The project was not found.');
      if (held !== undefined)
        return ok({ ...receipt, outcome: 'already_applied' });
      if (worktreeId !== tabId && !isTask(worktreeId))
        return refuse('not_found', 'The task was not found.');
      state.chats.set(tabId, {
        worktreeId,
        title: params.action.title ?? DEFAULT_CHAT_TITLE,
        createdAt: new Date().toISOString(),
      });
      state.transcripts[tabId] = [];
      emit(
        'core.chat.task.events',
        {
          kind: 'task',
          workspaceId: seeded.workspaceId,
          worktreeId,
          batchId: randomUUID(),
        },
        (each) =>
          each.scope === 'all' ||
          each.scope?.workspaceId === seeded.workspaceId,
      );
      return ok({ ...receipt, outcome: 'applied' });
    } finally {
      creating.delete(tabId);
    }
  };

  const LIVE_EVENTS_REVISION = 2;
  const APPROVAL_LIST_REVISION = 2;

  const STREAMS = new Set([
    'core.chat.task.events',
    'core.chat.events',
    'core.chat.live.events',
    'core.approval.request.events',
  ]);

  const open = (method, params) => {
    if (!STREAMS.has(method)) return undefined;
    const subscriptionId = randomUUID();
    subscriptions.set(subscriptionId, { method, params });
    if (method === 'core.chat.live.events') {
      const chatId = params.scope?.chatId ?? seeded.rootChatId;
      const revised = params.revision === LIVE_EVENTS_REVISION;
      const live = (
        state.liveTurns[chatId.toLowerCase()] ??
        (activeTurnOf(chatId.toLowerCase()) === undefined
          ? [{ kind: 'idle', chatId }]
          : [])
      ).filter((item) => revised || item.kind !== 'tool');
      setTimeout(() => {
        for (const item of live)
          emit('core.chat.live.events', item, (each) => each === params);
      }, 0);
    }
    return ok({ subscriptionId, acceptedCursor: params.cursor ?? null });
  };

  const same = (value, id) =>
    typeof value === 'string' && value.toLowerCase() === id;
  const heldChat = (chatId) =>
    typeof chatId === 'string' && state.chats.has(chatId.toLowerCase());
  const chatInTask = (scope, chatId) =>
    same(scope?.workspaceId, seeded.workspaceId) &&
    heldChat(chatId) &&
    same(scope?.worktreeId, state.chats.get(chatId.toLowerCase()).worktreeId);
  const chatNotFound = () => refuse('not_found', 'The chat was not found.');

  const missing = (method, params) => {
    switch (method) {
      case 'core.chat.snapshot.get':
        return chatInTask(
          params.scope,
          params.chatId ?? params.scope.worktreeId,
        )
          ? null
          : chatNotFound();
      case 'core.chat.transcript.page':
      case 'core.chat.send.receipt':
      case 'core.chat.live.events':
        return chatInTask(params.scope, params.scope.chatId)
          ? null
          : chatNotFound();
      case 'core.chat.message.send':
        return chatInTask(params.scope, params.chatId) ? null : chatNotFound();
      case 'core.chat.events':
        return same(params.scope.projectId, seeded.workspaceId) &&
          isTask(params.scope.worktreeId)
          ? null
          : refuse('not_found', 'The task was not found.');
      case 'worker.filesystem.roots.list':
      case 'worker.filesystem.directory.list':
      case 'worker.filesystem.search':
      case 'worker.filesystem.file.read':
      case 'worker.filesystem.link.resolve':
      case 'worker.filesystem.entry.move':
        return heldChat(params.scope.chatId) ? null : chatNotFound();
      case 'worker.artifact.delete':
        if (params.artifactId.startsWith('workspace-file:'))
          return same(params.scope.workspaceId, seeded.workspaceId)
            ? null
            : refuse('not_found', 'The workspace was not found.');
        return heldChat(params.scope.chatId) ? null : chatNotFound();
      case 'worker.artifact.upload.open':
      case 'worker.artifact.upload.write':
      case 'worker.artifact.upload.commit':
        return same(params.scope.workspaceId, seeded.workspaceId)
          ? null
          : refuse('not_found', 'The workspace was not found.');
      case 'worker.filesystem.entry.delete':
        return heldChat(params.scope.chatId) ? null : chatNotFound();
      case 'core.artifact.list':
        return params.owner?.kind !== 'chat' || heldChat(params.owner.id)
          ? null
          : refuse(
              'not_found',
              'The artifact or its owner was not found.',
              'core.artifact.notFound',
            );
      default:
        return null;
    }
  };

  const call = (method, params = {}) => {
    const request = webCoreRequestSchema(method);
    if (request === undefined) {
      const extra = state.extraAnswers.get(method);
      return extra ? extra(params) : undefined;
    }
    if (!STREAMS.has(method) && !servedMethods().includes(method))
      return undefined;
    const parsed = request.safeParse({
      jsonrpc: '2.0',
      id: 'request',
      method,
      params,
    });
    if (!parsed.success)
      return refuse(
        'invalid_argument',
        `The ${method} params are not valid: ${parsed.error.issues
          .map(
            (issue) => `${issue.path.join('.') || 'params'} ${issue.message}`,
          )
          .join('; ')}`,
      );
    return (
      webCoreRefusal(method, params) ??
      missing(method, params) ??
      open(method, params) ??
      answer(method, params)
    );
  };

  const servedMethods = () => [
    ...new Set([
      'core.workspace.list',
      'core.chat.task.list',
      'core.chat.snapshot.get',
      'core.chat.list',
      'core.chat.transcript.page',
      'core.chat.message.send',
      'core.chat.send.receipt',
      'core.chat.question.respond',
      'core.chat.secretRequest.submit',
      'core.chat.secret.list',
      'core.chat.secret.revoke',
      'core.chat.turn.cancel',
      'core.approval.request.list',
      'core.approval.request.respond',
      'core.chat.create',
      'core.chat.archive',
      'core.chat.delete',
      'core.archive.container.list',
      'core.archive.container.restore',
      'core.catalog.snapshot.get',
      'core.catalog.selection.get',
      'core.artifact.list',
      'worker.filesystem.roots.list',
      'worker.filesystem.directory.list',
      'worker.filesystem.search',
      'worker.filesystem.file.read',
      'worker.artifact.delete',
      'worker.filesystem.link.resolve',
      'worker.filesystem.entry.move',
      'worker.artifact.download.read',
      'worker.artifact.upload.open',
      'worker.artifact.upload.write',
      'worker.artifact.upload.commit',
      'worker.filesystem.entry.delete',
      'core.client.lease.acquire',
      'core.client.lease.renew',
      'core.client.lease.release',
      'core.events.ack',
      'core.events.unsubscribe',
      ...state.extraAnswers.keys(),
    ]),
  ];

  const replaceAgentTasks = (chatId, tasks) => {
    state.tasks[chatId] = tasks;
    chatBatch(state.chats.get(chatId).worktreeId, [
      { type: 'agent_tasks.replaced', chatId, tasks },
    ]);
  };

  const startBackgroundAgent = (chatId, { replyCommitted = true } = {}) => {
    const { spawnToolCallId, description, shellDescription } = BACKGROUND_AGENT;
    const at = Date.parse(AT) + 200_000;
    const spawnInput = JSON.stringify({
      description,
      prompt: 'List the config files.',
      subagent_type: 'Explore',
      run_in_background: true,
    });
    const childRow = {
      id: 'e2e-subagent-row',
      role: 'assistant',
      timestamp: at + 1_000,
      parentToolUseId: spawnToolCallId,
      blocks: [{ type: 'text', text: 'I see three config files.' }],
    };
    state.tasks[chatId] = [
      agentTaskRow({
        taskId: 'e2e-task-survey',
        spawnToolCallId,
        description,
        background: true,
      }),
      agentTaskRow({
        taskId: 'e2e-task-shell',
        kind: 'background_shell',
        description: shellDescription,
        native: { toolName: 'Bash' },
        background: true,
      }),
    ];
    if (!replyCommitted) {
      const turnId = 'e2e-spawn-turn';
      const prompt = state.transcripts[chatId].findLast(
        (message) => message.role === 'user',
      );
      state.transcripts[chatId].push(childRow);
      state.activeTurns[chatId] = turnId;
      state.liveTurns[chatId] = [
        {
          kind: 'turn',
          chatId,
          turnId,
          promptMessageId: prompt?.id ?? null,
          text: 'Asking a subagent.',
          reasoning: '',
          state: 'streaming',
        },
        {
          kind: 'tool',
          chatId,
          turnId,
          toolUseId: spawnToolCallId,
          toolName: 'Task',
          input: spawnInput,
          textOffset: 'Asking a subagent.'.length,
        },
      ];
      return;
    }
    state.transcripts[chatId].push(
      {
        id: 'e2e-spawn-row',
        role: 'assistant',
        timestamp: at,
        blocks: [
          { type: 'text', text: 'Asking a subagent.' },
          {
            type: 'tool_use',
            toolUseId: spawnToolCallId,
            toolName: 'Task',
            input: spawnInput,
          },
          {
            type: 'tool_result',
            toolUseId: spawnToolCallId,
            toolName: 'Task',
            output: 'Started in the background.',
            isError: false,
          },
        ],
      },
      childRow,
    );
  };

  const raiseApproval = (chatId, { toolName, toolCallId, command }) => {
    const id = chatId.toLowerCase();
    const requestedAt = new Date();
    const approval = {
      requestId: `${id}/${randomUUID()}`,
      sessionId: id,
      chatId: id,
      turnId: null,
      target: { kind: 'tool', toolName, providerId: null },
      explanation: command,
      policyRevision: 0,
      state: 'pending',
      requestedAt: requestedAt.toISOString(),
      expiresAt: new Date(requestedAt.getTime() + 10 * 60_000).toISOString(),
      subagentId: null,
      suggestedRule: null,
      presentation: {
        toolCallId,
        details: { kind: 'command', command },
        explainable: true,
      },
    };
    state.approvals.push(approval);
    const { presentation: _card, ...request } = approval;
    emit(
      'core.approval.request.events',
      { kind: 'request', request, occurredAt: approval.requestedAt },
      (each) => same(each.scope?.chatId, id),
    );
    return approval.requestId;
  };

  const endStreams = (stream, matches, error) => {
    for (const [subscriptionId, subscription] of subscriptions) {
      if (subscription.method !== stream || !matches(subscription.params))
        continue;
      subscriptions.delete(subscriptionId);
      const notification = {
        jsonrpc: '2.0',
        method: `${stream}.end`,
        params: { subscriptionId, cursor: cursor(), outcome: 'error', error },
      };
      for (const listener of listeners) listener(notification);
    }
  };

  const deleteChat = (chatId, { endStream = true, removeTabs = true } = {}) => {
    const id = chatId.toLowerCase();
    const task = state.chats.get(id)?.worktreeId;
    if (task === undefined) return;
    const gone = id === task ? chatsOf(task).map((chat) => chat.chatId) : [id];
    if (removeTabs)
      chatBatch(
        task,
        gone.map((each) => ({ type: 'tab.removed', tabId: each })),
      );
    for (const each of gone) {
      state.chats.delete(each);
      delete state.transcripts[each];
      delete state.runtime[each];
      delete state.tasks[each];
    }
    state.questions = state.questions.filter(
      (question) => !gone.includes(question.chatId),
    );
    if (id === task && endStream)
      endStreams(
        'core.chat.events',
        (params) => same(params.scope?.worktreeId, task),
        {
          kind: 'not_found',
          message: 'The task was not found.',
          retry: { kind: 'never' },
        },
      );
  };

  return {
    state,
    accountId,
    deleteChat,
    endStreams,
    addWorkspaceFile: ({ name, mediaType = 'text/csv', sizeBytes = 2048 }) => {
      state.workspaceFiles.push({
        id: randomUUID(),
        versionId: randomUUID(),
        name,
        mediaType,
        sizeBytes,
      });
    },
    raiseApproval,
    askForSecrets: (secrets) => {
      state.questions = state.questions.map((question) => ({
        ...question,
        questions: [
          {
            id: 'secrets',
            header: 'Secrets',
            question: 'The agent is asking for secrets. Update to respond.',
            options: [],
            secretRequest: {
              reason: 'Deploy the demo to staging.',
              agentName: 'Agent',
              accessMode: 'cloud',
              storage: 'encrypted',
              secrets,
            },
          },
        ],
      }));
    },
    replaceAgentTasks,
    startBackgroundAgent,
    addDeliverable: (chatId, { session, name, content }) => {
      const id = randomUUID();
      state.deliverables.push({ id, chatId, name, content });
      state.files[`deliverables/${session}/${name}`] = content;
      return id;
    },
    call,
    onNotification: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    served: servedMethods,
    streams: () => [...STREAMS],
    schemaRevisions: () => ({
      'core.chat.live.events': LIVE_EVENTS_REVISION,
      'core.approval.request.list': APPROVAL_LIST_REVISION,
      'core.chat.transcript.page': TRANSCRIPT_PAGE_REVISION,
      'core.chat.events': EVENTS_REVISION,
      'core.artifact.list': 2,
    }),
  };
}
