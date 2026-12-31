import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  buildResponsesEvents,
  classifyResponsesStepError,
  handleLlmRequest,
  normalizeLlmProxyPath,
  resolveResponsesReply,
} from './routes/llm.mjs';
import {
  CAPTURE_SURFACES,
  createOutboundCapture,
} from './outbound-capture.mjs';

const RESPONSES_WS_PATHS = new Set(['/responses', '/v1/responses']);

const POST_SURFACES = new Map([
  ['/v1/messages', CAPTURE_SURFACES.anthropicMessages],
  ['/v1/messages/count_tokens', CAPTURE_SURFACES.anthropicCountTokens],
  ['/v1/responses', CAPTURE_SURFACES.openAiResponses],
  ['/v1/chat/completions', CAPTURE_SURFACES.openAiChatCompletions],
]);

const UPGRADE_NOT_FOUND =
  'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export function createCaptureServer(options = {}) {
  const { capture, sink } = createOutboundCapture(options);
  const sockets = new Set();
  const inflight = new Set();
  const pendingBySocket = new Map();
  const sleepers = new Set();
  const wss = new WebSocketServer({ noServer: true });
  let closed = false;
  let closing;

  const server = createServer((request, response) => {
    handleRequest(request, response);
  });

  server.on('connection', (socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  server.on('clientError', (error, socket) => {
    const code = errorCode(error);
    const item = pendingBySocket.get(socket);
    if (item) {
      item.abort(code);
    } else if (code.startsWith('HPE_') || code === 'ERR_HTTP_REQUEST_TIMEOUT') {
      sink.recordMalformedRequest({ code });
    }
    socket.destroy();
  });

  server.on('upgrade', (request, socket, head) => {
    handleUpgrade(request, socket, head);
  });

  function handleRequest(request, response) {
    const target = parseTarget(request.url);
    const socket = request.socket;
    const item = sink.beginHttp({
      method: request.method,
      path: target.path,
      queryKeys: target.queryKeys,
      contentEncoding: headerValue(request.headers['content-encoding']),
      surface: target.url
        ? httpSurface(request.method, target.url.pathname)
        : null,
    });

    const forward = new PassThrough();
    forward.method = request.method;
    forward.url = request.url;
    forward.headers = request.headers;
    forward.on('error', () => {});

    let open = true;
    const tracked = {
      abort(code) {
        if (!settle()) return;
        item.abort(code);
        forward.destroy(new Error(`Request body ended early (${code})`));
      },
    };
    function settle() {
      if (!open) return false;
      open = false;
      inflight.delete(tracked);
      if (pendingBySocket.get(socket) === tracked)
        pendingBySocket.delete(socket);
      return true;
    }
    inflight.add(tracked);
    pendingBySocket.set(socket, tracked);

    request.on('data', (chunk) => item.push(chunk));
    request.once('end', () => {
      if (settle()) item.end();
    });
    request.on('error', (error) => tracked.abort(errorCode(error)));
    request.once('close', () => tracked.abort('closed'));
    request.pipe(forward);

    const handling = target.url
      ? handleLlmRequest(forward, response, target.url)
      : Promise.resolve(false);
    handling
      .then(
        async (handled) => {
          forward.resume();
          if (handled) {
            item.setOutcome(true, sentStatus(response));
            return;
          }
          item.setOutcome(false, null);
          const outcome = await item.settled;
          if (
            outcome !== 'done' ||
            response.headersSent ||
            response.destroyed
          ) {
            return;
          }
          jsonResponse(response, 404, {
            error: `Unhandled mock route: ${target.path}`,
          });
          item.setOutcome(false, 404);
        },
        (error) => {
          forward.resume();
          item.noteError(errorCode(error));
          if (response.headersSent || response.destroyed) {
            item.setOutcome(false, sentStatus(response));
            response.destroy();
            return;
          }
          jsonResponse(response, 500, {
            error: 'Capture mock handler failed.',
          });
          item.setOutcome(false, 500);
        },
      )
      .catch((error) => {
        item.noteError(errorCode(error));
        response.destroy();
      });
  }

  function handleUpgrade(request, socket, head) {
    const target = parseTarget(request.url);
    const responses =
      target.url !== null && RESPONSES_WS_PATHS.has(target.url.pathname);
    const upgrade = sink.recordUpgrade({
      method: request.method,
      path: target.path,
      queryKeys: target.queryKeys,
      surface: responses ? CAPTURE_SURFACES.openAiResponses : null,
    });
    socket.on('error', () => {});
    if (closed || !responses) {
      upgrade.reject(head.length);
      if (closed) {
        socket.destroy();
        return;
      }
      socket.once('finish', () => socket.destroy());
      socket.end(UPGRADE_NOT_FOUND);
      return;
    }
    let opened = false;
    socket.once('close', () => {
      if (!opened) upgrade.reject(head.length);
    });
    wss.handleUpgrade(request, socket, head, (ws) => {
      opened = true;
      upgrade.accept();
      attachResponsesSocket(ws, upgrade.connection);
    });
  }

  function attachResponsesSocket(ws, connection) {
    let frame = 0;
    ws.on('message', (data, isBinary) => {
      frame += 1;
      const bytes = toBuffer(data);
      const item = sink.recordMessage({
        connection,
        frame,
        binary: isBinary,
        data: bytes,
        surface: CAPTURE_SURFACES.openAiResponses,
      });
      let body;
      try {
        body = JSON.parse(bytes.toString());
      } catch {
        item.setReply('ignored');
        return;
      }
      if (body?.type !== 'response.create') {
        item.setReply('ignored');
        return;
      }
      void answerResponseCreate(ws, body, item);
    });
    ws.on('error', (error) => {
      const code = errorCode(error);
      if (!code.startsWith('WS_ERR_')) return;
      frame += 1;
      sink.recordMessageError({
        connection,
        frame,
        code,
        surface: CAPTURE_SURFACES.openAiResponses,
      });
    });
  }

  async function answerResponseCreate(ws, body, item) {
    try {
      const { step, usage, model } = resolveResponsesReply(body);
      const failure = classifyResponsesStepError(step);
      if (failure) {
        const id = `resp_mock_${Date.now()}`;
        item.setReply('failed', id);
        send(ws, {
          type: 'response.failed',
          response: {
            id,
            object: 'response',
            status: 'failed',
            error: { code: failure.code, message: failure.message },
          },
        });
        return;
      }
      const events = buildResponsesEvents(step, usage, model);
      item.setReply('response', events[0]?.data?.response?.id);
      const pacedCount = events.filter((entry) => entry.paced).length;
      const totalMs =
        typeof step.streamMs === 'number' && step.streamMs > 0
          ? step.streamMs
          : 0;
      const perChunkMs =
        totalMs > 0 && pacedCount > 0 ? totalMs / pacedCount : 0;
      for (const entry of events) {
        if (closed) return;
        send(ws, entry.data);
        if (entry.paced && perChunkMs > 0) await sleep(perChunkMs);
      }
    } catch (error) {
      item.setReply('error');
      item.noteError(errorCode(error));
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1011, 'Capture mock handler failed');
      }
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      const sleeper = { resolve, timer: undefined };
      sleeper.timer = setTimeout(() => {
        sleepers.delete(sleeper);
        resolve();
      }, ms);
      sleepers.add(sleeper);
    });
  }

  async function shutdown() {
    for (const sleeper of sleepers) {
      clearTimeout(sleeper.timer);
      sleeper.resolve();
    }
    sleepers.clear();
    const stopped = new Promise((resolve) => {
      server.close(() => resolve());
    });
    for (const client of wss.clients) client.terminate();
    for (const socket of sockets) socket.destroy();
    for (const item of [...inflight]) item.abort('server-closed');
    await stopped;
    await new Promise((resolve) => {
      wss.close(() => resolve());
    });
  }

  function close() {
    if (!closing) {
      closed = true;
      closing = shutdown();
    }
    return closing;
  }

  return { server, capture, close };
}

function parseTarget(rawUrl) {
  try {
    const url = new URL(rawUrl ?? '/', 'http://127.0.0.1');
    return {
      url,
      path: url.pathname,
      queryKeys: [...new Set(url.searchParams.keys())],
    };
  } catch {
    const raw = String(rawUrl ?? '');
    const queryStart = raw.indexOf('?');
    return {
      url: null,
      path: queryStart === -1 ? raw : raw.slice(0, queryStart),
      queryKeys: [],
    };
  }
}

function httpSurface(method, pathname) {
  const route = normalizeLlmProxyPath(pathname).pathname;
  if (method === 'GET' && route === '/v1/models') {
    return CAPTURE_SURFACES.models;
  }
  if (method !== 'POST') return null;
  return POST_SURFACES.get(route) ?? null;
}

function headerValue(value) {
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : null;
}

function sentStatus(response) {
  return response.headersSent ? response.statusCode : null;
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function errorCode(error) {
  if (typeof error?.code === 'string' && error.code !== '') return error.code;
  if (typeof error?.name === 'string' && error.name !== '') return error.name;
  return 'unknown';
}
