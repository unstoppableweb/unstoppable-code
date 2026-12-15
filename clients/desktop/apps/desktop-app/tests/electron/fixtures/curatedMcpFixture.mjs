import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer, get as getHttps } from 'node:https';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  getEnhancedEnv,
  resolveInstalledBinaryPath,
} from '@canopy/execution-engine/pipelines/config-paths';
import { writeJson } from '../seeders/fsHelpers.mjs';

export const CURATED_KEY = 'golden-notes';
export const CURATED_NAME = 'Golden notes';
export const TOOL_NAME = 'read_fixture_note';

export function callbackListenerIsOpen(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(1_000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('Fixture callback listener probe timed out'));
    });
  });
}

async function createFixtureTls() {
  const env = getEnhancedEnv({
    includeCanopySecrets: false,
    environment: false,
  });
  const openssl = await resolveInstalledBinaryPath(['openssl'], env);
  if (!openssl)
    throw new Error('OpenSSL is required for the isolated MCP fixture');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'canopy-mcp-tls-'));
  const run = (args) =>
    execFileSync(openssl, args, {
      cwd: dir,
      env,
      stdio: 'pipe',
      timeout: 10_000,
    });
  try {
    // Pass both subjects explicitly. With prompt = no, macOS LibreSSL uses
    // the configured CN for both certs and Node rejects the leaf as self-signed.
    writeFileSync(
      path.join(dir, 'tls.cnf'),
      `
[req]
distinguished_name = dn
[dn]
CN = Common Name
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`,
    );
    run([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      'tls.cnf',
      '-subj',
      '/CN=Canopy isolated MCP fixture CA',
      '-extensions',
      'ca',
      '-keyout',
      'ca.private',
      '-out',
      'ca.crt',
    ]);
    run([
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-config',
      'tls.cnf',
      '-subj',
      '/CN=Canopy isolated MCP fixture',
      '-keyout',
      'server.private',
      '-out',
      'server.csr',
    ]);
    run([
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.private',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'tls.cnf',
      '-extensions',
      'server',
      '-out',
      'server.crt',
    ]);
    run(['verify', '-CAfile', 'ca.crt', 'server.crt']);
    return {
      dir,
      caPath: path.join(dir, 'ca.crt'),
      key: readFileSync(path.join(dir, 'server.private')),
      cert: readFileSync(path.join(dir, 'server.crt')),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  assert.notEqual(address.port, 3113);
  return address.port;
}

// A local provider, not a redirect of production traffic. Discovery, PKCE
// exchange and authenticated MCP discovery use the ordinary HTTP paths.
export async function startCuratedMcpFixture() {
  const reservation = createServer();
  const callbackPort = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const tls = await createFixtureTls();
  const grants = [];
  const codes = new Map();
  const sessions = new Map();
  const accessToken = `fixture-${randomUUID()}`;
  let origin;
  let authenticatedToolLists = 0;
  let exchanges = 0;
  let systemBrowserOpens = 0;
  const diagnostics = [];
  const server = createHttpsServer(
    { key: tls.key, cert: tls.cert },
    async (request, response) => {
      let stage = 'unknown';
      let rpcMethod;
      const authorized =
        request.headers.authorization === `Bearer ${accessToken}`;
      response.once('finish', () => {
        if (diagnostics.length < 64)
          diagnostics.push({
            stage,
            method: request.method,
            rpcMethod,
            authorized,
            status: response.statusCode,
          });
      });
      const send = (status, body, headers = {}) => {
        response.writeHead(status, {
          'Content-Type': 'application/json',
          ...headers,
        });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      try {
        const url = new URL(request.url, origin);
        if (url.pathname === '/authorize') {
          stage = 'authorize';
          assert.equal(
            url.searchParams.get('client_id'),
            'fixture-public-client',
          );
          assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
          assert.equal(
            url.searchParams.get('redirect_uri'),
            `http://localhost:${callbackPort}/callback`,
          );
          assert(url.searchParams.get('state'));
          assert(url.searchParams.get('code_challenge'));
          grants.push(url);
          response.writeHead(200, { 'Content-Type': 'text/html' });
          response.end('<h1>Fixture consent</h1>');
          return;
        }
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
          stage = 'resource-metadata';
          send(200, {
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          });
          return;
        }
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          stage = 'issuer-metadata';
          send(200, {
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
          });
          return;
        }
        let raw = '';
        for await (const chunk of request) raw += chunk;
        if (url.pathname === '/external-open' && request.method === 'POST') {
          // The existing E2E OS-presenter port replaces only browser launch.
          // Still request the real provider page over explicitly trusted TLS.
          stage = 'external-open';
          const target = new URL(JSON.parse(raw).url);
          assert.equal(target.origin, origin);
          assert.equal(target.pathname, '/authorize');
          systemBrowserOpens += 1;
          await new Promise((resolve, reject) => {
            const open = getHttps(
              target,
              { ca: readFileSync(tls.caPath), timeout: 5_000 },
              (consent) => {
                consent.resume();
                consent.once('end', () => {
                  if (consent.statusCode === 200) resolve();
                  else reject(new Error('Fixture consent page unavailable'));
                });
                consent.once('error', reject);
              },
            );
            open.once('timeout', () =>
              open.destroy(new Error('Fixture browser timeout')),
            );
            open.once('error', reject);
          });
          send(200, {});
          return;
        }
        if (url.pathname === '/token') {
          stage = 'token';
          const form = new URLSearchParams(raw);
          const grant = codes.get(form.get('code'));
          assert(grant, 'Provider must have issued the code');
          codes.delete(form.get('code'));
          assert.equal(form.get('grant_type'), 'authorization_code');
          assert.equal(form.get('client_id'), 'fixture-public-client');
          assert.equal(
            form.get('redirect_uri'),
            grant.searchParams.get('redirect_uri'),
          );
          assert.equal(
            createHash('sha256')
              .update(form.get('code_verifier'))
              .digest('base64url'),
            grant.searchParams.get('code_challenge'),
          );
          exchanges += 1;
          send(200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: 3600,
          });
          return;
        }
        if (url.pathname !== '/mcp') {
          send(404, {});
          return;
        }
        stage = 'mcp';
        if (!authorized) {
          send(
            401,
            { error: 'authentication_required' },
            {
              'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }
        if (request.method === 'DELETE') {
          sessions.delete(request.headers['mcp-session-id']);
          send(200, {});
          return;
        }
        if (request.method !== 'POST') {
          send(405, {});
          return;
        }
        const rpc = JSON.parse(raw);
        rpcMethod = [
          'initialize',
          'notifications/initialized',
          'tools/list',
        ].includes(rpc.method)
          ? rpc.method
          : 'other';
        const reply = (result, headers) =>
          send(200, { jsonrpc: '2.0', id: rpc.id, result }, headers);
        if (rpc.method === 'initialize') {
          const sessionId = randomUUID();
          sessions.set(sessionId, false);
          reply(
            {
              protocolVersion: rpc.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: CURATED_KEY, version: '1' },
            },
            { 'mcp-session-id': sessionId },
          );
        } else if (rpc.method === 'notifications/initialized') {
          assert(sessions.has(request.headers['mcp-session-id']));
          sessions.set(request.headers['mcp-session-id'], true);
          send(202);
        } else if (rpc.method === 'tools/list') {
          assert.equal(sessions.get(request.headers['mcp-session-id']), true);
          authenticatedToolLists += 1;
          reply({
            tools: [
              {
                name: TOOL_NAME,
                description: 'Read a synthetic note',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        } else {
          send(200, {
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'Method not found' },
          });
        }
      } catch (cause) {
        // Never include state, codes, token request bodies or tokens in failures.
        if (stage === 'external-open') {
          const code = cause?.code;
          diagnostics.push({
            stage: 'external-open-failure',
            code: [
              'ERR_ASSERTION',
              'DEPTH_ZERO_SELF_SIGNED_CERT',
              'SELF_SIGNED_CERT_IN_CHAIN',
              'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
              'CERT_HAS_EXPIRED',
              'ERR_TLS_CERT_ALTNAME_INVALID',
              'ENOENT',
            ].includes(code)
              ? code
              : 'fixture_error',
          });
        }
        send(400, { error: 'invalid_fixture_request' });
      }
    },
  );
  let port;
  try {
    port = await listen(server);
  } catch (error) {
    rmSync(tls.dir, { recursive: true, force: true });
    throw error;
  }
  origin = `https://127.0.0.1:${port}`;
  return {
    origin,
    callbackPort,
    env: {
      NODE_EXTRA_CA_CERTS: tls.caPath,
      CANOPY_E2E_EXTERNAL_OPEN_CAPTURE_URL: `${origin}/external-open`,
    },
    diagnostics,
    get authorizationCount() {
      return grants.length;
    },
    get authorizationAttempts() {
      return new Set(grants.map((grant) => grant.searchParams.get('state')))
        .size;
    },
    get authenticatedToolLists() {
      return authenticatedToolLists;
    },
    get exchanges() {
      return exchanges;
    },
    /** Authorization pages handed to the system browser, not an in-app view. */
    get systemBrowserOpens() {
      return systemBrowserOpens;
    },
    seed(userDataDir) {
      writeJson(path.join(userDataDir, 'mcp-servers', 'curated-catalog.json'), {
        version: 1,
        fetchedAt: new Date().toISOString(),
        servers: [
          {
            key: CURATED_KEY,
            name: CURATED_NAME,
            shortDescription: 'Synthetic notes for the setup golden',
            longDescription: 'Local fixture only.',
            url: `${origin}/mcp`,
            transport: 'http',
            categories: ['productivity'],
            popular: true,
            sortOrder: 0,
            updatedAt: '2026-11-20T12:00:00.000Z',
            oauthHints: {
              clientId: 'fixture-public-client',
              callbackPort,
              usePkce: true,
            },
          },
        ],
      });
    },
    async consent() {
      const grant = grants.at(-1);
      assert(grant, 'Sign-in must open the consent page first');
      const code = randomUUID();
      codes.set(code, grant);
      const callback = new URL(grant.searchParams.get('redirect_uri'));
      // The registered localhost callback is bound on IPv4 by the app.
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', grant.searchParams.get('state'));
      const response = await fetch(callback, {
        signal: AbortSignal.timeout(10_000),
      });
      await response.arrayBuffer();
      return response.status;
    },
    async close() {
      server.closeAllConnections();
      try {
        await new Promise((resolve) => server.close(resolve));
      } finally {
        rmSync(tls.dir, { recursive: true, force: true });
      }
    },
  };
}
