import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { isAntigravityPlanLabel } from '@canopy/protocol/remote-control/shell';
import { toAntigravityModelId } from '@canopy/protocol/models';
import { THINKING_LEVELS } from '@canopy/protocol/thinking';
import type {
  CanopyHostExecution,
  WorkerAntigravityModelEntry,
  WorkerAntigravityModelSkipped,
  WorkerAntigravityModelsDiscoverResult,
} from '@canopy/protocol/canopy-core';
import type {
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
  PlatformKillTreeRequest,
  PlatformKillTreeResult,
} from '../../../platform/platform-services';
import {
  buildAntigravityEnvironment,
  mergeTrustedAntigravityDiscoveryEnv,
} from './antigravity-resolution';

type AntigravityThinkingLevel = (typeof THINKING_LEVELS)[number];

export const ANTIGRAVITY_DISCOVERY_DEADLINE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 1_500;
const STOP_CLEANUP_POLL_MS = 25;
const STOP_CLEANUP_TIMEOUT_MS = 2_500;
const PROFILE_RM_BACKOFF_MS = [25, 50, 100, 200, 400] as const;
const RETRYABLE_RM_CODES = new Set([
  'EBUSY',
  'EPERM',
  'ENOTEMPTY',
  'EACCES',
  'EMFILE',
]);
const ANTIGRAVITY_AGENT_NAME = 'canopy-session';

const DISCOVERY_AGENT_DEFINITION = [
  '---',
  `name: ${ANTIGRAVITY_AGENT_NAME}`,
  'description: Discovery session agent',
  'mainAgent: true',
  'subagent: false',
  'inheritCustomizations: false',
  'excludeDefaultComponents: true',
  'tools: []',
  '---',
  '# Discovery session',
  '',
  'No tools are permitted during model catalog discovery.',
  '',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function antigravityPlanLabelFromMeta(meta: unknown): string | undefined {
  if (!isRecord(meta) || !isRecord(meta.antigravity)) return undefined;
  const tier = meta.antigravity.tier;
  if (!isRecord(tier) || typeof tier.name !== 'string') return undefined;
  const label = tier.name.trim();
  return isAntigravityPlanLabel(label) ? label : undefined;
}

interface SelectOption {
  currentValue: string | undefined;
  values: string[];
}

function parseSelectOption(
  value: unknown,
  id: string,
): SelectOption | undefined {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('Google did not return session settings.');
  }
  const option = value.map(asRecord).find((entry) => entry.id === id);
  if (!option) return undefined;
  if (
    option.type !== 'select' ||
    !Array.isArray(option.options) ||
    option.options.length > 1000
  ) {
    throw new Error('Google returned invalid session settings.');
  }
  const values: string[] = [];
  for (const choice of option.options) {
    const raw = asRecord(choice).value;
    if (typeof raw !== 'string') {
      throw new Error('Google returned invalid session settings.');
    }
    values.push(raw);
  }
  return {
    currentValue:
      typeof option.currentValue === 'string' ? option.currentValue : undefined,
    values,
  };
}

function parseLiveConfig(value: unknown): {
  model: string | undefined;
  thinkingLevels: AntigravityThinkingLevel[] | undefined;
} {
  const model = parseSelectOption(value, 'model');
  if (!model) throw new Error('Google did not return session settings.');
  const thought = parseSelectOption(value, 'thought_level');
  return {
    model: model.currentValue,
    thinkingLevels: thought
      ? THINKING_LEVELS.filter((level) => thought.values.includes(level))
      : undefined,
  };
}

function parseListedModels(value: unknown): WorkerAntigravityModelEntry[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('Google did not return a model catalog.');
  }
  const model = value.map(asRecord).find((option) => option.id === 'model');
  if (
    !model ||
    model.type !== 'select' ||
    !Array.isArray(model.options) ||
    model.options.length > 1000
  ) {
    throw new Error('Google did not return a model catalog.');
  }
  const seen = new Set<string>();
  const entries: WorkerAntigravityModelEntry[] = [];
  for (const candidate of model.options) {
    const option = asRecord(candidate);
    if (typeof option.value !== 'string' || typeof option.name !== 'string') {
      throw new Error('Google returned invalid model metadata.');
    }
    if (!option.value.startsWith('gemini-')) continue;
    const id = toAntigravityModelId(option.value);
    const label = option.name.trim();
    if (
      !label ||
      label.length > 256 ||
      Array.from(label).some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      seen.has(id)
    ) {
      throw new Error('Google returned invalid model metadata.');
    }
    seen.add(id);
    entries.push({
      id,
      rawModelId: option.value,
      label,
      supportedThinkingLevels: [],
    });
  }
  return entries;
}

class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly kind: 'rpc' | 'timeout' | 'closed' | 'cancelled' | 'invalid-reply',
    message: string,
    readonly rpcCode?: number,
  ) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

async function prepareDiscoveryProfile(
  profileDir: string,
  platform: string,
  windowsDenyCommand?: string,
): Promise<string> {
  const configDir = join(profileDir, 'config');
  const agentsDir = join(configDir, 'agents');
  const cwdDir = join(profileDir, 'cwd');
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  await mkdir(cwdDir, { recursive: true, mode: 0o700 });

  const windows = platform === 'win32';
  let hookCommand: string;
  if (windows) {
    hookCommand =
      windowsDenyCommand ??
      'cmd.exe /d /s /c "echo {"decision":"deny","reason":"Tools are disabled during model discovery."}"';
  } else {
    const scriptPath = join(profileDir, 'deny-all-hook.sh');
    await writeFile(
      scriptPath,
      [
        '#!/bin/sh',
        `printf '%s\\n' '{"decision":"deny","reason":"Tools are disabled during model discovery."}'`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const quoted = `'${scriptPath.replace(/'/g, `'"'"'`)}'`;
    hookCommand = `/bin/sh ${quoted}`;
  }

  await writeFile(
    join(configDir, 'hooks.json'),
    JSON.stringify({
      'canopy-discovery': {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: hookCommand, timeout: 10 }],
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(configDir, 'mcp_config.json'),
    JSON.stringify({ mcpServers: {} }),
    { mode: 0o600 },
  );
  await writeFile(
    join(agentsDir, `${ANTIGRAVITY_AGENT_NAME}.md`),
    DISCOVERY_AGENT_DEFINITION,
    { mode: 0o600 },
  );
  return cwdDir;
}

function isPosixGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

function runWindowsTaskkill(pid: number): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  const taskkill = systemRoot
    ? win32.join(systemRoot, 'System32', 'taskkill.exe')
    : 'taskkill.exe';
  return new Promise((resolve) => {
    execFile(
      taskkill,
      ['/pid', String(pid), '/t', '/f'],
      { windowsHide: true },
      () => resolve(),
    );
  });
}

async function stopDirectChildTree(
  child: ChildProcess,
  platform: string,
  killProcessTree?: (
    request: PlatformKillTreeRequest,
  ) => Promise<PlatformKillTreeResult>,
): Promise<void> {
  const pid = child.pid;
  const waitChildClosed = (): Promise<void> =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          child.once('close', done);
          child.once('error', done);
          const timer = setTimeout(done, STOP_CLEANUP_TIMEOUT_MS);
          timer.unref?.();
        });

  if (pid === undefined) {
    await waitChildClosed();
    return;
  }

  // Always run tree termination even if the root already exited: with
  // `--process-per-session`, descendants may outlive the root process.
  if (killProcessTree) {
    await killProcessTree({ pid, mode: 'graceful' }).catch(() => undefined);
    if (platform !== 'win32') {
      const deadline = Date.now() + STOP_GRACE_MS;
      while (Date.now() < deadline && isPosixGroupAlive(pid)) {
        await delay(STOP_CLEANUP_POLL_MS);
      }
      if (isPosixGroupAlive(pid)) {
        await killProcessTree({ pid, mode: 'force' }).catch(() => undefined);
        const killDeadline = Date.now() + STOP_CLEANUP_TIMEOUT_MS;
        while (Date.now() < killDeadline && isPosixGroupAlive(pid)) {
          await delay(STOP_CLEANUP_POLL_MS);
        }
      }
    }
    await waitChildClosed();
    return;
  }

  if (platform === 'win32') {
    await runWindowsTaskkill(pid);
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    await waitChildClosed();
    return;
  }

  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };

  signalGroup('SIGTERM');
  const graceDeadline = Date.now() + STOP_GRACE_MS;
  while (
    Date.now() < graceDeadline &&
    (isPosixGroupAlive(pid) ||
      (child.exitCode === null && child.signalCode === null))
  ) {
    await delay(STOP_CLEANUP_POLL_MS);
  }
  if (
    isPosixGroupAlive(pid) ||
    (child.exitCode === null && child.signalCode === null)
  ) {
    signalGroup('SIGKILL');
    const forceDeadline = Date.now() + STOP_CLEANUP_TIMEOUT_MS;
    while (
      Date.now() < forceDeadline &&
      (isPosixGroupAlive(pid) ||
        (child.exitCode === null && child.signalCode === null))
    ) {
      await delay(STOP_CLEANUP_POLL_MS);
    }
  }
  await waitChildClosed();
}

async function removeDiscoveryProfileDir(
  profileDir: string,
  removeDir: (dir: string) => Promise<void>,
  onCleanupError?: (error: unknown, profileDir: string) => void,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= PROFILE_RM_BACKOFF_MS.length; attempt += 1) {
    try {
      await removeDir(profileDir);
      return;
    } catch (error) {
      lastError = error;
      const code = errorCode(error);
      if (
        attempt < PROFILE_RM_BACKOFF_MS.length &&
        (code === undefined || RETRYABLE_RM_CODES.has(code))
      ) {
        await delay(PROFILE_RM_BACKOFF_MS[attempt] ?? 50);
        continue;
      }
      break;
    }
  }
  if (lastError !== undefined) {
    onCleanupError?.(lastError, profileDir);
  }
}

interface DiscoveryProcessHandle {
  writeLine(line: string): Promise<void>;
  stop(): Promise<void>;
}

function attachSupervisedProcess(
  proc: PlatformExecutionProcess,
  onLine: (line: string) => void,
  onClosed: (message: string) => void,
): DiscoveryProcessHandle {
  const stdin = proc.stdin;
  let stopping: Promise<void> | undefined;

  const stop = (): Promise<void> => {
    stopping ??= (async (): Promise<void> => {
      try {
        await proc.terminate({ mode: 'graceful' });
      } catch {
        await proc.terminate({ mode: 'force' }).catch(() => undefined);
      }
      await proc.outcome.catch(() => undefined);
    })();
    return stopping;
  };

  void (async (): Promise<void> => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const chunk = await proc.stdout.read();
        if (chunk === null) break;
        proc.stdout.acknowledge(chunk.byteLength);
        buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const idx = buffer.indexOf('\n');
          if (idx === -1) break;
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          onLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) {
        onLine(buffer.replace(/\r$/, ''));
      }
    } catch (error) {
      onClosed(
        error instanceof Error
          ? error.message
          : 'Google runtime output failed.',
      );
      return;
    }
    onClosed('Google runtime closed unexpectedly.');
  })();

  void proc.outcome.then(() => {
    onClosed('Google runtime closed unexpectedly.');
  });

  return {
    async writeLine(line: string): Promise<void> {
      if (!stdin) {
        throw new Error('Google runtime stdin unavailable.');
      }
      await stdin.write(Buffer.from(`${line}\n`, 'utf8'));
    },
    stop,
  };
}

function attachDirectChildProcess(
  child: ChildProcess,
  platform: string,
  killProcessTree:
    | ((request: PlatformKillTreeRequest) => Promise<PlatformKillTreeResult>)
    | undefined,
  onLine: (line: string) => void,
  onClosed: (message: string) => void,
): DiscoveryProcessHandle {
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    throw new AcpRpcError(
      'initialize',
      'closed',
      'Google runtime stdio streams unavailable.',
    );
  }

  let stopping: Promise<void> | undefined;
  const rl = createInterface({ input: stdout, crlfDelay: Infinity });

  const stop = (): Promise<void> => {
    stopping ??= (async (): Promise<void> => {
      rl.close();
      await stopDirectChildTree(child, platform, killProcessTree);
    })();
    return stopping;
  };

  // Register writable and readable stream error listeners BEFORE the first
  // write so asynchronous EPIPE/broken-pipe errors can never crash core-daemon.
  stdin.on('error', (error: Error) => {
    onClosed(error.message || 'Google runtime stdin pipe closed.');
    void stop();
  });
  stdout.on('error', (error: Error) => {
    onClosed(error.message || 'Google runtime stdout pipe closed.');
    void stop();
  });
  child.once('error', (error: Error) => {
    onClosed(error.message);
  });
  child.once('close', () => {
    onClosed('Google runtime closed unexpectedly.');
  });

  rl.on('line', onLine);

  return {
    writeLine(line: string): Promise<void> {
      if (stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(new Error('Google runtime stdin is closed.'));
      }
      return new Promise((resolve, reject) => {
        try {
          stdin.write(`${line}\n`, (error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    stop,
  };
}

interface PendingRpc {
  readonly method: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: AcpRpcError) => void;
}

export interface DiscoverAntigravityModelsAcpOptions {
  readonly executable: string;
  readonly expectedVersion: string;
  readonly dataRoot: string;
  readonly platform: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly requestTimeoutMs?: number;
  readonly extraArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsDenyCommand?: string;
  /** Supervised process-tree services (Windows Job Object / POSIX group). */
  readonly executionProcesses?: PlatformExecutionProcessServices;
  /** Optional process-tree killer used when `executionProcesses` is omitted. */
  readonly killProcessTree?: (
    request: PlatformKillTreeRequest,
  ) => Promise<PlatformKillTreeResult>;
  /** Test seam for profile directory removal failure/retry testing. */
  readonly removeProfileDir?: (profileDir: string) => Promise<void>;
  /** Reports profile cleanup failures that persist after retries. */
  readonly onCleanupError?: (error: unknown, profileDir: string) => void;
}

/**
 * Runs a disposable, tool-free ACP discovery session against the verified
 * Antigravity CLI executable inside an isolated ephemeral profile under
 * `<dataRoot>/antigravity-runtime/.discovery/<uuid>`. Never touches
 * `<dataRoot>/antigravity` (`antigravity_native_state`).
 */
export async function discoverAntigravityModelsOverAcp(
  options: DiscoverAntigravityModelsAcpOptions,
): Promise<WorkerAntigravityModelsDiscoverResult> {
  const { platform } = options;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const deadline = options.signal
    ? options.deadlineMs !== undefined
      ? AbortSignal.any([
          options.signal,
          AbortSignal.timeout(options.deadlineMs),
        ])
      : options.signal
    : AbortSignal.timeout(
        options.deadlineMs ?? ANTIGRAVITY_DISCOVERY_DEADLINE_MS,
      );

  const profileDir = join(
    options.dataRoot,
    'antigravity-runtime',
    '.discovery',
    randomUUID(),
  );
  let procHandle: DiscoveryProcessHandle | undefined;
  let profileCreated = false;

  try {
    deadline.throwIfAborted();
    const cwd = await prepareDiscoveryProfile(
      profileDir,
      platform,
      options.windowsDenyCommand,
    );
    profileCreated = true;
    deadline.throwIfAborted();

    const args = options.extraArgs
      ? [...options.extraArgs]
      : [
          'acp',
          '--gemini-dir',
          profileDir,
          '--disable-telemetry',
          '--include-default-customizations=false',
          '--process-per-session',
          '--agent',
          ANTIGRAVITY_AGENT_NAME,
        ];

    const childEnv = buildAntigravityEnvironment({
      baseEnv: options.env ?? process.env,
      platform,
    });

    const pending = new Map<number, PendingRpc>();
    let nextId = 1;
    let closed = false;

    const failAll = (kind: 'closed' | 'cancelled', message: string): void => {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new AcpRpcError(entry.method, kind, message));
      }
    };

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      // Handle incoming permission requests by denying unconditionally.
      if (
        typeof parsed.method === 'string' &&
        (typeof parsed.id === 'number' || typeof parsed.id === 'string')
      ) {
        const reply =
          parsed.method === 'session/request_permission'
            ? {
                jsonrpc: '2.0',
                id: parsed.id,
                result: { outcome: { outcome: 'cancelled' } },
              }
            : {
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32601, message: 'Method not supported' },
              };
        if (procHandle) {
          void procHandle.writeLine(JSON.stringify(reply)).catch((error) => {
            failAll(
              'closed',
              error instanceof Error ? error.message : 'Write failed.',
            );
            void procHandle?.stop();
          });
        }
        return;
      }
      if (typeof parsed.id === 'number') {
        const entry = pending.get(parsed.id);
        if (!entry) return;
        pending.delete(parsed.id);
        clearTimeout(entry.timer);
        if (isRecord(parsed.error)) {
          const code =
            typeof parsed.error.code === 'number'
              ? parsed.error.code
              : undefined;
          const message =
            typeof parsed.error.message === 'string'
              ? parsed.error.message
              : 'ACP request failed.';
          entry.reject(new AcpRpcError(entry.method, 'rpc', message, code));
          return;
        }
        entry.resolve(parsed.result);
      }
    };

    if (options.executionProcesses) {
      const started = await options.executionProcesses.start({
        executable: options.executable,
        args,
        cwd,
        environment: childEnv,
        stdin: 'pipe',
        stderr: 'discard',
      });
      procHandle = attachSupervisedProcess(started, handleLine, (message) => {
        failAll('closed', message);
      });
    } else {
      const child = spawn(options.executable, args, {
        cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      });
      child.stderr?.resume();
      procHandle = attachDirectChildProcess(
        child,
        platform,
        options.killProcessTree,
        handleLine,
        (message) => {
          failAll('closed', message);
        },
      );
    }

    const onAbort = (): void => {
      failAll('cancelled', 'Google model discovery was aborted.');
      void procHandle?.stop();
    };
    deadline.addEventListener('abort', onAbort, { once: true });
    if (deadline.aborted) onAbort();

    const request = (
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      if (deadline.aborted) {
        return Promise.reject(
          new AcpRpcError(method, 'cancelled', 'Discovery aborted.'),
        );
      }
      if (closed || !procHandle) {
        return Promise.reject(
          new AcpRpcError(method, 'closed', 'Google runtime closed.'),
        );
      }
      const handle = procHandle;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new AcpRpcError(method, 'timeout', `ACP ${method} timed out.`),
          );
          void handle.stop();
        }, requestTimeoutMs);
        timer.unref?.();
        pending.set(id, { method, timer, resolve, reject });
        void handle
          .writeLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
          .catch((error: unknown) => {
            const message =
              error instanceof Error ? error.message : 'Write failed.';
            if (pending.delete(id)) {
              clearTimeout(timer);
              reject(new AcpRpcError(method, 'closed', message));
            }
            failAll('closed', message);
            void handle.stop();
          });
      });
    };

    try {
      const initResult = asRecord(
        await request('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'canopy', version: '1.0.0' },
          clientCapabilities: {},
        }),
      );
      const agentInfo = asRecord(initResult.agentInfo);
      if (agentInfo.version !== options.expectedVersion) {
        return {
          available: false,
          signIn: 'unknown',
          discovery: 'inconclusive',
          entries: [],
          skipped: [],
        };
      }

      const sessionResult = asRecord(
        await request('session/new', { cwd, mcpServers: [] }),
      );
      const sessionId =
        typeof sessionResult.sessionId === 'string'
          ? sessionResult.sessionId
          : '';
      if (!sessionId) {
        throw new AcpRpcError(
          'session/new',
          'invalid-reply',
          'Missing sessionId.',
        );
      }
      const planLabel = antigravityPlanLabelFromMeta(sessionResult._meta);
      const listed = parseListedModels(sessionResult.configOptions);
      const entries: WorkerAntigravityModelEntry[] = [];
      const skipped: WorkerAntigravityModelSkipped[] = [];

      for (const entry of listed) {
        let live: {
          model: string | undefined;
          thinkingLevels: AntigravityThinkingLevel[] | undefined;
        };
        try {
          const response = asRecord(
            await request('session/set_config_option', {
              sessionId,
              configId: 'model',
              value: entry.rawModelId,
            }),
          );
          live = parseLiveConfig(response.configOptions);
        } catch (error) {
          if (
            deadline.aborted ||
            (error instanceof AcpRpcError &&
              (error.kind === 'closed' ||
                error.kind === 'cancelled' ||
                error.kind === 'timeout'))
          ) {
            throw error;
          }
          skipped.push({
            model: entry.rawModelId,
            reason: error instanceof AcpRpcError ? error.kind : 'invalid-reply',
          });
          continue;
        }
        if (live.model !== entry.rawModelId) {
          skipped.push({ model: entry.rawModelId, reason: 'not-selected' });
          continue;
        }
        entries.push({
          ...entry,
          supportedThinkingLevels: [...(live.thinkingLevels ?? [])],
        });
      }

      await request('session/close', { sessionId }).catch(() => undefined);

      if (entries.length === 0 && skipped.length > 0) {
        return {
          available: false,
          signIn: 'connected',
          discovery: 'inconclusive',
          entries: [],
          skipped,
          ...(planLabel ? { planLabel } : {}),
        };
      }

      return {
        available: entries.length > 0,
        signIn: 'connected',
        discovery: 'ready',
        entries,
        skipped,
        ...(planLabel ? { planLabel } : {}),
      };
    } finally {
      deadline.removeEventListener('abort', onAbort);
    }
  } catch (error) {
    const requiresAuth =
      error instanceof AcpRpcError &&
      error.method === 'session/new' &&
      error.rpcCode === -32000;
    if (requiresAuth) {
      return {
        available: false,
        signIn: 'required',
        discovery: 'inconclusive',
        entries: [],
        skipped: [],
      };
    }
    const transient =
      deadline.aborted ||
      (error instanceof AcpRpcError &&
        (error.kind === 'timeout' || error.kind === 'cancelled'));
    return {
      available: false,
      signIn: 'unknown',
      discovery: 'inconclusive',
      entries: [],
      skipped: [],
      ...(transient ? { transientFailure: true } : {}),
    };
  } finally {
    // Always await full process-tree teardown (including surviving descendants)
    // BEFORE attempting to remove the disposable profile directory.
    if (procHandle) {
      await procHandle.stop().catch(() => undefined);
    }
    if (profileCreated) {
      const removeDir =
        options.removeProfileDir ??
        ((dir: string): Promise<void> =>
          rm(dir, { recursive: true, force: true }));
      await removeDiscoveryProfileDir(
        profileDir,
        removeDir,
        options.onCleanupError,
      );
    }
  }
}

export interface AntigravityModelsDiscoveryHostOptions {
  readonly dataRoot: string;
  readonly version: string;
  readonly platform: string;
  readonly readConnectionEnabled: () => Promise<boolean | undefined>;
  readonly resolveExecutable: (
    signal: AbortSignal,
    execution?: CanopyHostExecution,
  ) => Promise<string>;
  readonly windowsDenyCommand?: string;
  readonly executionProcesses?: PlatformExecutionProcessServices;
  readonly killProcessTree?: (
    request: PlatformKillTreeRequest,
  ) => Promise<PlatformKillTreeResult>;
  readonly onCleanupError?: (error: unknown, profileDir: string) => void;
  readonly probe?: (
    signal: AbortSignal,
    execution?: CanopyHostExecution,
  ) => Promise<WorkerAntigravityModelsDiscoverResult>;
}

/**
 * Daemon-side Antigravity model catalog discovery coordinator. Runs
 * preference checks, executable resolution/verification, and isolated ACP
 * discovery under a single overall budget signal without touching
 * `<dataRoot>/antigravity`.
 */
export function createAntigravityModelsDiscoveryHost(
  options: AntigravityModelsDiscoveryHostOptions,
): (
  signal: AbortSignal,
  execution?: CanopyHostExecution,
) => Promise<WorkerAntigravityModelsDiscoverResult> {
  const { platform } = options;
  return async (signal, execution) => {
    const budget = signal;
    if (budget.aborted) {
      return {
        available: false,
        signIn: 'unknown',
        discovery: 'inconclusive',
        entries: [],
        skipped: [],
        transientFailure: true,
      };
    }
    const enabled = await options.readConnectionEnabled();
    if (budget.aborted) {
      return {
        available: false,
        signIn: 'unknown',
        discovery: 'inconclusive',
        entries: [],
        skipped: [],
        transientFailure: true,
      };
    }
    if (enabled !== true) {
      return {
        available: false,
        signIn: 'unknown',
        discovery: enabled === undefined ? 'inconclusive' : 'disabled',
        entries: [],
        skipped: [],
      };
    }
    if (options.probe) {
      return options.probe(budget, execution);
    }
    let executable: string;
    try {
      executable = await options.resolveExecutable(budget, execution);
    } catch {
      return {
        available: false,
        signIn: 'unknown',
        discovery: 'inconclusive',
        entries: [],
        skipped: [],
        ...(budget.aborted ? { transientFailure: true } : {}),
      };
    }
    if (budget.aborted) {
      return {
        available: false,
        signIn: 'unknown',
        discovery: 'inconclusive',
        entries: [],
        skipped: [],
        transientFailure: true,
      };
    }
    const discoveryEnv = mergeTrustedAntigravityDiscoveryEnv(
      process.env,
      execution?.childEnvironment,
      platform,
    );
    return discoverAntigravityModelsOverAcp({
      executable,
      expectedVersion: options.version,
      dataRoot: options.dataRoot,
      platform,
      signal: budget,
      env: discoveryEnv,
      ...(options.windowsDenyCommand !== undefined
        ? { windowsDenyCommand: options.windowsDenyCommand }
        : {}),
      ...(options.executionProcesses !== undefined
        ? { executionProcesses: options.executionProcesses }
        : {}),
      ...(options.killProcessTree !== undefined
        ? { killProcessTree: options.killProcessTree }
        : {}),
      ...(options.onCleanupError !== undefined
        ? { onCleanupError: options.onCleanupError }
        : {}),
    });
  };
}
