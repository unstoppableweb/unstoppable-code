import { execFile, execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assembleInteractiveClaudeTerminalLaunch } from '@canopy/core-runtime/node/agent/claude-worker-launch/assemble';
import {
  buildClaudeRulesCheckSource,
  CLAUDE_RULES_CHECK_TIMEOUT_MS,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';
import {
  claudeManagedSettings,
  mayHoldClaudeRules,
} from '../../claude/claude-settings';

const posix = process.platform === 'win32' ? describe.skip : describe;

const FAKE_RTK = `#!/bin/sh
printf 'rtk %s\\n' "$2"
exit 3
`;
const MANAGED_ROOT = '/etc/claude-code';
const withPatientLimits = (script: string): string =>
  script
    .replace(`${String(CLAUDE_RULES_CHECK_TIMEOUT_MS)},\n  );`, '15000,\n  );')
    .replace('}, 2000);', '}, 15000);');
interface HookOutput {
  readonly hookSpecificOutput: {
    readonly updatedInput: { readonly command: string };
  };
}
const RULE = { permissions: { deny: ['Read(./.env)'] } };

async function save(file: string, content: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

export function registerClaudeTerminalDenyRulesSuite(): void {
  describe('CAN-9909: Claude settings rules in terminals with RTK on', () => {
    posix('the command Claude checks', () => {
      let dir = '';
      let start = '';
      let env: Record<string, string> = {};

      const at = (file: string): string => join(dir, file);

      const startTerminal = async (): Promise<void> => {
        const runtimeDir = at('runtime');
        const launch = assembleInteractiveClaudeTerminalLaunch({
          platform: 'linux',
          brand: {
            internalName: 'canopy',
            displayName: 'Canopy',
            integrationTokenEnvVar: 'CANOPY_TOKEN',
            envName: (suffix) => `CANOPY_${suffix}`,
            envCandidates: (suffix) => [`CANOPY_${suffix}`],
          },
          binaries: {
            ripgrepBinaryPath: '/rg',
            nodeExecutablePath: process.execPath,
          },
          endpoint: {
            mcpUrl: 'http://127.0.0.1:1/mcp',
            hookUrl: 'http://127.0.0.1:1/hook',
          },
          tokenTransport: 'env',
          projectId: 'project',
          worktreeId: 'worktree',
          chatId: 'chat',
          cwd: start,
          runtimeDir,
          sessionKey: 'session',
          authToken: 'token',
          sdkSessionId: 'sdk',
          resumeExistingSession: false,
          settingSources: ['user', 'project', 'local'],
          thinking: {},
          canopyMcpServerName: 'canopy',
          suppressNativeAutoMemory: false,
          rtkEnabled: true,
          now: () => 1,
          warn: () => undefined,
        });
        for (const file of launch.files) {
          const target = join(runtimeDir, file.path);
          await save(
            target,
            withPatientLimits(
              file.content.replaceAll(MANAGED_ROOT, at('managed')),
            ),
          );
          if (file.mode === 'executable') await chmod(target, 0o755);
        }
        await writeFile(at('rtk'), FAKE_RTK, { mode: 0o755 });
        env = {
          PATH: process.env.PATH ?? '',
          HOME: at('home'),
          CANOPY_RTK_BINARY_PATH: at('rtk'),
          CANOPY_PREF_RTK_ENABLED: 'true',
        };
      };

      const run = (
        command: string,
        cwd = start,
        extra: Record<string, string> = {},
      ): Promise<string> =>
        new Promise((resolve, reject) => {
          const child = execFile(
            at('runtime/rtk-hook-wrapper.sh'),
            { cwd, env: { ...env, ...extra }, timeout: 20_000 },
            (error, stdout) => {
              if (error) {
                reject(new Error(error.message, { cause: error }));
                return;
              }
              if (stdout === '') {
                resolve(command);
                return;
              }
              const output = JSON.parse(stdout) as HookOutput;
              resolve(output.hookSpecificOutput.updatedInput.command);
            },
          );
          child.stdin?.end(
            JSON.stringify({
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: { command },
              cwd,
            }),
          );
        });

      beforeEach(async () => {
        dir = await realpath(await mkdtemp(join(tmpdir(), 'can9909-term-')));
        start = at('start');
        await mkdir(start);
        await mkdir(at('home'));
        await startTerminal();
      });
      afterEach(() => rm(dir, { recursive: true, force: true }));

      it('is the short form when no settings hold a rule', async () => {
        await save(at('start/.claude/settings.json'), {
          permissions: { allow: ['Bash(ls:*)'], deny: [] },
        });
        await expect(run('ls')).resolves.toBe('rtk ls');
      }, 40_000);

      it.each<[string, string, unknown]>([
        ["the project's settings", 'start/.claude/settings.json', RULE],
        ['the local settings', 'start/.claude/settings.local.json', RULE],
        ["the person's settings", 'home/.claude/settings.json', RULE],
        ["the organization's copy", 'home/.claude/remote-settings.json', RULE],
        [
          "the organization's second copy",
          'home/.claude/state/hybrid-settings.json',
          { settings: {} },
        ],
        ['the managed file', 'managed/managed-settings.json', RULE],
        ['the managed folder', 'managed/managed-settings.d/10-team.json', RULE],
      ])(
        'is the one the agent wrote once a rule is added to %s after the terminal started',
        async (_name, file, content) => {
          await expect(run('cat .env')).resolves.toBe('rtk cat .env');
          await save(at(file), content);
          await expect(run('cat .env')).resolves.toBe('cat .env');
          await rm(at(file));
          await expect(run('cat .env')).resolves.toBe('rtk cat .env');
        },
        60_000,
      );

      it.each<[string, () => Promise<void>]>([
        [
          'cannot be parsed',
          (): Promise<void> =>
            save(at('start/.claude/settings.local.json'), '{ "permissions": '),
        ],
        [
          'cannot be read',
          (): Promise<void> =>
            save(at('start/.claude/settings.json/folder'), ''),
        ],
        [
          'is over 2 MB',
          (): Promise<void> =>
            save(
              at('start/.claude/settings.json'),
              `{}${' '.repeat(2 * 1024 * 1024)}`,
            ),
        ],
        [
          'is a named pipe',
          async (): Promise<void> => {
            await mkdir(at('start/.claude'));
            execFileSync('mkfifo', [at('start/.claude/settings.json')]);
          },
        ],
        [
          'is a device',
          async (): Promise<void> => {
            await mkdir(at('start/.claude'));
            await symlink('/dev/zero', at('start/.claude/settings.json'));
          },
        ],
      ])(
        'is the one the agent wrote when a settings file %s',
        async (_name, prepare) => {
          await prepare();
          await expect(run('ls')).resolves.toBe('ls');
        },
        40_000,
      );

      it("follows the rules of the terminal's start folder and of the folder the command runs in", async () => {
        const other = at('other');
        await save(join(other, '.git/HEAD'), 'ref: refs/heads/main\n');
        const rules = join(other, '.claude/settings.json');
        await save(rules, RULE);
        await expect(run('cat .env')).resolves.toBe('rtk cat .env');
        await expect(run('cat .env', other)).resolves.toBe('cat .env');
        await rm(rules);
        await expect(run('cat .env', other)).resolves.toBe('rtk cat .env');
        await save(at('start/.claude/settings.json'), RULE);
        await expect(run('cat .env', other)).resolves.toBe('cat .env');
      }, 60_000);

      it("follows the main checkout's local settings in a linked worktree, and the repository's from a subfolder", async () => {
        const gitDir = at('main/.git/worktrees/linked');
        await save(join(gitDir, 'commondir'), '../..\n');
        await save(at('start/.git'), `gitdir: ${gitDir}\n`);
        await expect(run('cat .env')).resolves.toBe('rtk cat .env');
        await save(at('main/.claude/settings.local.json'), RULE);
        await expect(run('cat .env')).resolves.toBe('cat .env');
        await rm(at('main/.claude/settings.local.json'));
        const nested = at('main/src/nested');
        await mkdir(nested, { recursive: true });
        await expect(run('cat .env', nested)).resolves.toBe('rtk cat .env');
        await save(at('main/.claude/settings.json'), RULE);
        await expect(run('cat .env', nested)).resolves.toBe('cat .env');
      }, 60_000);

      it('follows a changed config folder, also one relative to the start folder', async () => {
        await save(at('start/config/settings.json'), RULE);
        await expect(run('cat .env')).resolves.toBe('rtk cat .env');
        for (const folder of [at('start/config'), 'config'])
          await expect(
            run('cat .env', at('home'), { CLAUDE_CONFIG_DIR: folder }),
          ).resolves.toBe('cat .env');
      }, 60_000);

      it.each<[string, unknown]>([
        ['no file', undefined],
        ['an empty object', {}],
        ['a list', []],
        ['an empty file', ''],
        ['no deny list', { permissions: { allow: ['Read'] } }],
        ['an empty deny list', { permissions: { deny: [] } }],
        ['an empty ask list', { permissions: { ask: [] } }],
        ['an ask value that is not a list', { permissions: { ask: 'all' } }],
        ['permissions that are not an object', { permissions: 'none' }],
        ['a deny value that is not a list', { permissions: { deny: null } }],
        ['a byte order mark', `\uFEFF${JSON.stringify(RULE)}`],
        ['a deny rule', RULE],
        ['a rule that asks', { permissions: { ask: ['Bash(ls:*)'] } }],
        [
          'refusals instead of questions',
          { permissions: { denyInsteadOfPrompting: true } },
        ],
        ['a program that supplies them', { policyHelper: { path: '/x' } }],
        ['a list of such programs', { policyHelpers: [] }],
      ])(
        "matches the app's own check for a settings file with %s",
        async (_name, content) => {
          if (content !== undefined)
            await save(at('start/.claude/settings.json'), content);
          const held = await mayHoldClaudeRules({
            cwds: [start],
            env: { HOME: at('home') },
            lists: ['deny', 'ask'],
            managed: { files: [], folder: at('managed') },
          });
          await expect(run('ls')).resolves.toBe(held ? 'ls' : 'rtk ls');
        },
        40_000,
      );
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      "names the same administrator's files as a chat on %s",
      (platform) => {
        const source = buildClaudeRulesCheckSource({
          platform,
          cwd: platform === 'win32' ? 'C:\\work' : '/work',
        });
        const { files, folder } = claudeManagedSettings(platform, 'person');
        expect(source).toContain(JSON.stringify(files[0]));
        expect(source).toContain(JSON.stringify(folder));
        expect(source.includes('com.anthropic.claudecode.plist')).toBe(
          files.length > 1,
        );
      },
    );
  });
}
