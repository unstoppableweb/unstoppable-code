import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  claudePlaceName,
  claudePlaceOf,
  movedClaudeHome,
} from '@canopy/core-platform/claude-place';
import type { CoreProviderAuthStatus } from '@canopy/protocol/canopy-core';

export interface DaemonClaudeFolder {
  readonly path: string;
  readonly identity: string;
  readonly status?: CoreProviderAuthStatus;
  holds(): Promise<boolean>;
}

export type DaemonClaudeFolderRefusal = 'folder_unread' | 'folder_signed_out';

export const CLAUDE_FOLDER_UNREAD =
  "This message wasn't sent, because the folder in CLAUDE_CONFIG_DIR or HOME can't be read or was replaced. Check the folder, then send it again.";
export const CLAUDE_FOLDER_CHANGED =
  "This message wasn't sent, because CLAUDE_CONFIG_DIR or HOME changed while it was starting. Send it again.";

const namedInSettings = new WeakSet<DaemonClaudeFolder>();

export const claudeFolderInSettings = (
  saved: Readonly<Record<string, string>>,
): string | undefined => {
  const configDir = Object.entries(saved)
    .find(([name]) => name.toUpperCase() === 'CLAUDE_CONFIG_DIR')?.[1]
    ?.trim();
  const home = movedClaudeHome(saved);
  return claudePlaceName({
    ...(home !== undefined && { home }),
    ...(configDir && { configDir }),
  });
};

export function isNamedInSettings(folder: string, inSettings: string): boolean {
  const [used, saved] = [folder, inSettings].map(claudePlaceOf);
  return (
    used?.home === saved?.home &&
    (saved?.configDir === undefined || used?.configDir === saved.configDir)
  );
}

export async function claudeFolderProblem(
  folder: DaemonClaudeFolder | undefined,
  inSettings: string | undefined,
): Promise<string | undefined> {
  if (
    inSettings !== undefined &&
    !(folder && isNamedInSettings(folder.path, inSettings))
  )
    return CLAUDE_FOLDER_CHANGED;
  if (!folder) return undefined;
  if (inSettings !== undefined) namedInSettings.add(folder);
  else if (
    namedInSettings.has(folder) ||
    claudePlaceOf(folder.path).home !== undefined
  )
    return CLAUDE_FOLDER_CHANGED;
  return (await folder.holds()) ? undefined : CLAUDE_FOLDER_UNREAD;
}

export interface DaemonClaudeFolders {
  open(
    folder: string,
    needsLogin: boolean,
    signal?: AbortSignal,
  ): Promise<DaemonClaudeFolder | DaemonClaudeFolderRefusal>;
  statusOf(folder: string): CoreProviderAuthStatus | undefined;
}

const STATUS_FRESH_MS = 60_000;

const usable = (folder: string): boolean =>
  path.isAbsolute(folder) &&
  folder === folder.trim() &&
  path.normalize(folder) === folder;

async function identityOf(folder: string): Promise<string | undefined> {
  try {
    const [real, info] = await Promise.all([
      realpath(folder),
      stat(folder, { bigint: true }),
      access(folder, constants.R_OK | constants.X_OK),
    ]);
    return info.isDirectory()
      ? JSON.stringify([real, String(info.dev), String(info.ino)])
      : undefined;
  } catch {
    return undefined;
  }
}

export function createDaemonClaudeFolders(options: {
  readonly probe: (
    folder: string,
    signal?: AbortSignal,
  ) => Promise<CoreProviderAuthStatus>;
  readonly now?: () => number;
}): DaemonClaudeFolders {
  const { probe, now = Date.now } = options;
  const known = new Map<
    string,
    { readonly status: CoreProviderAuthStatus; readonly at: number }
  >();
  const reading = new Set<string>();

  const read = async (
    folder: string,
    signal?: AbortSignal,
  ): Promise<CoreProviderAuthStatus | undefined> => {
    try {
      const status = await probe(folder, signal);
      if (status.probeFailed !== true) known.set(folder, { status, at: now() });
      return status;
    } catch {
      return undefined;
    }
  };

  return {
    async open(folder, needsLogin, signal) {
      const { home, configDir } = claudePlaceOf(folder);
      const places = [home, configDir].filter((each) => each !== undefined);
      if (!places.every(usable)) return 'folder_unread';
      const readPlace = async (): Promise<string | undefined> => {
        const read = await Promise.all(places.map(identityOf));
        return read.includes(undefined) ? undefined : read.join('\n');
      };
      const identity = await readPlace();
      if (identity === undefined) return 'folder_unread';
      const status = needsLogin ? await read(folder, signal) : undefined;
      if (needsLogin && (!status || status.probeFailed === true))
        return 'folder_unread';
      if (status && !status.authenticated) return 'folder_signed_out';
      const holds = async (): Promise<boolean> =>
        (await readPlace()) === identity;
      if (!(await holds())) return 'folder_unread';
      return { path: folder, identity, ...(status && { status }), holds };
    },
    statusOf(folder) {
      const last = known.get(folder);
      if (
        (!last || now() - last.at > STATUS_FRESH_MS) &&
        !reading.has(folder)
      ) {
        reading.add(folder);
        void read(folder).finally(() => reading.delete(folder));
      }
      return last?.status;
    },
  };
}
