import {
  quoteTrustedNodePosixArg,
  TRUSTED_NODE_POSIX_SCRUB,
  TRUSTED_NODE_WINDOWS_SCRUB,
} from '../../trusted-node-environment';

/*
 * The scripts a Claude terminal or worker launch stages beside its settings
 * (CAN-9909 B3a): the hook callback that forwards Claude hook events to the
 * host's hook endpoint, the RTK Bash rewrite hook, and the shell or batch stub
 * that runs each on the trusted Node runtime. Pure text; the platform is an
 * input, so nothing here reads the host it runs on.
 */

/** Under Claude's 600 s PreToolUse hook timeout, so the hook denies first. */
export const CLAUDE_HOOK_APPROVAL_TRANSPORT_TIMEOUT_MS = 590_000;

/**
 * Where the hook callback finds its bearer token. `env` reads a variable the
 * terminal sets (interactive Claude terminals). `mcp-config-file` reads the
 * `Authorization` header of the launch's own MCP entry in the 0600 MCP config
 * beside the script, so the token never enters the Claude process's
 * environment (daemon Claude workers).
 */
export type ClaudeHookTokenSource =
  | { readonly kind: 'env'; readonly envVar: string }
  | {
      readonly kind: 'mcp-config-file';
      readonly fileName: string;
      readonly serverName: string;
    };

/*
 * The `mcp-config-file` callback reads the launch's own MCP entry beside it;
 * a missing or malformed entry throws, and PreToolUse then denies. Its
 * PreToolUse reply must be a well-formed decision, and is printed as rebuilt
 * from its checked fields: anything else denies, so an unattended worker never
 * runs a tool on a reply that decided nothing or that Claude would ignore.
 */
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

// Rebuilds the reply from checked fields only. Claude ignores a reply that
// fails its schema as a nonblocking error and runs the tool, so any other
// shape (an unknown field, a wrong type) answers undefined and is denied.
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

/**
 * The hook callback: posts `{ hookEventName, hookPayload }` to [hookUrl] and
 * prints the reply. A PreToolUse event fails closed: a non-2xx reply, an empty
 * or invalid body, a request error, a timeout or an unreadable token prints a
 * deny decision. The `env` transport's text is Electron main's unchanged.
 */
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

/**
 * The POSIX launcher of a hook script on the trusted Node runtime. Claude
 * treats ordinary nonzero hook exits as nonblocking errors, not denials, so a
 * failed PreToolUse run exits 2 (a block).
 */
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

/** The Windows batch launcher; a failed PreToolUse run exits 2, as on POSIX. */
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

/**
 * The PreToolUse Bash hook that rewrites a command through RTK. [windowsHide]
 * is baked into the script for the launch's platform. With
 * [requireAbsoluteBinary] (daemon workers) it runs only the absolute path the
 * launch set, never an `rtk` looked up on PATH, and checks it before creating
 * RTK's managed folders, so an unset or relative path touches nothing; the
 * interactive text is unchanged.
 */
export function buildRtkHookWrapperScript(input: {
  readonly rtkBinaryPathEnvVar: string;
  readonly rtkEnabledEnvVar: string;
  readonly windowsHide: boolean;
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
      windowsHide: ${input.windowsHide ? 'true' : 'false'},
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
