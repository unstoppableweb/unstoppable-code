import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureCodexRuntimeHostHooks,
  createCodexRuntimeService,
  getCodexRuntimeHostHooks,
  CodexCapabilityStore,
  type CodexRuntimeService,
  type CodexStartThreadRequest,
} from '@canopy/execution-engine/node/codex-runtime';
import { confineCodexThreadSandbox } from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import { registerClaudeDenyRulesSuite } from '@canopy/execution-engine/node/rtk/__tests__/claude-deny-rules-suite';
import { registerClaudeTerminalDenyRulesSuite } from '@canopy/execution-engine/node/rtk/__tests__/claude-terminal-deny-rules-suite';
import type { ApprovalCheck, ApprovalRule } from '../../../types';
import { evaluateApproval } from '../../../lib/approval-engine';
import { selectedCapabilityRoot } from '../../opencode/cli-capabilities';
import {
  configureCliCodexRuntime,
  createCliExecutionRuntime,
  shutdownCliCodexRuntimeService,
} from '../../pipelines/cli-runtime';
import {
  createHeadlessApprovalSession,
  type HeadlessApprovalSession,
} from '../headless-session';

const REFUSED =
  'The saved approval policy does not allow this unattended action.';
const CREATED_AT = '2026-11-26T00:00:00.000Z';

const rule = (id: string, target: ApprovalRule['target']): ApprovalRule => ({
  id,
  behavior: 'allow',
  target,
  createdAt: CREATED_AT,
  origin: 'settings',
});

const BLANKET_RULES = [
  rule('write-anything', { kind: 'file-write', path: '/**' }),
  rule('run-anything', { kind: 'command', pattern: '*' }),
];

const READ_ONLY_RULES = ['Read', 'Grep', 'Glob'].map((toolName) =>
  rule(`read-only:${toolName}`, { kind: 'tool', toolName }),
);

describe('headless approvals protect the whole data root (CAN-7981)', () => {
  const savedDataDir = process.env.CANOPY_DATA_DIR;
  let dataDir = '';
  let outsideDir = '';
  let worktree = '';
  let profile = '';

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'headless-data-root-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'headless-outside-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    worktree = join(dataDir, 'workspaces', 'ws-own', 'worktrees', 'wt-1');
    profile = join(
      dataDir,
      'pipeline-executions',
      'exec-1',
      'opencode-sessions',
      'profile-1',
    );
    for (const folder of [
      join(worktree, 'src'),
      join(dataDir, 'workspaces', 'ws-other', 'worktrees'),
      join(dataDir, 'repos', 'app'),
      join(dataDir, 'repos', 'other'),
      join(dataDir, 'antigravity', 'config'),
      join(dataDir, 'storage-records', 'preferences'),
      join(selectedCapabilityRoot(profile), 'skills', 'skill-1'),
    ])
      await mkdir(folder, { recursive: true });
    await writeFile(
      join(dataDir, 'preferences.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        preferences: { globalApprovalRules: BLANKET_RULES },
      }),
    );
    await writeFile(
      join(dataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        workspaces: [
          { id: 'ws-own', name: 'Own', type: 'single-repo', color: '#000000' },
        ],
      }),
    );
    await writeFile(
      join(dataDir, 'workspaces', 'ws-own', 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'single-repo',
        repoPath: join(dataDir, 'repos', 'app'),
      }),
    );
  });

  afterEach(async () => {
    if (savedDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = savedDataDir;
    await rm(dataDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  const session = (
    sessionRules: ApprovalRule[] = [],
  ): HeadlessApprovalSession =>
    createHeadlessApprovalSession({
      cwd: worktree,
      projectId: 'ws-own',
      mode: 'ask',
      sessionRules,
      signal: new AbortController().signal,
    });

  const display = {
    title: 'Approval',
    details: { kind: 'tool' as const, toolName: 'Edit' },
  };

  const decide = async (
    approval: HeadlessApprovalSession,
    check: ApprovalCheck,
  ): Promise<{ decision: string; message?: string }> => {
    const { decision, message } = await approval.check(check, display);
    return message === undefined ? { decision } : { decision, message };
  };
  const write = (path: string): ApprovalCheck => ({ kind: 'file-write', path });
  const touch = (path: string): ApprovalCheck => ({
    kind: 'command',
    command: `touch ${path}`,
    cwd: worktree,
  });
  const read = (toolName: string, readPath: string): ApprovalCheck => ({
    kind: 'tool',
    toolName,
    readPath,
  });
  const refused = { decision: 'deny', message: REFUSED };
  const allowed = { decision: 'allow' };

  it('refuses writes and command operands anywhere in the data root, despite allow rules', async () => {
    const approval = session();
    for (const path of [
      join(dataDir, 'preferences.json'),
      join(dataDir, 'workspaces'),
      join(dataDir, 'workspaces', 'ws-other', 'approvals.json'),
      join(dataDir, 'workspaces', 'ws-own', 'approvals.json'),
      join(dataDir, 'antigravity', 'approval-hook.sh'),
      join(dataDir, 'antigravity', 'config', 'hooks.json'),
      join(dataDir, 'storage-records', 'preferences', 'owner-flip.json'),
      join(profile, 'opencode.json'),
      join(profile, 'selected-hook-plugins', 'hooks.json'),
    ]) {
      await expect(decide(approval, write(path))).resolves.toEqual(refused);
      await expect(decide(approval, touch(path))).resolves.toEqual(refused);
    }
  });

  it('refuses read-only reads of a deep policy file and a Grep over a workspace folder', async () => {
    const approval = session(READ_ONLY_RULES);
    await expect(
      decide(
        approval,
        read('Read', join(dataDir, 'workspaces', 'ws-other', 'approvals.json')),
      ),
    ).resolves.toEqual(refused);
    await expect(
      decide(approval, read('Grep', join(dataDir, 'workspaces', 'ws-other'))),
    ).resolves.toEqual(refused);
    await expect(
      decide(approval, read('Glob', join(dataDir, 'workspaces', 'ws-own'))),
    ).resolves.toEqual(refused);
  });

  it('allows work inside managed worktrees, default clones, staged skills and outside the data root', async () => {
    const approval = session(READ_ONLY_RULES);
    for (const path of [
      join(worktree, 'src', 'index.ts'),
      join(dataDir, 'repos', 'other', 'README.md'),
    ]) {
      await expect(decide(approval, write(path))).resolves.toEqual(allowed);
      await expect(decide(approval, touch(path))).resolves.toEqual(allowed);
      await expect(decide(approval, read('Read', path))).resolves.toEqual(
        allowed,
      );
    }
    await expect(decide(approval, read('Grep', worktree))).resolves.toEqual(
      allowed,
    );
    await expect(
      decide(approval, write(join(outsideDir, 'notes.txt'))),
    ).resolves.toEqual(allowed);

    const skill = join(
      selectedCapabilityRoot(profile),
      'skills',
      'skill-1',
      'SKILL.md',
    );
    await expect(decide(approval, read('Read', skill))).resolves.toEqual(
      refused,
    );
    approval.exemptWorkingFolder(selectedCapabilityRoot(profile));
    await expect(decide(approval, read('Read', skill))).resolves.toEqual(
      allowed,
    );
    await expect(
      decide(approval, read('Read', join(profile, 'opencode.json'))),
    ).resolves.toEqual(refused);
  });

  it('refuses a write to the preferences a data root link points to after it is pointed elsewhere mid-session (CAN-8920)', async () => {
    const link = join(outsideDir, 'data-link');
    const moved = join(outsideDir, 'data-moved');
    await symlink(dataDir, link);
    await mkdir(moved);
    await writeFile(
      join(moved, 'preferences.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        preferences: { globalApprovalRules: BLANKET_RULES },
      }),
    );
    process.env.CANOPY_DATA_DIR = link;
    const approval = createHeadlessApprovalSession({
      cwd: worktree,
      mode: 'ask',
      sessionRules: [],
      signal: new AbortController().signal,
    });
    await expect(
      decide(approval, write(join(dataDir, 'preferences.json'))),
    ).resolves.toEqual(refused);
    await rm(link);
    await symlink(moved, link);
    await expect(
      decide(approval, write(join(moved, 'notes.txt'))),
    ).resolves.toEqual(allowed);
    await expect(
      decide(approval, write(join(moved, 'preferences.json'))),
    ).resolves.toEqual(refused);
  });

  it('refuses a write to where the approvals file links to, inside an exempt worktree (CAN-8920)', async () => {
    const policy = join(worktree, 'src', 'policy.json');
    await writeFile(policy, JSON.stringify({ version: 1, rules: [] }));
    await symlink(
      policy,
      join(dataDir, 'workspaces', 'ws-own', 'approvals.json'),
    );
    const approval = session();
    await expect(
      decide(approval, write(join(worktree, 'src', 'index.ts'))),
    ).resolves.toEqual(allowed);
    await expect(decide(approval, write(policy))).resolves.toEqual(refused);
  });

  it('refuses a write to where the approvals file links to, inside an exempt worktree folder with a literal `*` in its name (CAN-8920)', async () => {
    const folder = join(worktree, 'src', 'a*b');
    await mkdir(folder);
    const policy = join(folder, 'approvals.json');
    const beside = join(folder, 'notes.md');
    await writeFile(policy, JSON.stringify({ version: 1, rules: [] }));
    await writeFile(beside, 'notes');
    await symlink(
      policy,
      join(dataDir, 'workspaces', 'ws-own', 'approvals.json'),
    );
    const approval = session();
    await expect(decide(approval, write(beside))).resolves.toEqual(allowed);
    await expect(decide(approval, write(policy))).resolves.toEqual(refused);
    await expect(
      decide(approval, {
        kind: 'command',
        command: `rm -rf '${folder}'`,
        cwd: worktree,
      }),
    ).resolves.toEqual(refused);
  });

  it('refuses a write to where CLAUDE.md linked once the workspace folder is renamed and recreated (CAN-8920)', async () => {
    const target = join(outsideDir, 'instructions.md');
    await writeFile(target, 'instructions');
    const ws = join(dataDir, 'workspaces', 'ws-own');
    await symlink(target, join(ws, 'CLAUDE.md'));
    const approval = session();
    await expect(
      decide(approval, write(join(outsideDir, 'free.md'))),
    ).resolves.toEqual(allowed);
    await rename(ws, `${ws}-renamed`);
    try {
      await mkdir(join(worktree, 'src'), { recursive: true });
      await writeFile(
        join(ws, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repoPath: join(dataDir, 'repos', 'app'),
        }),
      );
      await expect(
        decide(approval, write(join(worktree, 'src', 'index.ts'))),
      ).resolves.toEqual(allowed);
      await expect(decide(approval, write(target))).resolves.toEqual(refused);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rename(`${ws}-renamed`, ws);
    }
  });

  it("keeps the desktop list's one-segment `*` entries unchanged", async () => {
    const root = await realpath(dataDir);
    const evaluate = (path: string): string =>
      evaluateApproval(
        { kind: 'file-write', path, resolvedPath: path },
        {
          mode: 'ask',
          rules: { session: [], project: [], global: BLANKET_RULES },
          protectedFileWritePaths: [join(root, 'preferences.backup-*.json')],
        },
      ).outcome;
    expect(evaluate(join(root, 'preferences.backup-2026-11-26.json'))).toBe(
      'prompt',
    );
    expect(
      evaluate(join(root, 'preferences.backup-2026-11-26.json', 'nested')),
    ).toBe('allow');
    expect(evaluate(join(root, 'nested', 'preferences.backup-1.json'))).toBe(
      'allow',
    );
  });

  (process.platform === 'win32' ? it.skip : it)(
    'keeps the background service files out of the Codex sandbox of a workflow the CLI runs itself',
    async () => {
      const root = await realpath(dataDir);
      const mcpLauncher = { command: process.execPath, args: [] };
      const before = getCodexRuntimeHostHooks();
      const savedSecureDir = process.env.CANOPY_SECURE_DATA_DIR;
      delete process.env.CANOPY_SECURE_DATA_DIR;
      const started: CodexStartThreadRequest['params'][] = [];
      const service = Object.getPrototypeOf(
        createCodexRuntimeService({
          capabilityStore: new CodexCapabilityStore(dataDir),
          mcpLauncher,
        }),
      ) as CodexRuntimeService;
      const startThread = jest
        .spyOn(service, 'startThread')
        .mockImplementation(({ params }) => {
          started.push(confineCodexThreadSandbox(params));
          return Promise.reject(new Error('stopped before Codex starts'));
        });
      const denied = [
        join(root, 'agent-secrets', 'ambient'),
        join(root, 'runtime'),
        ...(process.platform === 'linux'
          ? [join(root, 'secure-storage', 'vault-key')]
          : []),
      ];
      try {
        configureCliCodexRuntime({ mcpLauncher });
        const { codexPromptRunner } = createCliExecutionRuntime({
          cwd: worktree,
          bundledActionsDir: outsideDir,
        });
        if (!codexPromptRunner) throw new Error('no Codex runner');
        for (const hooks of [
          before,
          { ...before, sharedPluginDataDir: (): string => dataDir },
        ])
          for (const [permissionPreset, profile] of [
            ['none', 'canopy_workspace'],
            ['read_only', 'canopy_read_only'],
          ] as const) {
            configureCodexRuntimeHostHooks(hooks);
            await codexPromptRunner
              .runCodexPrompt({
                cwd: worktree,
                prompt: 'Read the notes',
                environment: {},
                fastMode: false,
                totalTimeoutMs: 30_000,
                permissionPreset,
                executionId: 'exec-1',
                jobId: 'job-1',
                stepId: 'step-1',
                stepLabel: 'Review',
                attempt: 1,
              })
              .catch(() => undefined);
            const params = started.pop();
            expect(params).toMatchObject({
              sandbox: null,
              permissions: profile,
            });
            const profiles = JSON.stringify(params?.config?.permissions);
            for (const path of denied)
              expect(profiles).toContain(JSON.stringify(path));
          }
      } finally {
        startThread.mockRestore();
        await shutdownCliCodexRuntimeService();
        configureCodexRuntimeHostHooks(before);
        if (savedSecureDir !== undefined)
          process.env.CANOPY_SECURE_DATA_DIR = savedSecureDir;
      }
    },
  );
});

registerClaudeDenyRulesSuite();
registerClaudeTerminalDenyRulesSuite();
