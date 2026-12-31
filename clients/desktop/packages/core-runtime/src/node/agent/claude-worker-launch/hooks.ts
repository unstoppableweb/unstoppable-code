import {
  quoteTrustedNodePosixArg,
  TRUSTED_NODE_POSIX_SCRUB,
  TRUSTED_NODE_WINDOWS_SCRUB,
} from '../../trusted-node-environment';
import { buildClaudeRulesCheckSource } from './settings-rules-check';
import type { ClaudeLaunchPlatform } from './types';

export const CLAUDE_HOOK_APPROVAL_TRANSPORT_TIMEOUT_MS = 590_000;

export type ClaudeHookTokenSource =
  | { readonly kind: 'env'; readonly envVar: string }
  | {
      readonly kind: 'mcp-config-file';
      readonly fileName: string;
      readonly serverName: string;
    };

function fileTokenSource(
  source: Extract<ClaudeHookTokenSource, { kind: 'mcp-config-file' }>,
): string {
  return `
function readAuthorization() {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const config = JSON.parse(readFileSync(join(__dirname, ${JSON.stringify(source.fileName)}), 'utf8'));
  const servers = config && typeof config === 'object' ? config.mcpServers : undefined;
  const server = servers && Object.prototype.hasOwnProperty.call(servers, ${JSON.stringify(source.serverName)})
    ? servers[${JSON.stringify(source.serverName)}]
    : undefined;
  const value = server && server.headers ? server.headers.Authorization : undefined;
  if (typeof value !== 'string' || !/^Bearer [A-Za-z0-9._~+/=-]+$/.test(value)) {
    throw new Error('The hook bearer token is missing.');
  }
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function canonicalPreToolUseReply(result) {
  if (!isPlainObject(result) || !hasOnlyKeys(result, ['continue', 'stopReason', 'hookSpecificOutput'])) return undefined;
  const output = result.hookSpecificOutput;
  if (!isPlainObject(output) || !hasOnlyKeys(output, ['hookEventName', 'permissionDecision', 'permissionDecisionReason'])) return undefined;
  if (output.hookEventName !== 'PreToolUse') return undefined;
  const decision = output.permissionDecision;
  if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') return undefined;
  const reason = output.permissionDecisionReason;
  if (reason !== undefined && typeof reason !== 'string') return undefined;
  if (result.continue !== undefined && typeof result.continue !== 'boolean') return undefined;
  if (result.stopReason !== undefined && typeof result.stopReason !== 'string') return undefined;
  const reply = {};
  if (result.continue !== undefined) reply.continue = result.continue;
  if (result.stopReason !== undefined) reply.stopReason = result.stopReason;
  reply.hookSpecificOutput = { hookEventName: 'PreToolUse', permissionDecision: decision };
  if (reason !== undefined) reply.hookSpecificOutput.permissionDecisionReason = reason;
  return reply;
}
`;
}

export function buildClaudeHookCallbackScript(input: {
  readonly hookUrl: string;
  readonly tokenSource: ClaudeHookTokenSource;
  readonly approvalTransportTimeoutMs?: number;
}): string {
  const timeoutMs =
    input.approvalTransportTimeoutMs ??
    CLAUDE_HOOK_APPROVAL_TRANSPORT_TIMEOUT_MS;
  const source = input.tokenSource;
  const file = source.kind === 'mcp-config-file';
  const header = file ? 'authorization' : "'Bearer ' + token";
  const readToken = file
    ? 'const authorization = readAuthorization();'
    : `const token = process.env[${JSON.stringify(source.kind === 'env' ? source.envVar : '')}] || '';`;
  const print = file
    ? `  if (hookEventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify(canonicalPreToolUseReply(result) || {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Approval service returned no decision.',
      },
    }));
    return;
  }
`
    : '';
  return `const http = require('node:http');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}
${source.kind === 'mcp-config-file' ? fileTokenSource(source) : ''}
function postJson(url, body, ${file ? 'authorization' : 'token'}) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let transportTimer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (transportTimer !== undefined) clearTimeout(transportTimer);
      resolve(value);
    };
    const deny = (reason) => finish(
      body.hookEventName === 'PreToolUse'
        ? {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: reason,
            },
          }
        : undefined
    );
    const parsed = new URL(url);
    const payload = JSON.stringify(body);
    req = http.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': ${header},
      },
    }, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { responseBody += chunk; });
      res.on('end', () => {
        if ((res.statusCode || 500) < 200 || (res.statusCode || 500) >= 300) {
          deny('Approval service rejected the request.');
          return;
        }
        try {
          if (!responseBody) {
            deny('Approval service returned an empty response.');
            return;
          }
          finish(JSON.parse(responseBody));
        } catch {
          deny('Approval service returned an invalid response.');
        }
      });
    });
    req.on('error', () => deny('Approval service request failed.'));
    transportTimer = setTimeout(() => {
      deny('Approval service request timed out.');
      req.destroy();
    }, ${timeoutMs});
    req.end(payload);
  });
}

(async () => {
  const hookEventName = process.argv[2];
  ${readToken}
  let hookPayload = {};
  try {
    const raw = await readStdin();
    hookPayload = raw ? JSON.parse(raw) : {};
  } catch {
    hookPayload = {};
  }
  const result = await postJson(${JSON.stringify(input.hookUrl)}, { hookEventName, hookPayload }, ${file ? 'authorization' : 'token'});
${print}  if (result !== undefined) {
    process.stdout.write(JSON.stringify(result));
  }
})().catch(() => {
  if (process.argv[2] !== 'PreToolUse') {
    return;
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Approval hook failed.',
    },
  }));
});
`;
}

export const CLAUDE_MCP_HEADERS_HELPER_TIMEOUT_MS = 8_000;

export function buildClaudeMcpHeadersHelperScript(input: {
  readonly headersUrl: string;
  readonly tokenEnvVar: string;
}): string {
  return `const http = require('node:http');

function expandOnce(value) {
  return value.replace(/\\$\\{([^}]+)\\}/g, (match, content) => {
    const at = content.indexOf(':-');
    const name = at === -1 ? content : content.slice(0, at);
    const fallback = at === -1 ? undefined : content.slice(at + 2);
    const found = process.env[name];
    if (found !== undefined) return found;
    if (fallback !== undefined) return fallback;
    return match;
  });
}

function expand(value) {
  return expandOnce(expandOnce(value));
}

function fail() {
  process.stderr.write('The MCP server headers are unavailable. Restart this session to try again.\\n');
  process.exit(1);
}

const ref = process.argv[2];
const token = process.env[${JSON.stringify(input.tokenEnvVar)}] || '';
if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]+$/.test(ref) || !token) fail();
const url = new URL(${JSON.stringify(input.headersUrl)} + '/' + ref);
const req = http.request({
  protocol: url.protocol,
  hostname: url.hostname,
  port: url.port,
  path: url.pathname,
  method: 'GET',
  headers: { Authorization: 'Bearer ' + token },
}, (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => { body += chunk; });
  res.on('end', () => {
    try {
      if (res.statusCode !== 200) fail();
      const parsed = JSON.parse(body);
      const headers = parsed && typeof parsed === 'object' ? parsed.headers : undefined;
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) fail();
      const entries = Object.entries(headers);
      if (entries.some(([, value]) => typeof value !== 'string')) fail();
      process.stdout.write(JSON.stringify(Object.fromEntries(
        entries.map(([name, value]) => [name, expand(value)]),
      )));
    } catch {
      fail();
    }
  });
  res.on('error', fail);
});
req.on('error', fail);
req.setTimeout(${String(CLAUDE_MCP_HEADERS_HELPER_TIMEOUT_MS)}, () => {
  req.destroy();
  fail();
});
req.end();
`;
}

export function buildPosixNodeStub(
  jsFileName: string,
  nodePath: string,
): string {
  const command = `${quoteTrustedNodePosixArg(nodePath)} --disable-sigusr1 "$script_dir/${jsFileName}" "$@"`;
  return `#!/bin/sh
${TRUSTED_NODE_POSIX_SCRUB}
script_dir=\${0%/*}
[ "$script_dir" != "$0" ] || script_dir=.
if [ "\${1-}" = PreToolUse ]; then
  ${command}
  status=$?
  if [ "$status" -ne 0 ]; then
    printf '%s\\n' 'Approval hook failed. Restart this session to try again.' >&2
    exit 2
  fi
  exit 0
fi
exec ${command}
`;
}

export function buildWindowsNodeStub(
  jsFileName: string,
  nodePath: string,
): string {
  return `@echo off
setlocal DisableDelayedExpansion
${TRUSTED_NODE_WINDOWS_SCRUB}
"${nodePath.replace(/%/g, '%%')}" --disable-sigusr1 "%~dp0${jsFileName}" %*
set "hook_status=%errorlevel%"
if "%~1"=="PreToolUse" if not "%hook_status%"=="0" (
  >&2 echo Approval hook failed. Restart this session to try again.
  exit /b 2
)
exit /b %hook_status%
`;
}

export function buildRtkHookWrapperScript(input: {
  readonly rtkBinaryPathEnvVar: string;
  readonly rtkEnabledEnvVar: string;
  readonly platform: ClaudeLaunchPlatform;
  readonly cwd: string;
  readonly requireAbsoluteBinary?: boolean;
}): string {
  const binaryVar = JSON.stringify(input.rtkBinaryPathEnvVar);
  const pinnedBinary = input.requireAbsoluteBinary
    ? `  const binary = process.env[${binaryVar}];
  if (typeof binary !== 'string' || !isAbsolute(binary)) return undefined;
`
    : '';
  const lookedUpBinary = input.requireAbsoluteBinary
    ? ''
    : `  const binary = process.env[${binaryVar}] || 'rtk';
`;
  return `const { spawn } = require('node:child_process');
const { mkdir } = require('node:fs/promises');
const { dirname${input.requireAbsoluteBinary ? ', isAbsolute' : ''} } = require('node:path');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

${buildClaudeRulesCheckSource(input)}
async function ensureRtkManagedDirs() {
  const dbPath = process.env.RTK_DB_PATH;
  if (typeof dbPath === 'string' && dbPath.length > 0) {
    await mkdir(dirname(dbPath), { recursive: true });
  }
  const teeDir = process.env.RTK_TEE_DIR;
  if (typeof teeDir === 'string' && teeDir.length > 0) {
    await mkdir(teeDir, { recursive: true });
  }
}

async function runRtk(command) {
${pinnedBinary}  try {
    await ensureRtkManagedDirs();
  } catch (err) {
    process.stderr.write('[rtk] Failed to pre-create managed dirs: ' + String(err) + '\\n');
    return undefined;
  }
${lookedUpBinary}  return new Promise((resolve) => {
    const child = spawn(binary, ['rewrite', command], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: ${input.platform === 'win32' ? 'true' : 'false'},
    });
    const chunks = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish(undefined);
    }, 2000);
    child.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    child.once('error', () => finish(undefined));
    child.once('close', (code) => {
      const stdout = Buffer.concat(chunks).toString('utf8').replace(/[\\r\\n]+$/, '');
      if (!stdout || (code !== 0 && code !== 3)) {
        finish(undefined);
        return;
      }
      finish(stdout);
    });
  });
}

(async () => {
  if (process.env[${JSON.stringify(input.rtkEnabledEnvVar)}] === 'false') return;
  let payload;
  try {
    payload = JSON.parse(await readStdin());
  } catch {
    return;
  }
  const toolInput = isRecord(payload) ? payload.tool_input : undefined;
  const command = isRecord(toolInput) ? toolInput.command : undefined;
  if (typeof command !== 'string' || command.trim().length === 0) return;
  if (await mustRunAsWritten(payload)) return;
  const rewritten = await runRtk(command);
  if (!rewritten) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...toolInput, command: rewritten },
    },
  }));
})().catch(() => {});
`;
}
