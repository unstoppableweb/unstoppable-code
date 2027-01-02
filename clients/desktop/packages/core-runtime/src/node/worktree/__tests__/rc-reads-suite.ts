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
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  readActivityOutputTail,
  resolveActivityOutputPath,
} from '../activity-full-output';
import {
  createCoreWorktreeActivityModule,
  type CoreWorktreeActivityHost,
} from '../daemon-worktree-activity';
import { CORE_WORKTREE_READ_OPERATIONS } from '../daemon-worktree-reads';
import { createWorktreeSlashCommandsReader } from '../worktree-slash-commands';

const context = {
  signal: new AbortController().signal,
} as CanopyHandlerContext;

const host: { readonly os: 'darwin' | 'linux' | 'win32' } = {
  os:
    process.platform === 'win32' || process.platform === 'darwin'
      ? process.platform
      : 'linux',
};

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

async function readOutput(
  outputFile: string,
  on: CoreWorktreeActivityHost = daemonHost,
): Promise<unknown> {
  const handler =
    createCoreWorktreeActivityModule(on).handlers.queries[
      'core.worktree.activityFullOutput.read'
    ];
  if (!handler) throw new Error('The output read is not served');
  return await Reflect.apply(handler, undefined, [{ outputFile }, context]);
}

const refusedAs = (kind: string): unknown => {
  const payload: unknown = expect.objectContaining({ kind });
  return expect.objectContaining({ payload });
};
const NO_LINES = { lines: [], truncated: false };
const withLinks = process.platform === 'win32' ? it.skip : it;
const withFileModes =
  process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;

export function registerRcReadsSuite(): void {
  describe('task output read by a remote client (core.worktree.activityFullOutput.read)', () => {
    let dir: string;
    let outside: string;
    let shared: string | undefined;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'task-output-'));
      outside = await mkdtemp(join(process.cwd(), '.task-output-outside-'));
      await writeFile(join(outside, 'task.output'), 'secret\n');
    });
    afterEach(async () => {
      for (const folder of [dir, outside, shared])
        if (folder) await rm(folder, { recursive: true, force: true });
      shared = undefined;
    });

    it('needs the activity grant, and a caller cannot claim to be local', () => {
      expect(
        CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
          'core.worktree.activityFullOutput.read'
        ].requiredGrants,
      ).toEqual(['core.worktree.read', 'core.worktree.activity.read']);
      expect(
        CoreWorktreeActivityFullOutputReadParamsSchema.safeParse({
          outputFile: join(dir, 'out.log'),
          local: true,
        }).success,
      ).toBe(false);
    });

    it('answers the newest 5,000 lines and says when earlier ones were left out', async () => {
      const file = join(dir, 'task.output');
      await writeFile(file, 'one\r\ntwo\nthree\n');
      expect(await readOutput(file)).toEqual({
        lines: ['one', 'two', 'three'],
        truncated: false,
      });
      const lines = Array.from({ length: 5003 }, (_, index) => `line ${index}`);
      await writeFile(file, `${lines.join('\n')}\n`);
      expect(await readOutput(file)).toEqual({
        lines: lines.slice(3),
        truncated: true,
      });
    });

    it('answers no lines for a file that is not there', async () => {
      expect(await readOutput(join(dir, 'gone.output'))).toEqual(NO_LINES);
    });

    withLinks(
      'answers no lines for a missing file in a temp folder reached through a link',
      async () => {
        await symlink(dir, join(outside, 'via'));
        expect(
          await readOutput(join(outside, 'via', 'nested', 'gone.output')),
        ).toEqual(NO_LINES);
      },
    );

    withFileModes('answers no lines for a file it cannot read', async () => {
      const file = join(dir, 'locked.output');
      await writeFile(file, 'locked\n');
      await chmod(file, 0o000);
      expect(await readOutput(file)).toEqual(NO_LINES);
    });

    it('refuses any path outside the temp folders', async () => {
      for (const path of [
        join(outside, 'task.output'),
        join(outside, 'claude-1', 'x.output'),
        `${dir}/../../${outside}/task.output`,
        join(dir, '..', '..', outside, 'task.output'),
        `${dir}/a\0b`,
      ])
        await expect(readOutput(path)).rejects.toEqual(
          refusedAs('invalid_argument'),
        );
    });

    withLinks('refuses a link that leads out of the temp folders', async () => {
      await mkdir(join(outside, 'inner'));
      await symlink(outside, join(dir, 'escape'));
      await symlink(join(outside, 'inner'), join(dir, 'inner'));
      await symlink(join(outside, 'later.txt'), join(dir, 'dangling.output'));
      for (const path of [
        'escape/task.output',
        'escape/gone.output',
        'escape/nested/gone.output',
        'inner/../gone.output',
        'dangling.output',
      ])
        await expect(readOutput(`${dir}/${path}`)).rejects.toEqual(
          refusedAs('invalid_argument'),
        );
    });

    withLinks(
      "reads the Claude CLI's folders under /tmp, but not one that others can write",
      async () => {
        shared = await mkdtemp('/tmp/task-output-');
        const tasks = join(shared, 'project', 'tasks');
        await mkdir(tasks, { recursive: true, mode: 0o755 });
        await chmod(join(shared, 'project'), 0o755);
        const file = join(tasks, 'task.output');
        await writeFile(file, 'one\ntwo\n');
        expect(await readOutput(file)).toEqual({
          lines: ['one', 'two'],
          truncated: false,
        });
        await writeFile(join(shared, 'task.output'), 'secret\n');
        await chmod(shared, 0o777);
        await expect(readOutput(join(shared, 'task.output'))).rejects.toEqual(
          refusedAs('invalid_argument'),
        );
      },
    );

    describe.each<[string, (tasks: string) => Promise<void>]>([
      [
        'its folder becomes a link out',
        async (tasks): Promise<void> => {
          await rename(tasks, `${tasks}-before`);
          await symlink(outside, tasks);
        },
      ],
      [
        'the file becomes a link out',
        async (tasks): Promise<void> => {
          await rm(join(tasks, 'task.output'));
          await symlink(
            join(outside, 'task.output'),
            join(tasks, 'task.output'),
          );
        },
      ],
      [
        'its folder becomes a link to nowhere',
        async (tasks): Promise<void> => {
          await rm(tasks, { recursive: true });
          await symlink(join(dir, 'gone'), tasks);
        },
      ],
      [
        'its folder becomes a file',
        async (tasks): Promise<void> => {
          await rm(tasks, { recursive: true });
          await writeFile(tasks, 'a file now\n');
        },
      ],
    ])('between the check and the read, when %s', (_name, swap) => {
      withLinks('refuses to read', async () => {
        const tasks = join(dir, 'tasks');
        await mkdir(tasks);
        const file = join(tasks, 'task.output');
        await writeFile(file, 'mine\n');
        const { path } = await resolveActivityOutputPath(file, null);
        await swap(tasks);
        await expect(readActivityOutputTail(path, host)).rejects.toThrow(
          'outputFile must be under a temp directory',
        );
      });
    });

    it('says so when the host cannot read output', async () => {
      const withoutReader = { ...daemonHost, readFullOutput: undefined };
      await expect(
        readOutput(join(dir, 'x.output'), withoutReader),
      ).rejects.toEqual(refusedAs('capability_unavailable'));
    });
  });

  describe('saved slash commands of a worktree (core.worktree.slashCommands.list)', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const none = { discovered: false, commands: [] };
    let dataRoot: string;

    async function commandsWith(
      discovery: unknown,
      worktreeId = uuid,
      workspaceId = 'proj-1',
    ): Promise<unknown> {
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
              uuid,
              displayName: 'wt-1',
              storageKey: 'wt-1',
              branchName: 'feat/test',
              createdAt: '2026-12-01T00:00:00.000Z',
              discovery,
            },
          ],
        }),
      );
      return createWorktreeSlashCommandsReader({ dataRoot })({
        workspaceId,
        worktreeId,
      });
    }

    beforeEach(async () => {
      dataRoot = await mkdtemp(join(tmpdir(), 'slash-commands-'));
    });
    afterEach(async () => {
      await rm(dataRoot, { recursive: true, force: true });
    });

    it('needs the worktree read grant', () => {
      expect(CORE_WORKTREE_READ_OPERATIONS).toContain(
        'core.worktree.slashCommands.list',
      );
      expect(
        CORE_WORKTREE_READ_QUERY_DEFINITIONS['core.worktree.slashCommands.list']
          .requiredGrants,
      ).toEqual(['core.worktree.read']);
    });

    it('lists the named commands by either worktree id', async () => {
      const review = { name: 'review', description: 'Review the diff' };
      const plan = {
        name: 'plan',
        description: 'Plan it',
        displayName: 'Plan',
        insertText: '/plan ',
      };
      const discovery = {
        providerType: 'claude',
        discoveredAt: '2026-12-01T00:00:00.000Z',
        mcpServers: [],
        slashCommands: [
          review,
          { ...plan, argumentHint: '<goal>' },
          { description: 'no name' },
        ],
      };
      for (const id of [uuid, 'wt-1'])
        expect(await commandsWith(discovery, id)).toEqual({
          discovered: true,
          providerType: 'claude',
          commands: [review, plan],
        });
    });

    it('lists none for a worktree that is unknown, not discovered yet or badly saved', async () => {
      const discovery = { providerType: 'claude', slashCommands: [] };
      for (const read of [
        (): Promise<unknown> => commandsWith(undefined),
        (): Promise<unknown> => commandsWith(null),
        (): Promise<unknown> => commandsWith({ slashCommands: 'x' }),
        (): Promise<unknown> => commandsWith(discovery, 'other'),
        (): Promise<unknown> => commandsWith(discovery, uuid, 'proj-2'),
      ])
        expect(await read()).toEqual(none);
    });
  });
}
