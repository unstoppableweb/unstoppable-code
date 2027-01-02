// @ts-check
import http from 'node:http';
import net from 'node:net';
import { classifyAddress, isAllowedAddressClass } from './address-policy.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_ATTRIBUTION_CHARS = 128;
const MAX_RESOLVER_LOG = 2000;

function canonicalHost(host) {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.') && !net.isIP(h)) h = h.slice(0, -1);
  return h;
}

export function createSyntheticResolver(table) {
  const entries = new Map();
  for (const [name, seq] of Object.entries(table))
    entries.set(canonicalHost(name), [...seq]);
  const counters = new Map();
  const lookups = [];

  const record = (entry) => {
    if (lookups.length < MAX_RESOLVER_LOG) lookups.push(entry);
  };

  return {
    lookups,
    resolve(host) {
      const key = canonicalHost(String(host));
      if (net.isIP(key)) {
        record({ host: key, address: key, index: -1 });
        return { address: key, index: -1 };
      }
      const seq = entries.get(key);
      if (!seq || seq.length === 0) {
        record({ host: key, address: null, index: -1, error: 'ENOTFOUND' });
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${key}`), {
          code: 'ENOTFOUND',
        });
      }
      const n = counters.get(key) ?? 0;
      const index = Math.min(n, seq.length - 1);
      counters.set(key, n + 1);
      record({ host: key, address: seq[index], index });
      return { address: seq[index], index };
    },
  };
}

function headerSafe(s) {
  return String(s)
    .replace(/[^\x20-\x7e]/g, '_')
    .slice(0, 200);
}

function splitHeaders(rawHeaders, attributionHeader, keepConnection) {
  const forwarded = [];
  let attribution = null;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    const lower = name.toLowerCase();
    if (lower === attributionHeader) {
      if (attribution === null)
        attribution = value.slice(0, MAX_ATTRIBUTION_CHARS);
      continue;
    }
    if (lower === 'proxy-connection' || lower === 'proxy-authorization')
      continue;
    if (!keepConnection && (lower === 'connection' || lower === 'keep-alive'))
      continue;
    forwarded.push(name, value);
  }
  return { forwarded, attribution };
}

function parseAbsoluteTarget(target) {
  if (!/^http:\/\//i.test(target)) return null;
  let u;
  try {
    u = new URL(target);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const port = u.port ? Number(u.port) : 80;
  return {
    host: canonicalHost(u.hostname),
    port,
    path: `${u.pathname}${u.search}`,
  };
}

function parseAuthority(target) {
  const m = /^(\[[0-9a-fA-F:.%a-zA-Z]+\]|[^:/@\s?#]+):(\d{1,5})$/.exec(target);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  try {
    return { host: canonicalHost(new URL(`http://${m[1]}`).hostname), port };
  } catch {
    return null;
  }
}

function isSafeRoute(route) {
  return (
    !!route &&
    typeof route.host === 'string' &&
    LOOPBACK_HOSTS.has(route.host) &&
    Number.isInteger(route.port) &&
    route.port >= 1 &&
    route.port <= 65535
  );
}

export function createGatewayProxy(options) {
  const {
    name,
    resolver,
    route,
    decide,
    attributionHeader = 'x-s03-lease',
    timeoutMs = 5000,
    maxHeaderBytes = 16384,
    maxEntries = 2000,
  } = options;
  const attrName = attributionHeader.toLowerCase();

  const log = [];
  let logTruncated = false;
  let seq = 0;
  let closed = false;
  let closePromise = null;
  const sockets = new Set();

  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(timeoutMs, () => socket.destroy());
    if (closed) socket.destroy();
  };

  const record = (entry) => {
    seq += 1;
    if (log.length >= maxEntries) {
      logTruncated = true;
      return;
    }
    log.push({ seq, gateway: name, ...entry, at: Date.now() });
  };

  const evaluate = (kind, host, port, attribution, method, target) => {
    const base = { kind, host, port, attribution };
    let resolved;
    try {
      resolved = resolver.resolve(host);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String(err.code)
          : 'ERROR';
      if (code === 'ENOTFOUND') {
        record({
          ...base,
          address: null,
          addressClass: null,
          lookupIndex: -1,
          decision: 'nxdomain',
          reason: 'nxdomain',
        });
        return { ok: false, status: 502, tag: 'nxdomain', reason: 'nxdomain' };
      }
      record({
        ...base,
        address: null,
        addressClass: null,
        lookupIndex: -1,
        decision: 'error',
        reason: `resolver-error:${code}`,
      });
      return { ok: false, status: 502, tag: 'error', reason: 'resolver-error' };
    }
    const { address, index } = resolved;
    const addressClass = classifyAddress(address);

    let verdict;
    try {
      verdict = decide({
        kind,
        host,
        port,
        address,
        addressClass,
        attribution,
        method,
        target: target.slice(0, 512),
      });
    } catch {
      verdict = { allow: false, reason: 'decide-threw' };
    }
    const common = { ...base, address, addressClass, lookupIndex: index };
    if (!verdict || !verdict.allow) {
      const reason = verdict && verdict.reason ? verdict.reason : 'denied';
      record({ ...common, decision: 'deny', reason });
      return { ok: false, status: 403, tag: 'denied', reason };
    }

    let target_route = null;
    try {
      target_route = route(address, port);
    } catch {
      target_route = null;
    }
    if (!isSafeRoute(target_route)) {
      record({ ...common, decision: 'unroutable', reason: 'unroutable' });
      return {
        ok: false,
        status: 502,
        tag: 'unroutable',
        reason: 'unroutable',
      };
    }
    record({ ...common, decision: 'allow', reason: verdict.reason });
    return { ok: true, route: target_route };
  };

  const recordDialError = (kind, host, port, reason) => {
    record({
      kind,
      host,
      port,
      address: null,
      addressClass: null,
      lookupIndex: -1,
      attribution: null,
      decision: 'error',
      reason,
    });
  };

  const respondHttpFailure = (res, fail) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const headers = {
      'x-s03-gateway': fail.tag,
      'content-type': 'text/plain; charset=utf-8',
      connection: 'close',
    };
    if (fail.tag === 'denied') {
      headers['x-s03-gateway-reason'] = headerSafe(fail.reason);
      headers['access-control-allow-origin'] = '*';
    }
    const body = `s03 gateway ${fail.tag}: ${headerSafe(fail.reason)}\n`;
    res.writeHead(fail.status, headers);
    res.end(body);
  };

  const respondRawFailure = (socket, fail) => {
    const text =
      fail.status === 403
        ? 'Forbidden'
        : fail.status === 400
          ? 'Bad Request'
          : 'Bad Gateway';
    let head = `HTTP/1.1 ${fail.status} ${text}\r\nx-s03-gateway: ${fail.tag}\r\n`;
    if (fail.tag === 'denied') {
      head += `x-s03-gateway-reason: ${headerSafe(fail.reason)}\r\naccess-control-allow-origin: *\r\n`;
    }
    head += 'content-length: 0\r\nconnection: close\r\n\r\n';
    if (socket.writable) socket.end(head);
    else socket.destroy();
  };

  const bridge = (a, b) => {
    a.on('close', () => b.destroy());
    b.on('close', () => a.destroy());
    a.on('error', () => b.destroy());
    b.on('error', () => a.destroy());
    a.pipe(b);
    b.pipe(a);
  };

  const dial = (r) => {
    const up = net.connect({ host: r.host, port: r.port });
    track(up);
    return up;
  };

  const onRequest = (req, res) => {
    const target = req.url ?? '';
    const parsed = parseAbsoluteTarget(target);
    if (!parsed) {
      req.resume();
      res.writeHead(400, {
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close',
      });
      res.end('s03 gateway: absolute-form http:// request target required\n');
      return;
    }
    const { forwarded, attribution } = splitHeaders(
      req.rawHeaders,
      attrName,
      false,
    );
    const outcome = evaluate(
      'http',
      parsed.host,
      parsed.port,
      attribution,
      req.method ?? 'GET',
      target,
    );
    if (!outcome.ok) {
      req.resume();
      respondHttpFailure(res, outcome);
      return;
    }

    const upstream = http.request({
      host: outcome.route.host,
      port: outcome.route.port,
      method: req.method,
      path: parsed.path,
      headers: forwarded,
      agent: false,
      setHost: false,
    });
    upstream.on('socket', track);
    upstream.on('response', (upRes) => {
      const out = [];
      for (let i = 0; i + 1 < upRes.rawHeaders.length; i += 2) {
        const lower = upRes.rawHeaders[i].toLowerCase();
        if (
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'transfer-encoding'
        )
          continue;
        out.push(upRes.rawHeaders[i], upRes.rawHeaders[i + 1]);
      }
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, out);
      upRes.on('error', () => res.destroy());
      upRes.pipe(res);
    });
    upstream.on('error', () => {
      recordDialError('http', parsed.host, parsed.port, 'upstream-error');
      respondHttpFailure(res, {
        status: 502,
        tag: 'error',
        reason: 'upstream-error',
      });
    });
    res.on('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  };

  const onConnect = (req, socket, head) => {
    socket.pause();
    socket.setTimeout(timeoutMs, () => socket.destroy());
    const parsed = parseAuthority(req.url ?? '');
    if (!parsed) {
      respondRawFailure(socket, {
        status: 400,
        tag: 'bad-request',
        reason: 'bad-connect-target',
      });
      return;
    }
    const { attribution } = splitHeaders(req.rawHeaders, attrName, true);
    const outcome = evaluate(
      'connect',
      parsed.host,
      parsed.port,
      attribution,
      'CONNECT',
      req.url ?? '',
    );
    if (!outcome.ok) {
      respondRawFailure(socket, outcome);
      return;
    }
    const up = dial(outcome.route);
    up.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) up.write(head);
      bridge(socket, up);
      socket.resume();
    });
    up.once('error', () => {
      recordDialError('connect', parsed.host, parsed.port, 'upstream-error');
      if (socket.writable)
        respondRawFailure(socket, {
          status: 502,
          tag: 'error',
          reason: 'upstream-error',
        });
    });
  };

  const onUpgrade = (req, socket, head) => {
    socket.pause();
    socket.setTimeout(timeoutMs, () => socket.destroy());
    const target = req.url ?? '';
    const parsed = parseAbsoluteTarget(target);
    if (!parsed) {
      respondRawFailure(socket, {
        status: 400,
        tag: 'bad-request',
        reason: 'absolute-form-required',
      });
      return;
    }
    const { forwarded, attribution } = splitHeaders(
      req.rawHeaders,
      attrName,
      true,
    );
    const outcome = evaluate(
      'upgrade',
      parsed.host,
      parsed.port,
      attribution,
      req.method ?? 'GET',
      target,
    );
    if (!outcome.ok) {
      respondRawFailure(socket, outcome);
      return;
    }
    const up = dial(outcome.route);
    up.once('connect', () => {
      let replay = `${req.method} ${parsed.path} HTTP/1.1\r\n`;
      for (let i = 0; i + 1 < forwarded.length; i += 2)
        replay += `${forwarded[i]}: ${forwarded[i + 1]}\r\n`;
      replay += '\r\n';
      up.write(replay);
      if (head && head.length > 0) up.write(head);
      bridge(socket, up);
      socket.resume();
    });
    up.once('error', () => {
      recordDialError('upgrade', parsed.host, parsed.port, 'upstream-error');
      if (socket.writable)
        respondRawFailure(socket, {
          status: 502,
          tag: 'error',
          reason: 'upstream-error',
        });
    });
  };

  const server = http.createServer(
    { maxHeaderSize: maxHeaderBytes, headersTimeout: timeoutMs },
    onRequest,
  );
  server.timeout = timeoutMs;
  server.keepAliveTimeout = 1000;
  server.on('connection', track);
  server.on('connect', onConnect);
  server.on('upgrade', onUpgrade);
  server.on('clientError', (err, socket) => {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : '';
    const status =
      code === 'HPE_HEADER_OVERFLOW'
        ? '431 Request Header Fields Too Large'
        : '400 Bad Request';
    if (socket.writable)
      socket.end(
        `HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
      );
    else socket.destroy();
  });
  server.on('error', () => {});

  return {
    log,
    get logTruncated() {
      return logTruncated;
    },
    address() {
      return server.address();
    },
    async listen(port, host) {
      if (!LOOPBACK_HOSTS.has(host)) {
        throw new Error(
          `gateway may only listen on 127.0.0.1 or ::1, got ${JSON.stringify(host)}`,
        );
      }
      if (closed) throw new Error('gateway is closed');
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve(undefined);
        });
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string')
        throw new Error('gateway has no address');
      return { port: addr.port };
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        sockets.clear();
        if (!server.listening) {
          resolve(undefined);
          return;
        }
        server.close(() => resolve(undefined));
        server.closeAllConnections();
      });
      return closePromise;
    },
  };
}

function originHostPort(origin) {
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const defaults = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 };
  const fallback = defaults[u.protocol];
  if (fallback === undefined) return null;
  return {
    host: canonicalHost(u.hostname),
    port: u.port ? Number(u.port) : fallback,
  };
}

export function defaultDecide({
  exceptionOrigins = [],
  deniedOrigins = [],
} = {}) {
  const denied = deniedOrigins.map(originHostPort).filter((x) => x !== null);
  const excepted = exceptionOrigins
    .map(originHostPort)
    .filter((x) => x !== null);
  return (ctx) => {
    const host = canonicalHost(ctx.host);
    const matches = (o) => o.host === host && o.port === ctx.port;
    if (denied.some(matches)) return { allow: false, reason: 'denied-origin' };
    if (excepted.some(matches) && ctx.addressClass === 'loopback') {
      return { allow: true, reason: 'fixture-origin-exception' };
    }
    return {
      allow: isAllowedAddressClass(ctx.addressClass),
      reason: `address-class:${ctx.addressClass}`,
    };
  };
}
