import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, win32 } from 'node:path';
import type { ClaudeLaunchPlatform } from '../claude-worker-launch';

/*
 * Portable Claude workspace trust helper for the daemon Claude worker runner
 * (CAN-9909 B4 Batch 2).
 *
 * Updates the external `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`)
 * `hasCompletedOnboarding` / `projects[cwd].hasTrustDialogAccepted` entries so
 * unattended Claude PTY workers do not hang on the interactive workspace trust
 * dialog.
 *
 * Zero `process.platform` or `process.env` reads: callers supply explicit
 * `platform` and config/home directory paths. Never follows symlinks at the
 * config file path, writes mode 0600 atomically with Windows sharing-violation
 * retries, and serializes writes per resolved config path.
 *
 * Single writer protocol across processes: the daemon runner and the retained
 * Electron worker paths both call this helper, and every read-modify-rename
 * runs under an exclusive `<config>.canopy-lock` file so concurrent launches in
 * different processes cannot drop each other's trust entries.
 */

export interface EnsureClaudeWorkspaceTrustOptions {
  readonly platform: ClaudeLaunchPlatform;
  readonly configPath?: string;
  readonly claudeConfigDir?: string;
  readonly homeDir?: string;
  /**
   * The launch's cancellation: once aborted (worker Stop/cancel/timeout) the
   * helper refuses before acquiring the lock and again before writing, so a
   * cancelled worker never persists trust.
   */
  readonly signal?: AbortSignal;
}

export interface EnsureClaudeWorkspaceTrustResult {
  readonly trustedPath: string;
  readonly updated: boolean;
  /**
   * Project keys this call created (absent before). Pass them to
   * `removeClaudeWorkspaceTrust` to undo exactly this write, e.g. for a
   * per-run scratch folder that is deleted when the run ends.
   */
  readonly addedPaths: readonly string[];
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIN32_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN32_RENAME_ATTEMPTS = 5;
const WIN32_RENAME_DELAY_MS = 25;
const LOCK_SUFFIX = '.canopy-lock';
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 15;
const LOCK_ACQUIRE_TIMEOUT_MS = LOCK_STALE_MS + 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

function safeCloneOwnEntries(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function resolveClaudeConfigPath(
  options: EnsureClaudeWorkspaceTrustOptions,
): string | undefined {
  if (options.configPath && options.configPath.length > 0) {
    return options.configPath;
  }
  if (options.claudeConfigDir && options.claudeConfigDir.length > 0) {
    return join(options.claudeConfigDir, '.claude.json');
  }
  if (options.homeDir && options.homeDir.length > 0) {
    return join(options.homeDir, '.claude.json');
  }
  return undefined;
}

async function resolveTrustPath(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch {
    return resolve(cwd);
  }
}

function resolveTrustPathAliases(
  platform: ClaudeLaunchPlatform,
  cwd: string,
  trustedPath: string,
): string[] {
  if (platform !== 'win32') {
    return [trustedPath];
  }

  const paths = [resolve(cwd), trustedPath];
  for (const candidate of [...paths]) {
    paths.push(win32.normalize(candidate));
    paths.push(candidate.replace(/\\/g, '/'));
  }
  return Array.from(new Set(paths));
}

async function assertSafeConfigTarget(configPath: string): Promise<void> {
  try {
    const stats = await lstat(configPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        'Claude global config target must be a regular file, not a link or directory.',
      );
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
}

async function readClaudeConfig(
  configPath: string,
): Promise<Record<string, unknown>> {
  await assertSafeConfigTarget(configPath);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return {};
    }
    throw error;
  }

  if (raw.trim().length === 0) {
    return {};
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error('Claude global config must be a JSON object.');
  }
  return safeCloneOwnEntries(parsed);
}

async function renameWithPlatformRetry(
  tempPath: string,
  targetPath: string,
  platform: ClaudeLaunchPlatform,
  signal: AbortSignal | undefined,
): Promise<void> {
  const attempts = platform === 'win32' ? WIN32_RENAME_ATTEMPTS : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await assertSafeConfigTarget(targetPath);
      // Last cancellation point: nothing is published once this passes.
      signal?.throwIfAborted();
      await rename(tempPath, targetPath);
      return;
    } catch (error) {
      const code = errnoCode(error);
      if (
        platform !== 'win32' ||
        !code ||
        !WIN32_RETRY_CODES.has(code) ||
        attempt === attempts
      ) {
        throw error;
      }
      signal?.throwIfAborted();
      await new Promise<void>((resolveDelay) => {
        setTimeout(resolveDelay, WIN32_RENAME_DELAY_MS * attempt);
      });
    }
  }
}

async function writeClaudeConfig(
  configPath: string,
  config: Record<string, unknown>,
  platform: ClaudeLaunchPlatform,
  signal: AbortSignal | undefined,
): Promise<void> {
  const dir = dirname(configPath);
  await mkdir(dir, { recursive: true });
  await assertSafeConfigTarget(configPath);
  const tempPath = join(dir, `.claude.json.canopy-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    signal?.throwIfAborted();
    await renameWithPlatformRetry(tempPath, configPath, platform, signal);
  } catch (error) {
    // Includes aborts: the temp file never outlives a cancelled write.
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

/**
 * Cross-process exclusive lock next to the Claude config file. A lock older
 * than LOCK_STALE_MS (a crashed holder) is broken; the holder only keeps it for
 * one read-modify-rename.
 */
async function withConfigFileLock<T>(
  configPath: string,
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const lockPath = `${configPath}${LOCK_SUFFIX}`;
  const token = randomUUID();
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  await mkdir(dirname(configPath), { recursive: true });
  for (;;) {
    signal?.throwIfAborted();
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(token, 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
      } catch (statError) {
        if (errnoCode(statError) === 'ENOENT') continue;
        throw statError;
      }
      if (stale) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error('Timed out waiting for the Claude config lock.');
      }
      await delay(LOCK_POLL_MS);
    }
  }
  try {
    return await work();
  } finally {
    const held = await readFile(lockPath, 'utf8').catch(() => undefined);
    if (held === token) {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}

const trustWriteQueues = new Map<string, Promise<void>>();

function enqueueTrustWrite<T>(
  queueKey: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = trustWriteQueues.get(queueKey) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  trustWriteQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (trustWriteQueues.get(queueKey) === tail) {
      trustWriteQueues.delete(queueKey);
    }
  });
  return run;
}

export async function ensureClaudeWorkspaceTrust(
  cwd: string,
  options: EnsureClaudeWorkspaceTrustOptions,
): Promise<EnsureClaudeWorkspaceTrustResult> {
  const trustedPath = await resolveTrustPath(cwd);
  const configPath = resolveClaudeConfigPath(options);
  if (!configPath) {
    return { trustedPath, updated: false, addedPaths: [] };
  }

  const trustedPaths = resolveTrustPathAliases(
    options.platform,
    cwd,
    trustedPath,
  );
  const queueKey = resolve(configPath);

  return enqueueTrustWrite(queueKey, () =>
    withConfigFileLock(
      configPath,
      async () => {
        options.signal?.throwIfAborted();
        const config = await readClaudeConfig(configPath);
        const projects = isRecord(config.projects)
          ? safeCloneOwnEntries(config.projects)
          : {};

        const allTrusted = trustedPaths.every((candidate) => {
          if (FORBIDDEN_KEYS.has(candidate)) return false;
          const project = projects[candidate];
          return isRecord(project) && project.hasTrustDialogAccepted === true;
        });
        if (config.hasCompletedOnboarding === true && allTrusted) {
          return { trustedPath, updated: false, addedPaths: [] };
        }

        const addedPaths = trustedPaths.filter(
          (candidate) =>
            !FORBIDDEN_KEYS.has(candidate) &&
            !Object.prototype.hasOwnProperty.call(projects, candidate),
        );
        config.hasCompletedOnboarding = true;
        for (const candidate of trustedPaths) {
          if (FORBIDDEN_KEYS.has(candidate)) continue;
          const currentProject = isRecord(projects[candidate])
            ? safeCloneOwnEntries(projects[candidate])
            : {};
          projects[candidate] = {
            ...currentProject,
            hasTrustDialogAccepted: true,
          };
        }
        config.projects = projects;
        options.signal?.throwIfAborted();
        await writeClaudeConfig(
          configPath,
          config,
          options.platform,
          options.signal,
        );
        return { trustedPath, updated: true, addedPaths };
      },
      options.signal,
    ),
  );
}

/**
 * Removes project entries a previous `ensureClaudeWorkspaceTrust` added
 * (`addedPaths`), under the same per-process queue and cross-process lock.
 * Other entries and keys are left untouched; a missing config is a no-op.
 */
export async function removeClaudeWorkspaceTrust(
  addedPaths: readonly string[],
  options: Omit<EnsureClaudeWorkspaceTrustOptions, 'signal'>,
): Promise<{ readonly removed: number }> {
  const configPath = resolveClaudeConfigPath(options);
  if (!configPath || addedPaths.length === 0) return { removed: 0 };
  const queueKey = resolve(configPath);
  return enqueueTrustWrite(queueKey, () =>
    withConfigFileLock(
      configPath,
      async () => {
        const config = await readClaudeConfig(configPath);
        if (!isRecord(config.projects)) return { removed: 0 };
        const projects = safeCloneOwnEntries(config.projects);
        let removed = 0;
        for (const candidate of addedPaths) {
          if (FORBIDDEN_KEYS.has(candidate)) continue;
          if (Object.prototype.hasOwnProperty.call(projects, candidate)) {
            delete projects[candidate];
            removed += 1;
          }
        }
        if (removed === 0) return { removed: 0 };
        config.projects = projects;
        await writeClaudeConfig(
          configPath,
          config,
          options.platform,
          undefined,
        );
        return { removed };
      },
      undefined,
    ),
  );
}
