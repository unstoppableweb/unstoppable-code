import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import { claudePlaceEnvironment } from '@canopy/core-platform/claude-place';
import type { DaemonParentGrant } from './delegated-child-payment';
import type { DaemonChildHarness } from './delegated-child-policy';

export type DaemonChildSessions = (
  harness: DaemonChildHarness,
  sessionId: string,
  cwd: string,
  turnRunId?: string,
) => Promise<boolean>;

type Environment = Readonly<Record<string, string | undefined>>;

export function childSessionEnvironment(
  own: Environment,
  grant:
    | Pick<DaemonParentGrant, 'claudeFolder' | 'delegateClaudeFolder'>
    | undefined,
): Environment {
  const folder = grant?.claudeFolder?.path ?? grant?.delegateClaudeFolder;
  return folder === undefined
    ? own
    : { ...own, ...claudePlaceEnvironment(folder) };
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROLLOUT_DEPTH = 3;

const MISSING = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

function unlessMissing<T>(unread: Error[], missing: T): (error: unknown) => T {
  return (error) => {
    if (!isErrnoException(error) || !MISSING.has(error.code ?? ''))
      unread.push(
        error instanceof Error ? error : new Error('A session was unreadable.'),
      );
    return missing;
  };
}

const holdsText = (path: string, unread: Error[]): Promise<boolean> =>
  stat(path).then(
    (found) => found.isFile() && found.size > 0,
    unlessMissing(unread, false),
  );

const entriesOf = (directory: string, unread: Error[]): Promise<Dirent[]> =>
  readdir(directory, { withFileTypes: true }).catch(
    unlessMissing<Dirent[]>(unread, []),
  );

async function hasRollout(
  directory: string,
  suffix: string,
  unread: Error[],
  depth = ROLLOUT_DEPTH,
): Promise<boolean> {
  const entries = await entriesOf(directory, unread);
  for (const entry of entries)
    if (
      entry.isFile() &&
      entry.name.startsWith('rollout-') &&
      entry.name.endsWith(suffix) &&
      (await holdsText(join(directory, entry.name), unread))
    )
      return true;
  if (depth === 0) return false;
  const days = entries
    .filter((entry) => entry.isDirectory() && /^\d{2,4}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const day of days)
    if (await hasRollout(join(directory, day), suffix, unread, depth - 1))
      return true;
  return false;
}

export function createDaemonChildSessions(
  environment: (
    turnRunId?: string,
  ) => Readonly<Record<string, string | undefined>>,
  os: NodeJS.Platform = process.platform,
): DaemonChildSessions {
  const find = async (
    harness: DaemonChildHarness,
    sessionId: string,
    cwd: string,
    unread: Error[],
    turnRunId: string | undefined,
  ): Promise<boolean> => {
    const env = environment(turnRunId);
    if (harness === 'codex') {
      const home = resolveCodexHomeFromEnvironment({ environment: env, os });
      if (!home) throw new Error('The Codex home is unclear.');
      return hasRollout(join(home, 'sessions'), `-${sessionId}.jsonl`, unread);
    }
    const { claudeSessionFiles } = await import('./chat-transfer-history');
    for (const file of await claudeSessionFiles(env, cwd, sessionId))
      if (await holdsText(file, unread)) return true;
    return false;
  };
  return async (harness, sessionId, cwd, turnRunId) => {
    if (!SESSION_ID.test(sessionId)) return false;
    const unread: Error[] = [];
    if (await find(harness, sessionId, cwd, unread, turnRunId)) return true;
    const [failed] = unread;
    if (failed) throw failed;
    return false;
  };
}
