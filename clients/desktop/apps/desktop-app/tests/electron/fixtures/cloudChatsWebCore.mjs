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

export async function startCloudChatsWebCore({
  cost,
  extraTasks = 0,
  latencyMs = {},
} = {}) {
  const world = await createCloudChatsWorld({
    accountId: CLOUD_ACCOUNT.id,
    extraTasks,
  });
  const calls = [];
  const costMethods =
    cost === undefined
      ? []
      : [
          'core.runtime.manifest.get',
          'core.cost.scope.get',
          'core.cost.chat.get',
        ];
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
  const connections = new Map();
  const subscriptionOwners = new Map();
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
      capabilities: request.headers['x-agent-conversation-capabilities'],
      body: JSON.stringify(message),
      startedAt: Date.now(),
      endedAt: null,
    };
    calls.push(call);
    const delay = latencyMs[message.method] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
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
    world,
    calls,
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
