import {
  quoteTrustedNodePosixArg,
  TRUSTED_NODE_POSIX_SCRUB,
} from '@canopy/core-runtime/node/trusted-node-environment';
import {
  TERMINAL_BROWSER_MAX_BODY_BYTES,
  TERMINAL_BROWSER_ROUTE,
  TERMINAL_BROWSER_SHIM_REPLY_TIMEOUT_MS,
} from './server';

export type TerminalBrowserHostOpener = 'open' | 'xdg-open';

export interface TerminalBrowserShimInput {
  readonly baseName: string;
  readonly nodeExecutablePath: string;
  readonly runtimeDirectory: string;
  readonly socketFileName: string;
  readonly tokenEnvVar: string;
  readonly appName: string;
  readonly hostOpener: TerminalBrowserHostOpener;
}

export interface TerminalBrowserShimFiles {
  readonly script: string;
  readonly launcher: string;
  readonly packageJson: string;
}

export function isBrowserCommandPathSafe(path: string): boolean {
  return /^[A-Za-z0-9._/+@~,=-]+$/.test(path) && path.startsWith('/');
}

const SHIM_BODY = String.raw`
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const args = process.argv.slice(2);
if (args.length === 0) {
  process.stderr.write('Usage: ' + NAME + ' <url>\n');
  process.exit(1);
}
const target = args[args.length - 1];
const token = process.env[TOKEN_ENV];
const requestId = randomUUID();
const callerDirectory = process.cwd();

function origin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

function say(line) {
  process.stderr.write(line + '\n');
}

function ownedPrivately(info, kind) {
  return (
    info[kind]() &&
    info.uid === process.getuid() &&
    (info.mode & 0o077) === 0
  );
}

function connect() {
  try {
    process.chdir(RUNTIME_DIRECTORY);
  } catch {
    return null;
  }
  try {
    if (!ownedPrivately(fs.lstatSync('.'), 'isDirectory')) return null;
    const socketInfo = fs.lstatSync('./' + SOCKET_FILE);
    if (!socketInfo.isSocket() || socketInfo.uid !== process.getuid()) return null;
    return net.createConnection({ path: './' + SOCKET_FILE });
  } catch {
    return null;
  } finally {
    process.chdir(callerDirectory);
  }
}

function post(attempt) {
  return new Promise((resolve) => {
    const socket = connect();
    if (socket === null) return resolve({ kind: 'not-sent' });
    let connected = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: 'lost' }), REPLY_TIMEOUT_MS);
    socket.once('connect', () => {
      connected = true;
    });
    socket.once('error', () =>
      finish({ kind: connected ? 'lost' : 'not-sent' }),
    );
    const body = JSON.stringify({ requestId, attempt, url: target });
    const request = http.request({
      createConnection: () => socket,
      path: ROUTE,
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      },
    });
    request.once('error', () =>
      finish({ kind: connected ? 'lost' : 'not-sent' }),
    );
    request.once('response', (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
        if (text.length > 65536) finish({ kind: 'lost' });
      });
      response.once('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {}
        finish({ kind: 'answer', status: response.statusCode, body: parsed });
      });
      response.once('error', () => finish({ kind: 'lost' }));
    });
    request.end(body);
  });
}

function openOnHost() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() !== 'BROWSER' && name !== TOKEN_ENV) env[name] = value;
  }
  return new Promise((resolve) => {
    let child;
    try {
      const operand = target.startsWith('-') ? './' + target : target;
      child = spawn(HOST_OPENER, [operand], {
        cwd: callerDirectory,
        env,
        stdio: 'ignore',
      });
    } catch {
      return resolve(false);
    }
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

function finish(code, line) {
  if (line) say(line);
  process.exitCode = code;
}

function lastResort() {
  return finish(0, "Couldn't confirm the page opened. Open it yourself: " + target);
}

function tooLong() {
  const where = origin(target) || 'a page';
  return finish(1, APP_NAME + " can't open a link this long to " + where + '.');
}

async function openLocally() {
  if (await openOnHost()) return finish(0);
  return finish(1, "Couldn't open " + target);
}

function answered(result, firstAttempt) {
  const where = origin(target) || 'the page';
  if (result.status === 200 && result.body) {
    if (result.body.target === 'in-app')
      return finish(0, 'Opened ' + where + ' in ' + APP_NAME + "'s built-in browser.");
    if (result.body.target === 'external')
      return finish(0, 'Opened ' + where + ' in your default browser.');
    if (result.body.target === 'in-app-unconfirmed')
      return finish(0, APP_NAME + ' may not have opened the page. Open it yourself: ' + target);
  }
  if (firstAttempt && result.status === 401 && origin(target) !== null)
    return finish(1, APP_NAME + " didn't accept this terminal. Open the page yourself: " + target);
  if (firstAttempt && (result.status === 401 || result.status === 422))
    return openLocally();
  if (firstAttempt && result.status === 413) return tooLong();
  if (result.status === 502 || (firstAttempt && result.status === 503))
    return finish(1, APP_NAME + " couldn't open the page right now. Open it yourself: " + target);
  return lastResort();
}

async function main() {
  if (Buffer.byteLength(JSON.stringify({ requestId, attempt: 2, url: target })) > MAX_BODY_BYTES)
    return tooLong();
  const first = token ? await post(1) : { kind: 'not-sent' };
  if (first.kind === 'not-sent') return openLocally();
  if (first.kind === 'answer') return answered(first, true);
  const retry = await post(2);
  if (retry.kind === 'answer' && (retry.status === 200 || retry.status === 502))
    return answered(retry, false);
  return lastResort();
}

main();
`;

export function buildTerminalBrowserShim(
  input: TerminalBrowserShimInput,
): TerminalBrowserShimFiles {
  const constants = [
    ['NAME', input.baseName],
    ['RUNTIME_DIRECTORY', input.runtimeDirectory],
    ['SOCKET_FILE', input.socketFileName],
    ['TOKEN_ENV', input.tokenEnvVar],
    ['APP_NAME', input.appName],
    ['HOST_OPENER', input.hostOpener],
    ['ROUTE', TERMINAL_BROWSER_ROUTE],
  ]
    .map(([name, value]) => `const ${name} = ${JSON.stringify(value)};`)
    .join('\n');
  const script = [
    '#!/bin/sh',
    `':' //; exec /bin/sh "\${0%/*}/${input.baseName}.sh" "$@"`,
    constants,
    `const REPLY_TIMEOUT_MS = ${String(TERMINAL_BROWSER_SHIM_REPLY_TIMEOUT_MS)};`,
    `const MAX_BODY_BYTES = ${String(TERMINAL_BROWSER_MAX_BODY_BYTES)};`,
    SHIM_BODY,
  ].join('\n');
  const launcher = [
    '#!/bin/sh',
    TRUSTED_NODE_POSIX_SCRUB,
    `exec ${quoteTrustedNodePosixArg(input.nodeExecutablePath)} --disable-sigusr1 "\${0%/*}/${input.baseName}.js" "$@"`,
    '',
  ].join('\n');
  return {
    script,
    launcher,
    packageJson: `${JSON.stringify({ type: 'commonjs' })}\n`,
  };
}
