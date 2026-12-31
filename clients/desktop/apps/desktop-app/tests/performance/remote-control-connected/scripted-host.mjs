import { generateDeviceKeyPair } from 'canopy-transport/device-key';
import { RelayClient } from 'canopy-transport/relay-client';
import {
  HelloParamsSchema,
  InvokeRequestParamsSchema,
  PairRequestParamsSchema,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_TRANSPORT_RESUME_VERSION,
  DESKTOP_ONE_WINDOW_MODE,
} from 'canopy-transport/remote-protocol';
import { ONE_WINDOW_CAPABILITIES } from 'canopy-transport/one-window-channels';
import { RpcPeer } from 'canopy-transport/rpc-peer';
import { RemoteSessionManager } from 'canopy-transport/session-manager';
import {
  PEER_LINE_PREFIX,
  SESSION_SNAPSHOT_CHANNEL,
  SESSION_SNAPSHOT_STALE_CHANNEL,
} from './peer-protocol.mjs';
import {
  createScriptedChat,
  SCRIPTED_CHAT_CHANNELS,
} from './scripted-chat.mjs';

const config = JSON.parse(process.env.CANOPY_PERF_REMOTE_CONTROL_PEER ?? '{}');
const { mockBaseUrl, apiKey, name, tasks, statusIntervalMs, chatTurn } = config;
if (
  typeof mockBaseUrl !== 'string' ||
  typeof apiKey !== 'string' ||
  typeof name !== 'string' ||
  !Number.isInteger(tasks) ||
  !Number.isInteger(statusIntervalMs) ||
  (chatTurn !== undefined &&
    chatTurn !== null &&
    (!Number.isInteger(chatTurn.steps) ||
      chatTurn.steps <= 0 ||
      !Number.isInteger(chatTurn.stepMs) ||
      chatTurn.stepMs <= 0))
) {
  throw new Error('CANOPY_PERF_REMOTE_CONTROL_PEER is missing or invalid.');
}

const APP_VERSION = '0.0.0-perf-peer';
const PLATFORM = 'linux';
const PROJECTS = 4;

function emit(message) {
  process.stdout.write(`${PEER_LINE_PREFIX}${JSON.stringify(message)}\n`);
}

const identity = generateDeviceKeyPair();
let pairedControllerKey = null;
const controlPeers = new Set();
let statusTimer = null;
let flips = 0;

const stats = {
  relayConnects: 0,
  relayStatusChanges: [],
  pairRequests: 0,
  controlSessions: 0,
  hellos: 0,
  snapshotsServed: 0,
  lastSnapshotJsonBytes: null,
  pushesSent: 0,
  pushesRefused: 0,
  refusedRequests: [],
  sessionStates: [],
  sessionsClosed: [],
};

const createdAt = new Date().toISOString();
const workspaces = Array.from({ length: PROJECTS }, (_, index) => ({
  localId: `perf-rc-project-${index + 1}`,
  name: `Perf project ${index + 1}`,
  type: 'single-repo',
  order: index,
}));
const taskStates = Array.from({ length: tasks }, (_, index) => ({
  running: false,
  lastActivityAt: createdAt,
  insertions: (index * 7) % 120,
  deletions: (index * 3) % 40,
  index,
}));

function sessionSnapshot({ includeChatSummaries = false } = {}) {
  const running = (task) =>
    task.index === 0 && chatTurn ? chat.turnActive() : task.running;
  const worktrees = taskStates.map((task) => ({
    localId: `perf-rc-task-${task.index + 1}`,
    workspaceLocalId: workspaces[task.index % PROJECTS].localId,
    branch: `perf/task-${task.index + 1}`,
    label: `Task ${task.index + 1}`,
    order: Math.floor(task.index / PROJECTS),
    status: running(task) ? 'running' : 'idle',
    busy: running(task),
    isStreaming: running(task),
    createdAt,
    lastActivityAt: task.lastActivityAt,
    diffStats: { insertions: task.insertions, deletions: task.deletions },
  }));
  const chatSummaries = !includeChatSummaries
    ? []
    : taskStates.map((task) => ({
        localId: `perf-rc-chat-${task.index + 1}`,
        chatId: `perf-rc-chat-${task.index + 1}`,
        scope: 'worktree',
        workspaceLocalId: workspaces[task.index % PROJECTS].localId,
        worktreeLocalId: `perf-rc-task-${task.index + 1}`,
        title: `Task ${task.index + 1} chat`,
        createdAt,
        lastMessageAt: task.lastActivityAt,
        lastMessageRole: 'assistant',
        turnActive: running(task),
      }));
  return {
    workspaces,
    worktrees,
    chatProjects: [],
    standaloneChats: [],
    scriptDescriptors: [],
    scriptRuns: [],
    hookDescriptors: [],
    hookRuns: [],
    plans: [],
    pipelines: [],
    pipelineRuns: [],
    chatMessages: [],
    chatSummaries,
    terminalSessions: [],
    terminalBuffers: {},
    changedFiles: {},
    diffSnapshots: {},
    prStatuses: {},
    fileRoots: [],
    fileTree: {},
    filePreviews: {},
    refreshing: false,
    connectionStatus: 'active',
  };
}

function flipStatus() {
  const task = taskStates[flips % taskStates.length];
  flips += 1;
  task.running = !task.running;
  task.lastActivityAt = new Date().toISOString();
  sendStalePush();
}

function sendStalePush() {
  for (const rpc of controlPeers) {
    if (!rpc.greeted) continue;
    const sent = rpc.peer.notify(REMOTE_EVENTS.push, {
      channel: SESSION_SNAPSHOT_STALE_CHANNEL,
      args: [],
    });
    if (sent) stats.pushesSent += 1;
    else stats.pushesRefused += 1;
  }
}

const CHAT_SCOPE = Object.freeze({
  projectId: workspaces[0].localId,
  worktreeId: 'perf-rc-task-1',
  chatId: 'perf-rc-chat-1',
});

function isInterestDroppable(payload) {
  const data = payload?.data;
  const event = data?.event;
  return (
    (data?.type === 'codex' && event?.type === 'item.updated') ||
    (data?.type === 'stream_event' &&
      event?.type === 'content_block_delta' &&
      (event.delta?.type === 'text_delta' ||
        event.delta?.type === 'thinking_delta'))
  );
}

function admits(entry, channel, payload, target) {
  if (channel === SCRIPTED_CHAT_CHANNELS.stateChanged) {
    const scopes = entry.stateScopes;
    return (
      scopes === null ||
      scopes.kind === 'all' ||
      scopes.scopes.some(
        (scope) =>
          scope.projectId === target.projectId &&
          scope.worktreeId === target.worktreeId,
      )
    );
  }
  const interest = entry.interest;
  return (
    interest === null ||
    !isInterestDroppable(payload) ||
    [...interest.focused, ...interest.warm].some(
      (chat) =>
        chat.projectId === target.projectId &&
        chat.worktreeId === target.worktreeId &&
        chat.chatId === target.chatId,
    )
  );
}

function pushChat(channel, payload, target) {
  let sent = 0;
  for (const entry of controlPeers) {
    if (!entry.greeted || !admits(entry, channel, payload, target)) continue;
    if (entry.peer.notify(REMOTE_EVENTS.push, { channel, args: [payload] }))
      sent += 1;
    else stats.pushesRefused += 1;
  }
  return sent;
}

const chat = createScriptedChat({
  scope: CHAT_SCOPE,
  title: 'Task 1 chat',
  turn: chatTurn ?? null,
  push: pushChat,
  onTurnChange: () => {
    taskStates[0].lastActivityAt = new Date().toISOString();
    sendStalePush();
  },
});

function syncStatusTimer() {
  const serving = Array.from(controlPeers).some((entry) => entry.greeted);
  if (serving && statusTimer === null) {
    statusTimer = setInterval(flipStatus, statusIntervalMs);
  } else if (!serving && statusTimer !== null) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
}

function helloResult() {
  return {
    name,
    platform: PLATFORM,
    appVersion: APP_VERSION,
    version: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: APP_VERSION,
    },
    features: {
      controllerProfiles: true,
      pairingProof: true,
      hostedDelegation: true,
      pairRevoke: true,
      oneWindow: { capabilities: [...ONE_WINDOW_CAPABILITIES] },
    },
  };
}

function handlePairing(session) {
  let requested = false;
  return new RpcPeer(session, {
    onEvent: () => undefined,
    onRequest: async (method, params) => {
      if (method === REMOTE_METHODS.hello) {
        HelloParamsSchema.parse(params);
        const hello = helloResult();
        delete hello.features.oneWindow;
        return hello;
      }
      if (method !== REMOTE_METHODS.pairRequest || requested) {
        throw new Error(`Unexpected pairing method ${method}.`);
      }
      requested = true;
      const request = PairRequestParamsSchema.parse(params);
      stats.pairRequests += 1;
      pairedControllerKey = session.handshake.peerPublicKey;
      emit({
        type: 'paired',
        controllerDeviceId: session.peerDeviceId,
        controllerName: request.name,
      });
      return { approved: true, name, platform: PLATFORM };
    },
  });
}

function handleControl(session) {
  stats.controlSessions += 1;
  const entry = {
    peer: null,
    greeted: false,
    stateScopes: null,
    interest: null,
  };
  session.onStateChange((state) => {
    stats.sessionStates.push({ atMs: Date.now(), state });
    emit({ type: 'session-state', state });
  });
  entry.peer = new RpcPeer(session, {
    onEvent: () => undefined,
    onRequest: async (method, params) => {
      if (method === REMOTE_METHODS.hello) {
        stats.hellos += 1;
        const hello = HelloParamsSchema.parse(params);
        if (
          hello.controller?.kind !== 'desktop' ||
          hello.controller.mode !== DESKTOP_ONE_WINDOW_MODE
        ) {
          session.setResumeNegotiated(false);
          throw new Error('This computer serves one-window controllers only.');
        }
        const resume =
          (hello.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION;
        session.setResumeNegotiated(resume);
        entry.greeted = true;
        syncStatusTimer();
        emit({ type: 'connected', controllerDeviceId: session.peerDeviceId });
        return resume
          ? {
              ...helloResult(),
              transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION },
            }
          : helloResult();
      }
      if (method === REMOTE_METHODS.invoke && entry.greeted) {
        const invoke = InvokeRequestParamsSchema.parse(params);
        if (invoke.channel === SESSION_SNAPSHOT_CHANNEL) {
          const [request] = Array.isArray(invoke.args) ? invoke.args : [];
          const snapshot = sessionSnapshot(request ?? {});
          stats.snapshotsServed += 1;
          if (stats.snapshotsServed === 1)
            stats.lastSnapshotJsonBytes = Buffer.byteLength(
              JSON.stringify(snapshot),
            );
          return snapshot;
        }
        const [request] = Array.isArray(invoke.args) ? invoke.args : [];
        if (invoke.channel === SCRIPTED_CHAT_CHANNELS.setStateScopes) {
          entry.stateScopes = request;
          return undefined;
        }
        if (invoke.channel === SCRIPTED_CHAT_CHANNELS.setInterest) {
          entry.interest = request;
          return undefined;
        }
        const answered = chat.invoke(invoke.channel, invoke.args);
        if (answered !== undefined) return answered.value;
        stats.refusedRequests.push(`${method}:${invoke.channel}`);
        throw new Error(`This computer does not serve ${invoke.channel}.`);
      }
      stats.refusedRequests.push(method);
      throw new Error(`Unknown remote method ${method}.`);
    },
  });
  controlPeers.add(entry);
  entry.peer.onClose((reason) => {
    controlPeers.delete(entry);
    stats.sessionsClosed.push({ atMs: Date.now(), reason });
    emit({ type: 'session-closed', reason });
    syncStatusTimer();
  });
}

const relay = new RelayClient({
  fetchToken: async () => {
    const response = await fetch(`${mockBaseUrl}/api/v1/device-relay/token`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: identity.deviceId }),
    });
    if (!response.ok)
      throw new Error(`Relay token request failed: ${response.status}`);
    return response.json();
  },
  deviceInfo: () => ({
    deviceId: identity.deviceId,
    name,
    platform: PLATFORM,
    appVersion: APP_VERSION,
    publicKey: identity.publicKey,
    acceptsRemoteControl: true,
  }),
  onStatusChange: (status) => {
    stats.relayStatusChanges.push({ atMs: Date.now(), status });
    if (status !== 'connected') return;
    stats.relayConnects += 1;
    if (stats.relayConnects === 1)
      emit({ type: 'ready', deviceId: identity.deviceId });
  },
});

const manager = new RemoteSessionManager({
  transport: relay,
  identity: () => identity,
  authorize: (request) => {
    const grant = {
      kind: 'desktop',
      kindAuthenticated: false,
      rootDeviceId: null,
      expiresAt: null,
    };
    if (request.delegation) return null;
    if (request.purpose === 'pair') return grant;
    return pairedControllerKey !== null &&
      request.initiatorKey === pairedControllerKey
      ? grant
      : null;
  },
  onIncomingSession: (session) => {
    if (session.purpose === 'pair') handlePairing(session);
    else handleControl(session);
  },
});

relay.start();

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (statusTimer !== null) clearInterval(statusTimer);
  chat.stop();
  for (const entry of controlPeers) entry.peer.close('closed');
  manager.dispose();
  relay.stop();
  emit({ type: 'stopped', stats: { ...stats, chat: { ...chat.stats } } });
  setTimeout(() => process.exit(0), 50);
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  for (;;) {
    const newline = pending.indexOf('\n');
    if (newline < 0) break;
    const line = pending.slice(0, newline).trim();
    pending = pending.slice(newline + 1);
    if (!line) continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      continue;
    }
    if (command.type === 'stats')
      emit({
        type: 'stats',
        id: command.id,
        stats: { ...stats, chat: { ...chat.stats } },
      });
    else if (command.type === 'stop') stop();
  }
});
process.stdin.on('end', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
