/**
 * The one chat a scripted paired computer serves (CAN-7934): what a desktop
 * host answers on the one-window `chats`, `composer`, `approvals` and `send`
 * channels for one chat, so `paired-chat-stream-typing` can open it in the
 * measured app's main window, read it live and send to it.
 *
 * The shapes follow what a desktop host's chat handlers return and push for a
 * Claude chat: the revisioned snapshot (`chat:get-state`), the tabs file,
 * transcript pages, active sessions, an empty queue, and per committed change
 * a `chat:state-changed` event with the provider's raw event beside it on
 * `chat:event`. A send (`chat:command` `chat.send_message`) commits the
 * user's message and plays `turn` (`stream-typing-turn.mjs`): the steps the
 * local scenario's mock model streams, each an assistant paragraph, a tool
 * call and the call's result, as three commits `stepMs` apart, then the
 * completion text and the turn's end. Pushes follow the session's
 * declarations as the host's do: state changes only for declared scopes,
 * chat events only for chats the session shows or showed recently.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  STREAM_TYPING_COMPLETION_TEXT,
  streamTypingStepText,
  streamTypingToolCall,
} from '../stream-typing-turn.mjs';

export const SCRIPTED_CHAT_CHANNELS = Object.freeze({
  loadTabs: 'chat:load-tabs',
  activeSessions: 'chat:active-sessions',
  getState: 'chat:get-state',
  stateChanged: 'chat:state-changed',
  setStateScopes: 'chat:set-state-scopes',
  getTranscriptPage: 'chat:get-transcript-page',
  event: 'chat:event',
  setInterest: 'chat:set-interest',
  queueSnapshot: 'chat:queue-get-snapshot',
  modelRegistry: 'model-registry:get',
  resolvedApprovalMode: 'approval:resolved-default',
  pendingApprovals: 'approval:pending-requests',
  command: 'chat:command',
  cancel: 'chat:cancel',
});

const MODEL = 'opus[1m]';
/** The host reader's page size (`TRANSCRIPT_PAGE_SIZE`). */
const TRANSCRIPT_PAGE_SIZE = 500;
/**
 * The transcript page request keys this chat serves: the host's, without
 * the archived scopes (`archivedContainerId`, `standaloneHistory`), since the
 * chat has no archives.
 */
const TRANSCRIPT_PAGE_REQUEST_KEYS = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'before',
  'view',
  'turnId',
  'transcriptRevision',
]);
const PROVIDER_MODEL = 'claude-opus-5-5';
/** Gaps between a step's three commits, as the local host commits them. */
const TOOL_USE_AFTER_TEXT_MS = 2;
const TOOL_RESULT_AFTER_TOOL_USE_MS = 12;
/** The turn starts streaming about this long after the send commits. */
const STREAMING_AFTER_SEND_MS = 700;

function emptyTurnState() {
  return {
    phase: 'idle',
    decisionPending: false,
    catchingUp: false,
    endedTurnIds: [],
    background: { native: [], managed: { live: 0, queued: 0 } },
  };
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * One scripted chat. `scope` names it as the host knows it (no paired-computer
 * qualifier: the controller adds that). `push(channel, payload, target)`
 * sends one push to every session whose declarations admit `target` and
 * returns how many went out; `onTurnChange` runs when a turn starts or ends.
 */
export function createScriptedChat({ scope, title, turn, push, onTurnChange }) {
  const createdAt = new Date().toISOString();
  const messages = [];
  let scopeRevision = 0;
  let transcriptRevision = 0;
  let committedMessageCount = 0;
  let runtime = {
    status: 'idle',
    queuedMessageIds: [],
    turn: emptyTurnState(),
  };
  let activeTurn = null;
  let sessionId = null;
  let timer = null;
  const stats = {
    snapshotsServed: 0,
    pagesServed: 0,
    sends: 0,
    refusedSends: 0,
    cancels: 0,
    turnsStarted: 0,
    turnsCompleted: 0,
    turnsCancelled: 0,
    /** Whether a turn runs now. */
    turnActive: false,
    stepsCommitted: 0,
    stateChangesPushed: 0,
    chatEventsPushed: 0,
  };

  const inScope = (request) =>
    request?.projectId === scope.projectId &&
    request?.worktreeId === scope.worktreeId;

  function transcriptDescriptor() {
    const last = messages.at(-1);
    const lastAssistant = [...messages]
      .reverse()
      .find(
        (message) =>
          message.role === 'assistant' && message.blocks[0]?.type === 'text',
      );
    const committed = JSON.stringify(messages.slice(0, committedMessageCount));
    return {
      format: 'complete-message-jsonl-v1',
      committedMessageCount,
      committedByteLength: committedMessageCount === 0 ? 0 : committed.length,
      committedDigest: digest(committed),
      transcriptRevision,
      hasActiveSidecar: activeTurn !== null,
      ...(messages.length > 0
        ? {
            firstMessageAt: messages[0].timestamp,
            lastMessageAt: last.timestamp,
            lastMessageId: last.id,
            lastMessageRole: last.role === 'user' ? 'user' : 'assistant',
          }
        : {}),
      userMessageCount: messages.filter((message) => message.role === 'user')
        .length,
      ...(lastAssistant
        ? { lastAssistantPreview: lastAssistant.blocks[0].text.trim() }
        : {}),
      messageCount: messages.length,
    };
  }

  function transcriptWindow() {
    const ordinals = Object.fromEntries(
      messages.map((message, index) => [message.id, index]),
    );
    const turns =
      messages.length === 0
        ? []
        : [
            {
              id: messages[0].id,
              start: 0,
              end: messages.length,
              complete: activeTurn === null,
              summary: {
                messages: messages.filter(
                  (message) =>
                    message.role === 'assistant' &&
                    message.blocks[0]?.type === 'text',
                ).length,
                scriptOutput: messages.filter(
                  (message) => message.blocks[0]?.type === 'tool_use',
                ).length,
              },
              outcomes: { blocked: 0, failed: 0, interrupted: 0 },
              deniedToolUseIds: [],
              finalMessageIds: [],
              files: [],
            },
          ];
    return {
      view: 'turns',
      turns,
      totalMessages: messages.length,
      messageOrdinals: ordinals,
      transcriptRevision,
    };
  }

  /**
   * One transcript page, as the host's reader pages: the
   * `TRANSCRIPT_PAGE_SIZE` messages before `before` (the newest when absent),
   * in the turn view with its turn summary and ordinals when asked. The
   * host's request checks apply, a stale `transcriptRevision` included;
   * paging into a turn's interior gap (`turnId`) is not served, since a
   * scripted turn has none.
   */
  function transcriptPage(request) {
    const unknown = Object.keys(request).filter(
      (key) => !TRANSCRIPT_PAGE_REQUEST_KEYS.has(key),
    );
    if (unknown.length > 0)
      throw new Error(
        `Unsupported transcript page options: ${unknown.join(', ')}`,
      );
    if (request.view !== undefined && request.view !== 'turns')
      throw new Error('Invalid transcript view.');
    if (request.turnId !== undefined)
      throw new Error('This computer does not page inside a turn.');
    // A page asked for at an older revision is refused, as the host refuses it.
    if (
      request.transcriptRevision !== undefined &&
      request.transcriptRevision !== transcriptRevision
    )
      throw new Error('Stale transcript stream cursor');
    const end = request.before ?? messages.length;
    if (!Number.isSafeInteger(end) || end < 0 || end > messages.length)
      throw new Error('Invalid transcript page cursor');
    const start = Math.max(0, end - TRANSCRIPT_PAGE_SIZE);
    const page = messages.slice(start, end);
    const cursor = start > 0 ? { before: start } : {};
    if (request.view !== 'turns')
      return {
        messages: page,
        totalMessages: messages.length,
        transcriptRevision,
        ...cursor,
      };
    const window = transcriptWindow();
    return {
      messages: page,
      view: 'turns',
      turns: window.turns,
      messageOrdinals: Object.fromEntries(
        page.map((message, index) => [message.id, start + index]),
      ),
      totalMessages: messages.length,
      transcriptRevision,
      ...cursor,
    };
  }

  function tab() {
    return {
      id: scope.chatId,
      title,
      createdAt,
      providerType: 'claude',
      model: MODEL,
      messages: [...messages],
      transcript: transcriptDescriptor(),
      transcriptWindow: transcriptWindow(),
      transcriptLoaded: true,
    };
  }

  function tabsFile() {
    return {
      version: 1,
      revision: scopeRevision,
      activeTabId: scope.chatId,
      tabs: [tab()],
    };
  }

  function snapshot() {
    return {
      schemaVersion: 1,
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      revision: scopeRevision,
      tabsFile: tabsFile(),
      archives: [],
      runtimeByChatId: { [scope.chatId]: runtime },
      queue: [],
    };
  }

  /** Commits `changes` (with the transcript's descriptor) and pushes them. */
  function commit(changes, rawEvent) {
    const baseRevision = scopeRevision;
    scopeRevision += 1;
    const event = {
      schemaVersion: 1,
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      baseRevision,
      revision: scopeRevision,
      changes: [
        ...changes,
        {
          type: 'transcript.updated',
          chatId: scope.chatId,
          transcript: transcriptDescriptor(),
          reset: false,
        },
      ],
    };
    stats.stateChangesPushed += push(
      SCRIPTED_CHAT_CHANNELS.stateChanged,
      event,
      scope,
    );
    if (rawEvent) {
      stats.chatEventsPushed += push(
        SCRIPTED_CHAT_CHANNELS.event,
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          data: rawEvent,
        },
        scope,
      );
    }
  }

  function patchRuntime(next) {
    runtime = { ...next, lastActivityAt: Date.now() };
    return { type: 'runtime.patched', chatId: scope.chatId, runtime };
  }

  function streamingRuntime() {
    return patchRuntime({
      status: 'streaming',
      queuedMessageIds: [],
      queuedMessages: [],
      activeTurn: {
        userMessageId: activeTurn.userMessageId,
        startedAt: activeTurn.startedAt,
        sessionId,
      },
      steeringCapabilities: {
        provider: 'claude',
        generation: activeTurn.generation,
        steer: true,
        withdraw: true,
        interrupt: true,
      },
      turn: {
        ...emptyTurnState(),
        phase: 'foreground',
        current: {
          id: activeTurn.id,
          origin: 'user',
          userMessageId: activeTurn.userMessageId,
          inputIds: [activeTurn.userMessageId],
          startedAtMs: activeTurn.startedAt,
          pauses: [],
        },
      },
    });
  }

  function upsert(message) {
    const index = messages.findIndex((existing) => existing.id === message.id);
    if (index < 0) messages.push(message);
    else messages[index] = message;
    transcriptRevision += 1;
    return { type: 'message.upserted', chatId: scope.chatId, message };
  }

  function rawAssistant(messageId, uuid, content) {
    return {
      type: 'assistant',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: PROVIDER_MODEL,
        content,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1200,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 0,
          output_tokens: 1,
        },
        context_management: null,
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid,
      timestamp: new Date().toISOString(),
      canopy_turn_user_message_id: activeTurn.userMessageId,
    };
  }

  function commitStep(index) {
    const messageId = `msg_scripted_${activeTurn.id}_${index}`;
    const text = streamTypingStepText(index);
    const textUuid = randomUUID();
    commit(
      [
        upsert({
          id: messageId,
          role: 'assistant',
          blocks: [{ type: 'text', text }],
          timestamp: Date.now(),
          claudeUuid: textUuid,
        }),
        streamingRuntime(),
      ],
      rawAssistant(messageId, textUuid, [{ type: 'text', text }]),
    );
    const call = streamTypingToolCall(index);
    timer = setTimeout(() => {
      const toolUuid = randomUUID();
      commit(
        [
          upsert({
            id: `${messageId}:2`,
            role: 'assistant',
            blocks: [
              {
                type: 'tool_use',
                toolUseId: call.id,
                toolName: call.name,
                input: JSON.stringify(call.input),
              },
            ],
            timestamp: Date.now(),
            claudeUuid: toolUuid,
          }),
          streamingRuntime(),
        ],
        {
          ...rawAssistant(messageId, toolUuid, [
            {
              type: 'tool_use',
              id: call.id,
              name: call.name,
              input: call.input,
            },
          ]),
          wire_tool_inputs: { [call.id]: call.input },
        },
      );
      timer = setTimeout(() => {
        const output = `No persisted output found for script "project:${call.input.scriptId}" in this worktree.`;
        const resultUuid = randomUUID();
        commit(
          [
            upsert({
              id: `tool:${call.id}`,
              role: 'system',
              blocks: [
                {
                  type: 'tool_result',
                  toolUseId: call.id,
                  toolName: '',
                  output,
                  isError: true,
                },
              ],
              timestamp: Date.now(),
              claudeUuid: resultUuid,
            }),
            streamingRuntime(),
          ],
          {
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  content: output,
                  is_error: true,
                  tool_use_id: call.id,
                },
              ],
            },
            parent_tool_use_id: null,
            session_id: sessionId,
            uuid: resultUuid,
            timestamp: new Date().toISOString(),
            tool_use_result: `Error: ${output}`,
            canopy_turn_user_message_id: activeTurn.userMessageId,
          },
        );
        stats.stepsCommitted += 1;
        timer = setTimeout(
          () =>
            index + 1 < turn.steps
              ? commitStep(index + 1)
              : finishTurn('completed'),
          Math.max(
            0,
            turn.stepMs -
              TOOL_USE_AFTER_TEXT_MS -
              TOOL_RESULT_AFTER_TOOL_USE_MS,
          ),
        );
      }, TOOL_RESULT_AFTER_TOOL_USE_MS);
    }, TOOL_USE_AFTER_TEXT_MS);
  }

  function finishTurn(outcome) {
    const ended = activeTurn;
    const endedAt = Date.now();
    const changes = [];
    if (outcome === 'completed') {
      const messageId = `msg_scripted_${ended.id}_final`;
      const uuid = randomUUID();
      commit(
        [
          upsert({
            id: messageId,
            role: 'assistant',
            blocks: [{ type: 'text', text: STREAM_TYPING_COMPLETION_TEXT }],
            timestamp: endedAt,
            claudeUuid: uuid,
          }),
          streamingRuntime(),
        ],
        rawAssistant(messageId, uuid, [
          { type: 'text', text: STREAM_TYPING_COMPLETION_TEXT },
        ]),
      );
    }
    activeTurn = null;
    committedMessageCount = messages.length;
    const lastEnded = {
      id: ended.id,
      origin: 'user',
      userMessageId: ended.userMessageId,
      inputIds: [ended.userMessageId],
      startedAtMs: ended.startedAt,
      pauses: [],
      endedAtMs: endedAt,
      outcome,
      durationMs: endedAt - ended.startedAt,
      terminalReason: outcome,
    };
    changes.push(
      patchRuntime({
        status: outcome === 'completed' ? 'completed' : 'idle',
        queuedMessageIds: [],
        queuedMessages: [],
        turn: { ...emptyTurnState(), lastEnded, endedTurnIds: [ended.id] },
      }),
      upsert({
        id: `${ended.id}:timer`,
        role: 'system',
        timestamp: ended.startedAt,
        blocks: [
          {
            type: 'turn_timer',
            turnId: ended.id,
            startedAt: ended.startedAt,
            completedAt: endedAt,
            userMessageId: ended.userMessageId,
            accumulatedPausedDurationMs: 0,
            pauseOwnerIds: [],
            outcome,
          },
        ],
      }),
      {
        type: 'tab.metadata_patched',
        tabId: scope.chatId,
        patch: {
          turnEnds: { [ended.userMessageId]: { outcome, endedAt } },
        },
      },
    );
    commit(changes, {
      type: 'result',
      subtype: outcome === 'completed' ? 'success' : 'error_during_execution',
      is_error: outcome !== 'completed',
      duration_ms: endedAt - ended.startedAt,
      num_turns: turn.steps + 1,
      session_id: sessionId,
      uuid: randomUUID(),
    });
    stats.turnActive = false;
    if (outcome === 'completed') stats.turnsCompleted += 1;
    else stats.turnsCancelled += 1;
    onTurnChange();
  }

  function startTurn(command) {
    const startedAt = Date.now();
    sessionId ??= randomUUID();
    activeTurn = {
      id: randomUUID(),
      userMessageId: command.userMessageId,
      startedAt,
      generation: randomUUID(),
    };
    stats.turnsStarted += 1;
    stats.turnActive = true;
    onTurnChange();
    commit([
      upsert({
        id: command.userMessageId,
        role: 'user',
        userMessageSource: 'human',
        timestamp: startedAt,
        blocks: [{ type: 'text', text: command.text }],
        inputMode: 'typed',
      }),
      upsert({
        id: `${activeTurn.id}:timer`,
        role: 'system',
        timestamp: startedAt,
        blocks: [
          {
            type: 'turn_timer',
            turnId: activeTurn.id,
            startedAt,
            completedAt: null,
            userMessageId: command.userMessageId,
          },
        ],
      }),
      patchRuntime({
        status: 'starting',
        queuedMessageIds: [],
        queuedMessages: [],
        activeTurn: { userMessageId: command.userMessageId, startedAt },
        turn: emptyTurnState(),
      }),
    ]);
    timer = setTimeout(() => {
      commit([streamingRuntime()], {
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: PROVIDER_MODEL,
        uuid: randomUUID(),
      });
      timer = setTimeout(() => commitStep(0), turn.stepMs);
    }, STREAMING_AFTER_SEND_MS);
  }

  function send(envelope) {
    const command = envelope?.command;
    if (
      envelope?.schemaVersion !== 1 ||
      !inScope(envelope) ||
      command?.type !== 'chat.send_message' ||
      command.chatId !== scope.chatId
    ) {
      stats.refusedSends += 1;
      throw new Error(
        'This computer serves sends to its one scripted chat only.',
      );
    }
    if (!turn || activeTurn !== null) {
      stats.refusedSends += 1;
      return {
        commandId: envelope.commandId,
        revision: scopeRevision,
        outcome: 'rejected',
        reason: turn ? 'turn_active' : 'no_scripted_turn',
      };
    }
    stats.sends += 1;
    startTurn(command);
    return {
      commandId: envelope.commandId,
      revision: scopeRevision,
      outcome: 'applied',
      messageId: command.userMessageId,
    };
  }

  function cancel(request) {
    stats.cancels += 1;
    if (
      !inScope(request) ||
      request.chatId !== scope.chatId ||
      activeTurn === null ||
      request.expectedUserMessageId !== activeTurn.userMessageId
    )
      return { outcome: 'turn_not_active' };
    clearTimeout(timer);
    finishTurn('cancelled');
    return { outcome: 'stop_requested' };
  }

  function activeSessions(request) {
    if (!inScope(request) || sessionId === null)
      return { activeChatIds: [], sessions: [] };
    return {
      activeChatIds: [scope.chatId],
      sessions: [
        {
          chatId: scope.chatId,
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          providerType: 'claude',
          executionHarness: 'claude',
          model: MODEL,
          turnActive: activeTurn !== null,
          createdAt: Date.parse(createdAt),
          lastActivityAt: runtime.lastActivityAt ?? Date.parse(createdAt),
          ...(activeTurn ? { turnStartedAt: activeTurn.startedAt } : {}),
          turnCount: stats.turnsStarted,
          pendingMessageCount: 0,
        },
      ],
    };
  }

  /**
   * Answers one invoke on a chat channel, or returns `undefined` for a
   * channel this chat does not serve.
   */
  function invoke(channel, args) {
    const [request] = Array.isArray(args) ? args : [];
    switch (channel) {
      case SCRIPTED_CHAT_CHANNELS.getState:
        if (!inScope(request)) throw new Error('Unknown worktree.');
        stats.snapshotsServed += 1;
        return { value: snapshot() };
      case SCRIPTED_CHAT_CHANNELS.loadTabs:
        if (!inScope(request)) throw new Error('Unknown worktree.');
        return { value: tabsFile() };
      case SCRIPTED_CHAT_CHANNELS.getTranscriptPage:
        if (!inScope(request) || request.chatId !== scope.chatId)
          throw new Error('Unknown chat.');
        stats.pagesServed += 1;
        return { value: transcriptPage(request) };
      case SCRIPTED_CHAT_CHANNELS.activeSessions:
        return { value: activeSessions(request) };
      case SCRIPTED_CHAT_CHANNELS.queueSnapshot:
        return { value: [] };
      case SCRIPTED_CHAT_CHANNELS.modelRegistry:
        return {
          value: {
            claude: [
              { id: MODEL, label: 'Opus', description: 'Scripted computer' },
            ],
            codex: [],
            ollama: [],
            aliases: {},
          },
        };
      case SCRIPTED_CHAT_CHANNELS.resolvedApprovalMode:
        return { value: 'ask' };
      case SCRIPTED_CHAT_CHANNELS.pendingApprovals:
        return { value: [] };
      case SCRIPTED_CHAT_CHANNELS.command:
        return { value: send(request) };
      case SCRIPTED_CHAT_CHANNELS.cancel:
        return { value: cancel(request) };
      default:
        return undefined;
    }
  }

  return {
    invoke,
    stats,
    turnActive: () => activeTurn !== null,
    stop: () => clearTimeout(timer),
  };
}
