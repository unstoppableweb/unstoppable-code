import { readlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { StepCommands } from '@canopy/core-runtime/node/agent/agent-settings';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readAllCodexBackgroundTerminalPages } from './background-work-registry';
import type {
  CodexAppServerConnection,
  CodexAppServerConnectionOwner,
} from './connection';
import type { JsonValue } from './generated/serde_json/JsonValue';
import type { ThreadItem } from './generated/v2/ThreadItem';
import type { CodexThreadPermissions } from './thread-opening';

const FULL_ACCESS = ':danger-full-access';
const NAMESPACE = /^pid:\[\d+\]$/;
const ASK_NAMESPACE = ['readlink', '/proc/self/ns/pid'];
const ASK_TIMEOUT_MS = 10_000;

const LEAVES_NOTHING_RUNNING: ReadonlySet<string> = new Set<ThreadItem['type']>(
  [
    'userMessage',
    'hookPrompt',
    'agentMessage',
    'functionCallOutput',
    'plan',
    'reasoning',
    'fileChange',
    'dynamicToolCall',
    'webSearch',
    'imageView',
    'sleep',
    'enteredReviewMode',
    'exitedReviewMode',
    'contextCompaction',
  ],
);

export interface CodexConfinedWrites {
  readonly folder: string;
  readonly pid: number;
  readonly contained: boolean;
}

export type EndCodexConfinedWrites = (commands: StepCommands) => Promise<void>;

export type NoteCodexConfinedWrites = (
  writes: CodexConfinedWrites,
) => Promise<EndCodexConfinedWrites>;

export class CodexConfinedWritesError extends Error {
  declare readonly cause?: unknown;

  constructor(cause?: unknown) {
    super(
      "Couldn't save which agent settings this folder has, so nothing was started in it. Try again.",
    );
    this.name = 'CodexConfinedWritesError';
    this.cause = cause;
  }
}

interface ThreadPlace {
  readonly cwd?: string | null;
  readonly runtimeWorkspaceRoots?: readonly string[] | null;
  readonly config?: { readonly [key in string]?: JsonValue } | null;
}

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

export function confinedWriteFolders(
  { cwd, runtimeWorkspaceRoots, config }: ThreadPlace,
  permissions: CodexThreadPermissions | null,
): string[] {
  if (!permissions) return [];
  const folders: (string | null | undefined)[] = [
    cwd,
    ...(runtimeWorkspaceRoots ?? []),
  ];
  if ('sandboxPolicy' in permissions) {
    const { sandboxPolicy } = permissions;
    if (sandboxPolicy.type !== 'workspaceWrite') return [];
    folders.push(...sandboxPolicy.writableRoots);
  } else {
    const name = permissions.permissions;
    if (name === FULL_ACCESS) return [];
    const profile =
      field(config?.permissions, name) ?? config?.[`permissions.${name}`];
    const filesystem = field(profile, 'filesystem');
    if (isRecord(filesystem))
      for (const [path, access] of Object.entries(filesystem))
        if (access === 'write' && !path.includes('*')) folders.push(path);
  }
  return [
    ...new Set(
      folders.filter(
        (folder): folder is string => !!folder && isAbsolute(folder),
      ),
    ),
  ];
}

type Connection = Pick<CodexAppServerConnection, 'request' | 'livePid'>;

async function hasOwnNamespace(
  connection: Connection,
  owner: CodexAppServerConnectionOwner,
  pid: number,
): Promise<boolean> {
  if (hostOperatingSystem() !== 'linux') return false;
  try {
    const answer: unknown = await connection.request(
      'command/exec',
      {
        command: [...ASK_NAMESPACE],
        timeoutMs: ASK_TIMEOUT_MS,
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      },
      { owner, timeoutMs: 2 * ASK_TIMEOUT_MS },
    );
    const output = field(answer, 'stdout');
    const theirs = typeof output === 'string' ? output.trim() : '';
    return (
      field(answer, 'exitCode') === 0 &&
      NAMESPACE.test(theirs) &&
      theirs !== (await readlink(`/proc/${String(pid)}/ns/pid`))
    );
  } catch {
    return false;
  }
}

export interface OpenCodexConfinedWrites {
  turnSent(threadId: string): void;
  observe(method: string, params: unknown): void;
  end(thread?: {
    readonly threadId: string;
    readonly list: (params: { threadId: string }) => Promise<unknown>;
  }): Promise<void>;
}

export async function openCodexConfinedWrites(
  note: NoteCodexConfinedWrites | undefined,
  folders: readonly string[],
  connection: Connection,
  owner: CodexAppServerConnectionOwner,
): Promise<OpenCodexConfinedWrites | null> {
  if (!note || folders.length === 0) return null;
  const pid = connection.livePid();
  if (pid === undefined) throw new CodexConfinedWritesError();
  const contained = await hasOwnNamespace(connection, owner, pid);
  const ends: EndCodexConfinedWrites[] = [];
  let ran = false;
  let turnsOpen = 0;
  let root: string | undefined;
  let ended = false;
  const threads = new Set<string>();
  const endAll = async (commands: StepCommands): Promise<void> => {
    if (ended) return;
    ended = true;
    for (const end of ends) await end(commands).catch(() => undefined);
  };
  try {
    for (const folder of folders)
      ends.push(await note({ folder, pid, contained }));
  } catch (error) {
    await endAll('nothing ran');
    throw new CodexConfinedWritesError(error);
  }
  return {
    turnSent: (threadId) => {
      root = threadId;
      turnsOpen += 1;
    },
    observe: (method, params) => {
      if (method === 'turn/completed' && field(params, 'threadId') === root)
        turnsOpen = 0;
      if (method !== 'item/started' && method !== 'item/completed') return;
      const threadId = field(params, 'threadId');
      if (typeof threadId === 'string') threads.add(threadId);
      const type = field(field(params, 'item'), 'type');
      ran ||= typeof type !== 'string' || !LEAVES_NOTHING_RUNNING.has(type);
    },
    end: async (thread) => {
      if (ended) return;
      if (!ran && turnsOpen === 0) return endAll('nothing ran');
      if (!thread || turnsOpen > 0) return endAll('running');
      const isEmpty = async (threadId: string): Promise<boolean> =>
        (await readAllCodexBackgroundTerminalPages(thread.list, threadId))
          .length === 0;
      const lists = await Promise.all(
        [...threads.add(thread.threadId)].map((threadId) =>
          isEmpty(threadId).catch(() => false),
        ),
      );
      return endAll(lists.every(Boolean) ? 'over' : 'running');
    },
  };
}
