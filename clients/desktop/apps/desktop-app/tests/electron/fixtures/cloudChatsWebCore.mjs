import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  CLOUD_ACCOUNT,
  handleCloudRequest,
} from '../mock-server/routes/cloud.mjs';
import {
  createCloudChatsWorld,
  WEB_CORE_AUTHORITY_ID,
} from './cloudChatsWorld.js';

const CONNECTIONS = '/api/cloud/core/connections';
const INITIALIZE = 'core.runtime.initialize';

/**
 * As `CANOPY_JSON_RPC_ERROR_CODES` in @canopy/protocol's wire.ts. The client
 * refuses an error frame whose code is not its kind's, and closes the
 * connection, so a refusal must carry its kind's code.
 */
const ERROR_CODES = {
  invalid_argument: -32602,
  unauthenticated: -32001,
  permission_denied: -32002,
  not_found: -32003,
  already_exists: -32004,
  conflict: -32005,
  failed_precondition: -32006,
  capability_unavailable: -32007,
  cancelled: -32008,
  deadline_exceeded: -32009,
  unavailable: -32010,
  resource_exhausted: -32011,
  internal: -32603,
};

/**
 * Per-test Cloud for desktop cloud chats (CAN-6280): the seeded world of
 * `cloudChatsWorld.js` served over the web core's real POST + SSE binding,
 * and the suite's Cloud routes for everything else. Launch the app with
 * `CANOPY_E2E_CLOUD_BASE_URL: cloud.baseUrl` and the cloud chats flag on,
 * then connect the mock account; the sidebar then lists the seeded project.
 *
 * Each connection gets its own push stream. A stream item goes to the
 * connection that opened its subscription, numbered so a reopened stream
 * resumes after the last event id it received.
 */
/**
 * @param {object} [options]
 * @param {{ scopeView: object, chatView?: object }} [options.cost] Serve
 *   `core.runtime.manifest.get` and a cloud task's `core.cost.scope.get` and
 *   `core.cost.chat.get` with these views, for CAN-6180's captures. The scope
 *   echoes each request's. Off by default: the fake then serves no cost, as a
 *   web core before CAN-6180, and the desktop offers no Cost.
 */
export async function startCloudChatsWebCore({
  cost,
  extraTasks = 0,
  latencyMs = {},
} = {}) {
  const world = await createCloudChatsWorld({
    accountId: CLOUD_ACCOUNT.id,
    extraTasks,
  });
  /**
   * Each answered call's method, task and timing, for a perf scenario
   * (CAN-6838). `latencyMs` delays a method's answer, as a loaded web core
   * does, so calls that compete for it show.
   */
  const calls = [];
  const costMethods =
    cost === undefined
      ? []
      : [
          'core.runtime.manifest.get',
          'core.cost.scope.get',
          'core.cost.chat.get',
        ];
  /** The cost option's answer for `method`, or undefined to ask the world. */
  const costAnswer = (method, params) => {
    if (cost === undefined) return undefined;
    if (method === 'core.runtime.manifest.get')
      return {
        result: {
          runtime: initialize().runtime,
          operations: ['core.cost.scope.get', 'core.cost.chat.get'].map(
            (name) => ({
              name,
              kind: 'query',
              version: 1,
              placement: 'core-only',
              requiredGrants: ['core.cost.read'],
              available: true,
            }),
          ),
          generatedAt: new Date().toISOString(),
        },
      };
    if (method === 'core.cost.scope.get')
      return { result: { ...cost.scopeView, scope: params?.scope } };
    if (method === 'core.cost.chat.get' && cost.chatView !== undefined)
      return { result: cost.chatView };
    return undefined;
  };
  /**
   * @type {Map<string, { events: { id: number, data: string }[], streams: Set<import('node:http').ServerResponse> }>}
   */
  const connections = new Map();
  /** Which connection opened each subscription. */
  const subscriptionOwners = new Map();
  /** POSTs the gateway answers 503 before the web core sees them, by method. */
  const gatewayFailures = new Map();

  const push = (connectionId, message) => {
    const connection = connections.get(connectionId);
    if (connection === undefined) return;
    const event = {
      id: connection.events.length + 1,
      data: JSON.stringify(message),
    };
    connection.events.push(event);
    for (const stream of connection.streams) writeEvent(stream, event);
  };
  world.onNotification((notification) => {
    const owner = subscriptionOwners.get(notification.params.subscriptionId);
    if (owner !== undefined) push(owner, notification);
  });

  const send = (response, status, data) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(data));
  };
  const readBody = async (request) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  };
  const authorized = (request) =>
    /^Bearer (csk_|cwc_)/.test(request.headers.authorization ?? '');

  const initialize = () => ({
    runtime: {
      runtimeId: 'web-core-e2e',
      hostId: 'web-core-e2e',
      authorityId: WEB_CORE_AUTHORITY_ID,
      profile: 'core+worker',
      daemonEpoch: 'web-core-e2e',
      protocolVersions: [1],
      state: 'ready',
      buildVersion: 'e2e',
    },
    selectedProtocolVersion: 1,
    capabilities: {
      operations: [...world.served(), ...costMethods],
      events: [],
      streams: world.streams(),
      schemaRevisions: world.schemaRevisions(),
    },
    limits: {},
    authentication: {
      required: true,
      methods: [],
      principal: { userId: CLOUD_ACCOUNT.id },
    },
  });

  const reply = (id, answer) => {
    if (answer === undefined)
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: 'Not served.',
          data: {
            kind: 'capability_unavailable',
            message: 'Not served.',
            retry: { kind: 'never' },
          },
        },
      };
    if ('error' in answer)
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: ERROR_CODES[answer.error.kind],
          message: answer.error.message,
          data: answer.error,
        },
      };
    return { jsonrpc: '2.0', id, result: answer.result };
  };

  /** The SSE leg: replays what followed `last-event-id`, then stays open. */
  const openEvents = (request, response, connectionId) => {
    const connection = connections.get(connectionId);
    if (connection === undefined) {
      send(response, 404, { error: 'No such connection.' });
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    response.flushHeaders();
    const after = Number(request.headers['last-event-id'] ?? 0) || 0;
    for (const event of connection.events)
      if (event.id > after) writeEvent(response, event);
    connection.streams.add(response);
    request.on('close', () => connection.streams.delete(response));
  };

  const handleWebCore = async (request, response, url) => {
    if (!authorized(request)) {
      send(response, 401, { error: 'unauthorized' });
      return;
    }
    if (request.method === 'POST' && url.pathname === CONNECTIONS) {
      const connectionId = randomUUID();
      connections.set(connectionId, { events: [], streams: new Set() });
      send(response, 201, {
        connectionId,
        connectionToken: `cwc_${randomUUID()}`,
      });
      return;
    }
    const [connectionId, leg] = url.pathname
      .slice(CONNECTIONS.length + 1)
      .split('/');
    if (request.method === 'GET' && leg === 'events') {
      openEvents(request, response, connectionId);
      return;
    }
    if (request.method === 'DELETE') {
      const connection = connections.get(connectionId);
      for (const stream of connection?.streams ?? []) stream.end();
      connections.delete(connectionId);
      send(response, 200, {});
      return;
    }
    if (!connections.has(connectionId)) {
      send(response, 404, { error: 'No such connection.' });
      return;
    }
    const message = await readBody(request);
    // As staging's load balancer answers a request whose pod a deploy
    // closed mid-request: 503, no JSON-RPC body (CAN-6394).
    const failures = gatewayFailures.get(message?.method) ?? 0;
    if (failures > 0) {
      gatewayFailures.set(message.method, failures - 1);
      send(response, 503, { error: 'backend_connection_closed' });
      return;
    }
    if (message === null || message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const params = message.params ?? {};
    const call = {
      method: message.method,
      worktreeId: params.scope?.worktreeId,
      // The client capabilities the request announced (agent secret requests).
      capabilities: request.headers['x-agent-conversation-capabilities'],
      // The whole message, so a spec can check where a value travelled.
      body: JSON.stringify(message),
      startedAt: Date.now(),
      endedAt: null,
    };
    calls.push(call);
    const delay = latencyMs[message.method] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    // An extra answer may settle later, as a slow web core does.
    const answer =
      message.method === INITIALIZE
        ? { result: initialize() }
        : (costAnswer(message.method, params) ??
          (await world.call(message.method, params)));
    call.endedAt = Date.now();
    const subscriptionId = answer?.result?.subscriptionId;
    if (world.streams().includes(message.method) && subscriptionId)
      subscriptionOwners.set(subscriptionId, connectionId);
    send(response, 200, reply(message.id, answer));
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (
      url.pathname === CONNECTIONS ||
      url.pathname.startsWith(`${CONNECTIONS}/`)
    ) {
      await handleWebCore(request, response, url);
      return;
    }
    if (await handleCloudRequest(request, response, url)) return;
    send(response, 404, { error: 'Not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    /** The seeded world: its `state` records sends and answers. */
    world,
    /** Every answered call, in arrival order (CAN-6838). */
    calls,
    /** The gateway answers the next `count` POSTs of `method` 503. */
    failWithGateway: (method, count = 1) =>
      gatewayFailures.set(method, (gatewayFailures.get(method) ?? 0) + count),
    close: () =>
      new Promise((resolve) => {
        for (const connection of connections.values())
          for (const stream of connection.streams) stream.end();
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

function writeEvent(response, event) {
  response.write(`id: ${event.id}\ndata: ${event.data}\n\n`);
}
