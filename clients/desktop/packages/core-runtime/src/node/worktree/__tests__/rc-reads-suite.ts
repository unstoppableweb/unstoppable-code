import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

/** The daemon's host: its own temp folders only, as worktree-activity.ts. */
const daemonHost: CoreWorktreeActivityHost = {
  listActivityEntities: () => Promise.resolve([]),
  readWorkflowRun: () => Promise.resolve(null),
  readWorkflowAgentTranscript: () => Promise.resolve(null),
  readFullOutput: async ({ outputFile }) =>
    readActivityOutputTail(
      (await resolveActivityOutputPath(outputFile, null)).path,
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
