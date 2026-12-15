import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { userChildEnvironment } from './child-environment';
import type {
  UserEnvironmentPort,
  UserEnvironmentReason,
  UserEnvironmentStatus,
} from './types';

/** How long a probe waits for an in-flight capture before using the fallback. */
export const MCP_PROBE_READY_MS = 5_000;

/** How long the command lookup may walk the user's PATH. */
export const MCP_PROBE_LOOKUP_MS = 5_000;

const PINNED_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const LOOKUP_TIMED_OUT_HINT = 'Searching your PATH timed out.';

/** The file checks the lookup makes; injected by tests. */
export interface McpProbeFileSystem {
  stat(path: string): Promise<{ isFile(): boolean }>;
  access(path: string, mode: number): Promise<void>;
}

const HOST_FILE_SYSTEM: McpProbeFileSystem = { stat, access };

const REASON_PHRASES: Readonly<Record<UserEnvironmentReason, string>> = {
  timeout: 'it timed out',
  exit: "your shell didn't report it",
  no_marker: "your shell didn't report it",
  invalid: "your shell didn't report it",
  spawn_failed: "your shell didn't report it",
  too_large: 'your shell printed too much',
  shell_invalid: "your login shell isn't a standard shell",
  registry_unreadable: "the registry couldn't be read",
};

/** [SEC] A fixed sentence per closed reason code; never raw error text. */
export function userEnvironmentHint(
  status: UserEnvironmentStatus,
): string | undefined {
  if (status.state === 'pending')
    return 'Your PATH is still being read, so the default PATH was used.';
  if (status.state !== 'fallback' || status.reason === undefined)
    return undefined;
  return `Your PATH couldn't be read (${REASON_PHRASES[status.reason]}), so the default PATH was used.`;
}

/**
 * Whether `name` is an executable file on `path`: the same candidates as
 * `findExecutableOnPath` (absolute directories only; on Windows each pinned
 * PATHEXT extension when the name has none, and no execute bit), checked
 * one at a time with asynchronous calls so a slow or hung mount never blocks
 * the daemon's thread. `'timeout'` when the deadline passes first; the walk
 * then stops, so a hung directory holds at most one pool thread.
 */
async function lookupOnPath(
  name: string,
  options: {
    readonly os: PlatformOperatingSystem;
    readonly path: readonly string[];
    readonly fileSystem: McpProbeFileSystem;
    readonly deadlineMs: number;
  },
): Promise<boolean | 'timeout'> {
  const { os, fileSystem } = options;
  const paths = os === 'win32' ? win32 : posix;
  const extensions =
    os === 'win32' && paths.extname(name).length === 0
      ? PINNED_PATHEXT.split(';')
      : [''];
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(
      () => {
        expired = true;
        resolve('timeout');
      },
      Math.max(0, options.deadlineMs),
    );
    timer.unref?.();
  });
  const walk = async (): Promise<boolean> => {
    for (const directory of options.path) {
      if (!paths.isAbsolute(directory)) continue;
      for (const extension of extensions) {
        if (expired) return false;
        const candidate = paths.join(directory, name + extension);
        try {
          const isFile = (await fileSystem.stat(candidate)).isFile();
          // The reply may already be the timeout: start no new check.
          if (expired) return false;
          if (!isFile) continue;
          if (os !== 'win32')
            await fileSystem.access(candidate, constants.X_OK);
          return true;
        } catch {
          // Missing, unreadable or not executable: try the next candidate.
        }
      }
    }
    return false;
  };
  try {
    return await Promise.race([walk(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Structurally the core-runtime McpProbeUserEnvironment option. */
export interface McpProbeUserEnvironmentPort {
  findCommand(
    command: string,
  ): Promise<{ readonly found: boolean; readonly hint?: string }>;
  serverEnvironment(
    serverEnv: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>>;
}

/**
 * The MCP probe's view of the user environment: an in-process lookup of the
 * bare command on the resolved PATH (no `which`/`where` child, so no
 * PATH-resolved lookup binary) with the pinned PATHEXT, and the server's
 * spawn env from the allowlist. Test connection is the user's explicit
 * recheck, so it asks for a (rate-limited) refresh.
 */
export function userEnvironmentMcpProbe(options: {
  readonly os: PlatformOperatingSystem;
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly environment: UserEnvironmentPort;
  readonly username?: string;
  /** Tests only: the lookup's file checks and deadline. */
  readonly fileSystem?: McpProbeFileSystem;
  readonly lookupDeadlineMs?: number;
}): McpProbeUserEnvironmentPort {
  const { os, daemonEnv, environment } = options;
  return {
    async findCommand(command) {
      const user = await environment.ready(MCP_PROBE_READY_MS);
      const found = await lookupOnPath(command, {
        os,
        path: user.path,
        fileSystem: options.fileSystem ?? HOST_FILE_SYSTEM,
        deadlineMs: options.lookupDeadlineMs ?? MCP_PROBE_LOOKUP_MS,
      });
      if (found === 'timeout')
        return { found: false, hint: LOOKUP_TIMED_OUT_HINT };
      const hint = found ? undefined : userEnvironmentHint(user.status);
      return hint === undefined ? { found } : { found, hint };
    },
    async serverEnvironment(serverEnv) {
      const user = await environment.ready(MCP_PROBE_READY_MS, {
        refresh: true,
      });
      return userChildEnvironment({
        os,
        daemonEnv,
        user,
        ...(options.username === undefined
          ? {}
          : { username: options.username }),
        configured: serverEnv,
      });
    },
  };
}
