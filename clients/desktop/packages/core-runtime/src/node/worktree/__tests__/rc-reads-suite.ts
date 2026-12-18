import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
  CORE_WORKTREE_READ_QUERY_DEFINITIONS,
  CoreWorktreeActivityFullOutputReadParamsSchema,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  readActivityOutputTail,
  resolveActivityOutputPath,
} from '../activity-full-output';
import {
  CORE_WORKTREE_ACTIVITY_OPERATIONS,
  createCoreWorktreeActivityModule,
  type CoreWorktreeActivityHost,
} from '../daemon-worktree-activity';
import { CORE_WORKTREE_READ_OPERATIONS } from '../daemon-worktree-reads';
import {
  createWorktreeSlashCommandsReader,
  projectSlashCommandDiscovery,
} from '../worktree-slash-commands';

// CAN-8398 M1: the two Remote Control reads core-daemon now serves,
// `activity:read-full-output` and `editor:list-slash-commands`.

const context = {
  signal: new AbortController().signal,
} as CanopyHandlerContext;

/** This host's operating system, as the platform boundary names it. */
const host: { readonly os: 'darwin' | 'linux' | 'win32' } = {
  os:
    process.platform === 'win32' || process.platform === 'darwin'
      ? process.platform
      : 'linux',
};

/** The daemon's host: its own temp folders only, as worktree-activity.ts. */
const daemonHost: CoreWorktreeActivityHost = {
  listActivityEntities: () => Promise.resolve([]),
  readWorkflowRun: () => Promise.resolve(null),
  readWorkflowAgentTranscript: () => Promise.resolve(null),
  readFullOutput: async ({ outputFile }) =>
    readActivityOutputTail(
      (await resolveActivityOutputPath(outputFile, null)).path,
      host,
    ),
};

function fullOutputHandler(
  host: CoreWorktreeActivityHost = daemonHost,
): (params: unknown, context: CanopyHandlerContext) => Promise<unknown> {
  const handler =
    createCoreWorktreeActivityModule(host).handlers.queries[
      'core.worktree.activityFullOutput.read'
    ];
  if (!handler)
    throw new Error('core.worktree.activityFullOutput.read unserved');
  return handler as (
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<unknown>;
}

async function refusal(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (error) {
    if (error instanceof CanopyOperationError) return error.payload.kind;
    throw error;
  }
  throw new Error('expected a refusal');
}

/** Registered from a desktop golden: the jest golden layer is at its cap. */
export function registerRcReadsSuite(): void {
  describe('core.worktree.activityFullOutput.read (CAN-8398)', () => {
    let dir: string;
    let outside: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'can8398-output-'));
      outside = await mkdtemp(join(process.cwd(), '.can8398-outside-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });

    it('is a peer-granted activity query the daemon advertises', () => {
      expect(CORE_WORKTREE_ACTIVITY_OPERATIONS).toContain(
        'core.worktree.activityFullOutput.read',
      );
      expect(
        CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
          'core.worktree.activityFullOutput.read'
        ].requiredGrants,
      ).toEqual(['core.worktree.read', 'core.worktree.activity.read']);
      const advertised = Object.keys(
        createCoreWorktreeActivityModule(daemonHost).definitions.queries,
      );
      expect(advertised).toContain('core.worktree.activityFullOutput.read');
    });

    it('takes no local flag from its caller', () => {
      // Security: only main knows whether its caller is this computer's window.
      expect(
        CoreWorktreeActivityFullOutputReadParamsSchema.safeParse({
          outputFile: join(dir, 'out.log'),
          local: true,
        }).success,
      ).toBe(false);
    });

    it('answers the tail of a temp-folder file as main read it', async () => {
      const file = join(dir, 'task.output');
      await writeFile(file, 'one\r\ntwo\nthree\n');
      await expect(
        fullOutputHandler()({ outputFile: file }, context),
      ).resolves.toEqual({ lines: ['one', 'two', 'three'], truncated: false });
    });

    it('keeps the newest 5,000 lines and says earlier ones were left out', async () => {
      const file = join(dir, 'long.output');
      const lines = Array.from({ length: 5003 }, (_, index) => `line ${index}`);
      await writeFile(file, `${lines.join('\n')}\n`);
      const answer = (await fullOutputHandler()(
        { outputFile: file },
        context,
      )) as {
        lines: string[];
        truncated: boolean;
      };
      expect(answer.truncated).toBe(true);
      expect(answer.lines).toHaveLength(5000);
      expect(answer.lines[0]).toBe('line 3');
    });

    it('reads a missing file as no lines', async () => {
      await expect(
        fullOutputHandler()({ outputFile: join(dir, 'gone.output') }, context),
      ).resolves.toEqual({ lines: [], truncated: false });
    });

    // CAN-10368: macOS's own temp folder sits behind a link (/var is
    // /private/var), and a missing file kept that path, so its read was
    // refused. A missing file is compared by its real folder; links out of
    // the temp folders, or that lead nowhere, stay refused.
    (process.platform === 'win32' ? it.skip : it)(
      'reads a missing file in a temp folder reached through a link as no lines',
      async () => {
        const via = join(outside, 'via');
        await symlink(dir, via);
        await expect(
          fullOutputHandler()(
            { outputFile: join(via, 'nested', 'gone.output') },
            context,
          ),
        ).resolves.toEqual({ lines: [], truncated: false });
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'refuses a missing file under a link out of the temp folders, and a link that leads nowhere',
      async () => {
        await symlink(outside, join(dir, 'escape'));
        await symlink(join(outside, 'later.txt'), join(dir, 'dangling.output'));
        for (const outputFile of [
          join(dir, 'escape', 'gone.output'),
          join(dir, 'escape', 'nested', 'gone.output'),
          join(dir, 'dangling.output'),
        ])
          await expect(
            refusal(fullOutputHandler()({ outputFile }, context)),
          ).resolves.toBe('invalid_argument');
      },
    );

    // The poller opens the path as written: `link/..` is the link target's
    // parent there, not the temp folder the text names (CAN-10368 review).
    (process.platform === 'win32' ? it.skip : it)(
      'refuses a missing name that steps back out of a link with ..',
      async () => {
        await mkdir(join(outside, 'inner'));
        await symlink(join(outside, 'inner'), join(dir, 'linked'));
        await expect(
          refusal(
            fullOutputHandler()(
              { outputFile: `${join(dir, 'linked')}/../gone.output` },
              context,
            ),
          ),
        ).resolves.toBe('invalid_argument');
      },
    );

    // CAN-10386: the file opens only below a folder no one else can swap, as
    // the file checked, so a swap after the path check is never followed.
    // The Claude CLI's own layout reads: a 0700 folder of this user's under
    // the shared, sticky /tmp, with 0755 folders of this user's below it.
    (process.platform === 'win32' ? it.skip : it)(
      "reads the Claude CLI's layout under /tmp: a private folder, then open ones",
      async () => {
        const own = await mkdtemp(join('/tmp', 'can10386-claude-'));
        try {
          const tasks = join(own, 'project', 'session', 'tasks');
          await mkdir(tasks, { recursive: true, mode: 0o755 });
          await chmod(join(own, 'project'), 0o755);
          await writeFile(join(tasks, 'task.output'), 'one\ntwo\n');
          await expect(
            fullOutputHandler()(
              { outputFile: join(tasks, 'task.output') },
              context,
            ),
          ).resolves.toEqual({ lines: ['one', 'two'], truncated: false });
        } finally {
          await rm(own, { recursive: true, force: true });
        }
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'refuses a file in a folder under /tmp that others can write',
      async () => {
        const shared = await mkdtemp(join('/tmp', 'can10386-shared-'));
        try {
          await chmod(shared, 0o777);
          await writeFile(join(shared, 'task.output'), 'secret\n');
          await expect(
            refusal(
              fullOutputHandler()(
                { outputFile: join(shared, 'task.output') },
                context,
              ),
            ),
          ).resolves.toBe('invalid_argument');
        } finally {
          await rm(shared, { recursive: true, force: true });
        }
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'refuses a folder or a file swapped for a link after the path check',
      async () => {
        await writeFile(join(outside, 'task.output'), 'secret\n');
        const tasks = join(dir, 'tasks');
        await mkdir(tasks);
        const file = join(tasks, 'task.output');
        await writeFile(file, 'mine\n');
        // The folder: checked, then swapped for a link out.
        const checked = await resolveActivityOutputPath(file, null);
        await rename(tasks, join(dir, 'tasks-before'));
        await symlink(outside, tasks);
        await expect(
          readActivityOutputTail(checked.path, host),
        ).rejects.toThrow('outputFile must be under a temp directory');
        // The file: checked, then swapped for a link out.
        await rm(tasks);
        await rename(join(dir, 'tasks-before'), tasks);
        const again = await resolveActivityOutputPath(file, null);
        await rm(file);
        await symlink(join(outside, 'task.output'), file);
        await expect(readActivityOutputTail(again.path, host)).rejects.toThrow(
          'outputFile must be under a temp directory',
        );
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'refuses a folder swapped for a link that leads nowhere after the path check',
      async () => {
        const tasks = join(dir, 'tasks');
        await mkdir(tasks);
        await writeFile(join(tasks, 'task.output'), 'mine\n');
        const checked = await resolveActivityOutputPath(
          join(tasks, 'task.output'),
          null,
        );
        await rm(tasks, { recursive: true });
        await symlink(join(dir, 'gone'), tasks);
        await expect(
          readActivityOutputTail(checked.path, host),
        ).rejects.toThrow('outputFile must be under a temp directory');
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'refuses a folder replaced by a file after the path check',
      async () => {
        const tasks = join(dir, 'tasks');
        await mkdir(tasks);
        await writeFile(join(tasks, 'task.output'), 'mine\n');
        const checked = await resolveActivityOutputPath(
          join(tasks, 'task.output'),
          null,
        );
        await rm(tasks, { recursive: true });
        await writeFile(tasks, 'a file now\n');
        await expect(
          readActivityOutputTail(checked.path, host),
        ).rejects.toThrow('outputFile must be under a temp directory');
      },
    );

    // An unchanged file of this user's it can't read is an ordinary failed
    // read, not a path refusal (CAN-10386). Root reads it anyway.
    (process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it)(
      "answers no lines for a file of this user's it can't read",
      async () => {
        const file = join(dir, 'locked.output');
        await writeFile(file, 'locked\n');
        await chmod(file, 0o000);
        await expect(
          fullOutputHandler()({ outputFile: file }, context),
        ).resolves.toEqual({ lines: [], truncated: false });
      },
    );

    it('refuses a path outside its own temp folders', async () => {
      const file = join(outside, 'secret.txt');
      await writeFile(file, 'secret\n');
      await expect(
        refusal(fullOutputHandler()({ outputFile: file }, context)),
      ).resolves.toBe('invalid_argument');
    });

    it('refuses a temp path that climbs out with ..', async () => {
      await writeFile(join(outside, 'secret.txt'), 'secret\n');
      const climbing = join(dir, '..', '..', outside, 'secret.txt');
      await expect(
        refusal(fullOutputHandler()({ outputFile: climbing }, context)),
      ).resolves.toBe('invalid_argument');
    });

    it('refuses a NUL in the path', async () => {
      await expect(
        refusal(fullOutputHandler()({ outputFile: `${dir}/a\0b` }, context)),
      ).resolves.toBe('invalid_argument');
    });

    it('never admits a Claude folder outside the temp folders on the daemon', async () => {
      // Main passes its CLAUDE_CODE_TMPDIR folder for a local window only; the
      // daemon passes none.
      await expect(
        resolveActivityOutputPath(join(outside, 'claude-1', 'x.output'), null),
      ).rejects.toThrow('outputFile must be under a temp directory');
    });

    it('refuses as unserved on a host without the reader', async () => {
      const withoutReader: CoreWorktreeActivityHost = { ...daemonHost };
      delete withoutReader.readFullOutput;
      await expect(
        refusal(
          fullOutputHandler(withoutReader)(
            { outputFile: join(dir, 'x.output') },
            context,
          ),
        ),
      ).resolves.toBe('capability_unavailable');
    });
  });

  describe('core.worktree.slashCommands.list (CAN-8398)', () => {
    let dataRoot: string;
    const worktreeUuid = '11111111-1111-4111-8111-111111111111';

    async function seed(row: Record<string, unknown>): Promise<void> {
      const workspaces = join(dataRoot, 'workspaces');
      await mkdir(join(workspaces, 'proj-1'), { recursive: true });
      await writeFile(
        join(workspaces, 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: 'proj-1',
              name: 'proj-1',
              color: '#000000',
              order: 0,
              type: 'single-repo',
            },
          ],
        }),
      );
      await writeFile(
        join(workspaces, 'proj-1', 'worktrees.json'),
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              uuid: worktreeUuid,
              displayName: 'wt-1',
              storageKey: 'wt-1',
              branchName: 'feat/test',
              createdAt: '2026-12-01T00:00:00.000Z',
              ...row,
            },
          ],
        }),
      );
    }

    beforeEach(async () => {
      dataRoot = await mkdtemp(join(tmpdir(), 'can8398-slash-'));
    });
    afterEach(async () => {
      await rm(dataRoot, { recursive: true, force: true });
    });

    it('is a worktree read beside the effective read', () => {
      expect(CORE_WORKTREE_READ_OPERATIONS).toContain(
        'core.worktree.slashCommands.list',
      );
      expect(
        CORE_WORKTREE_READ_QUERY_DEFINITIONS['core.worktree.slashCommands.list']
          .requiredGrants,
      ).toEqual(['core.worktree.read']);
    });

    it('answers the saved discovery by uuid or storage key', async () => {
      await seed({
        discovery: {
          providerType: 'claude',
          discoveredAt: '2026-12-01T00:00:00.000Z',
          mcpServers: [],
          slashCommands: [
            { name: 'review', description: 'Review the diff' },
            {
              name: 'plan',
              description: 'Plan it',
              displayName: 'Plan',
              insertText: '/plan ',
              argumentHint: '<goal>',
            },
            { description: 'no name' },
          ],
        },
      });
      const read = createWorktreeSlashCommandsReader({ dataRoot });
      const expected = {
        discovered: true,
        providerType: 'claude',
        commands: [
          { name: 'review', description: 'Review the diff' },
          {
            name: 'plan',
            description: 'Plan it',
            displayName: 'Plan',
            insertText: '/plan ',
          },
        ],
      };
      await expect(
        read({ workspaceId: 'proj-1', worktreeId: worktreeUuid }),
      ).resolves.toEqual(expected);
      await expect(
        read({ workspaceId: 'proj-1', worktreeId: 'wt-1' }),
      ).resolves.toEqual(expected);
    });

    it('answers nothing saved for an undiscovered, unknown or missing worktree', async () => {
      await seed({});
      const read = createWorktreeSlashCommandsReader({ dataRoot });
      const none = { discovered: false, commands: [] };
      await expect(
        read({ workspaceId: 'proj-1', worktreeId: worktreeUuid }),
      ).resolves.toEqual(none);
      await expect(
        read({ workspaceId: 'proj-1', worktreeId: 'other' }),
      ).resolves.toEqual(none);
      await expect(
        read({ workspaceId: 'proj-2', worktreeId: worktreeUuid }),
      ).resolves.toEqual(none);
    });

    it('projects a malformed discovery as nothing saved', () => {
      expect(projectSlashCommandDiscovery(null)).toEqual({
        discovered: false,
        commands: [],
      });
      expect(projectSlashCommandDiscovery({ slashCommands: 'x' })).toEqual({
        discovered: false,
        commands: [],
      });
    });
  });
}
